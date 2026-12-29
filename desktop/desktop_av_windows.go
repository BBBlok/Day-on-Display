package main

import (
	"context"
	"log"
	"slices"
	"sync"
	"time"
)

// Медиасессия и спектр публикуются независимо. Окно получает единственный сигнал, пока есть непрочитанные данные.
type desktopAV struct {
	mu         sync.Mutex
	window     uintptr
	signaled   bool
	snapshot   mediaSnapshot
	bins       []float64
	mediaSeq   uint64
	binsSeq    uint64
	commands   chan mediaCommand
	done       chan struct{}
	trace      bool
	audioMode  string
	lastSignal time.Time
	mediaStart chan struct{}
	mediaOnce  sync.Once
}

func startDesktopAV(ctx context.Context, trace, deferMedia bool) *desktopAV {
	av := &desktopAV{commands: make(chan mediaCommand, 8), done: make(chan struct{}), mediaSeq: 1, binsSeq: 1, trace: trace}
	var mediaStarted func(int)
	if deferMedia {
		av.mediaStart = make(chan struct{})
		log.Print("startup-media: медиапомощник ждёт первого кадра")
		mediaStarted = func(pid int) { log.Printf("startup-media: PowerShell PID %d", pid) }
	}
	var workers sync.WaitGroup
	workers.Add(2)
	go func() {
		defer workers.Done()
		if av.mediaStart != nil {
			select {
			case <-ctx.Done():
				return
			case <-av.mediaStart:
			}
		}
		retryDesktopSource(ctx, "медиасессия Windows", func() error {
			return runMedia(ctx, av.commands, av.publishMedia, mediaStarted)
		}, func() { av.publishMedia(mediaSnapshot{}) })
	}()
	go func() {
		defer workers.Done()
		retryDesktopSource(ctx, "захват спектра", func() error {
			return runSpectrum(ctx, av.publishSpectrum)
		}, func() { av.publishSpectrum(nil) })
	}()
	go func() { workers.Wait(); close(av.done) }()
	return av
}

func (av *desktopAV) allowMedia(reason string) {
	if av == nil || av.mediaStart == nil {
		return
	}
	av.mediaOnce.Do(func() {
		log.Printf("startup-media: разрешён запуск (%s)", reason)
		close(av.mediaStart)
	})
}

func retryDesktopSource(ctx context.Context, name string, run func() error, reset func()) {
	for ctx.Err() == nil {
		err := run()
		if ctx.Err() != nil {
			return
		}
		reset()
		if err != nil {
			log.Printf("Недоступен источник «%s»: %v", name, err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (av *desktopAV) signalLocked() {
	if av.window == 0 || av.signaled {
		return
	}
	ok, _, _ := postMessage.Call(av.window, wmDesktopAV, 0, 0)
	av.signaled = ok != 0
}

func (av *desktopAV) publishMedia(snapshot mediaSnapshot) {
	av.mu.Lock()
	defer av.mu.Unlock()
	if av.trace && (av.snapshot.SessionID != snapshot.SessionID || av.snapshot.Token != snapshot.Token || av.snapshot.State != snapshot.State ||
		av.snapshot.HasTimeline != snapshot.HasTimeline || (av.snapshot.Thumbnail == "") != (snapshot.Thumbnail == "") ||
		av.snapshot.Controls != snapshot.Controls) {
		log.Printf("Медиасессия: есть=%t, смена=%t, playback=%s, обложка=%t, позиция=%t, prev=%t, play/pause=%t, next=%t",
			snapshot.Token != "", av.snapshot.Token != snapshot.Token, snapshot.State, snapshot.Thumbnail != "", snapshot.HasTimeline,
			snapshot.Controls.Previous, snapshot.Controls.PlayPause, snapshot.Controls.Next)
	}
	av.snapshot = snapshot
	av.mediaSeq++
	av.signalLocked()
}

func (av *desktopAV) publishSpectrum(bins []float64) {
	av.mu.Lock()
	defer av.mu.Unlock()
	if av.trace {
		mode := "нет потока"
		if bins != nil {
			now := time.Now()
			for _, level := range bins {
				if level > 1e-5 {
					av.lastSignal = now
					break
				}
			}
			mode = "тишина"
			if now.Sub(av.lastSignal) < 800*time.Millisecond {
				mode = "сигнал"
			}
		} else {
			av.lastSignal = time.Time{}
		}
		if mode != av.audioMode {
			av.audioMode = mode
			log.Printf("Спектр: %s", mode)
		}
	}
	if bins == nil {
		if av.bins == nil {
			return
		}
		av.bins = nil
	} else {
		// Повтор тишины не влияет на затухание. Любой сигнал обновляет таймер анализатора.
		var silence [2 * spectrumBands]float64
		if slices.Equal(bins, silence[:]) && slices.Equal(av.bins, silence[:]) {
			return
		}
		av.bins = append(av.bins[:0], bins...)
	}
	av.binsSeq++
	av.signalLocked()
}

func (av *desktopAV) attachTransport(host *hostWindow, send func(any) bool) {
	var mediaSeq, binsSeq uint64
	var lastSession, lastToken, lastThumb string
	host.onAV = func() {
		av.mu.Lock()
		av.signaled = false
		nextMedia, nextBins := av.mediaSeq, av.binsSeq
		hasMedia, hasBins := mediaSeq != nextMedia, binsSeq != nextBins
		snapshot := av.snapshot
		var bins []float64
		if hasBins && av.bins != nil {
			bins = append(bins, av.bins...)
		}
		av.mu.Unlock()
		if hasMedia {
			// Повторно не передаём обложку при обновлении позиции.
			var thumb *string
			if snapshot.SessionID != lastSession || snapshot.Token != lastToken || snapshot.Thumbnail != lastThumb {
				thumb = &snapshot.Thumbnail
			}
			wire := struct {
				mediaSnapshot
				Thumbnail     *string `json:"thumbnail,omitempty"`
				PositionAgeMS float64 `json:"positionAgeMs,omitempty"`
			}{snapshot, thumb, snapshot.positionAgeMS(time.Now())}
			if send(map[string]any{"type": "dod-host-media", "snapshot": wire}) {
				lastSession, lastToken, lastThumb = snapshot.SessionID, snapshot.Token, snapshot.Thumbnail
				mediaSeq = nextMedia
			}
		}
		if hasBins && send(map[string]any{"type": "dod-host-spectrum", "bins": bins}) {
			binsSeq = nextBins
		}
	}
	av.mu.Lock()
	defer av.mu.Unlock()
	av.window, av.signaled = host.handle, false
	av.signalLocked()
}

func (av *desktopAV) detach(host *hostWindow) {
	host.onAV = nil
	av.mu.Lock()
	defer av.mu.Unlock()
	if av.window == host.handle {
		av.window, av.signaled = 0, false
	}
}

func (av *desktopAV) command(cmd mediaCommand) {
	if cmd.Token == "" {
		return
	}
	switch cmd.Action {
	case "prev", "playpause", "next":
	default:
		return
	}
	av.mu.Lock()
	allowed := av.snapshot.Enabled && cmd.Token == av.snapshot.Token
	av.mu.Unlock()
	if !allowed {
		return
	}
	select {
	case av.commands <- cmd:
	default:
	}
}
