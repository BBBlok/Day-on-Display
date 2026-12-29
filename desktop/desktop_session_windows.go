package main

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"day-on-display/desktop/internal/support"
)

type wallpaperStatus struct {
	state, detail string
	attempt       int
}

type updateCandidate interface {
	Status() channel.Status
	Preflight(context.Context, string, install.ProfileState, *notestore.Store) error
}

// Обновление откладывается при открытом редакторе. До его ответа
// запрещаем только новые открытия, чтобы не сорвать автосохранение.
func (s *desktopSession) requestUpdate(ctx context.Context, b *cefTasksBridge, logon bool, id string, w updateCandidate) {
	s.mu.Lock()
	if w == nil || s.exitPending || s.exiting || s.updates.busy {
		s.mu.Unlock()
		return
	}
	s.updates.problemStage = w.Status().Ready.ID
	if id == "" || id != s.updates.problemStage {
		s.updates.problem = "stale"
		s.mu.Unlock()
		return
	}
	if b.inflight.Load() != 0 || !profileSettled.Load() || unsafeExit.Load() {
		s.updates.problem = "pending"
		s.mu.Unlock()
		return
	}
	if b.editor == nil {
		s.updates.problem = "editor"
		s.mu.Unlock()
		return
	}
	s.updates.problem = ""
	s.exitRefused = false
	background := logon && s.panel == 0
	s.exitPending = true
	s.mu.Unlock()
	go func() {
		err := w.Preflight(ctx, id, openProfile, b.store.Load())
		ok := err == nil
		problem := "incompatible"
		if errors.Is(err, notestore.ErrTooLarge) {
			problem = "notesTooLarge"
		}
		if ok {
			b.editor.updating.Store(true)
			problem = "editor"
			ok = b.editor.askExit(ctx, true)
			if ok {
				b.frozen.Store(true)
			}
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		s.exitPending = false
		ready := w.Status().Ready.ID
		if s.exiting {
			return
		}
		switch {
		case ctx.Err() != nil:
			ok, problem = false, ""
		case ready != id:
			ok, problem = false, "stale"
		case !profileSettled.Load() || unsafeExit.Load() || b.inflight.Load() != 0:
			ok, problem = false, "pending"
		}
		if !ok {
			s.updates.problem = problem
			s.updates.problemStage = ready
			b.frozen.Store(false)
			b.editor.updating.Store(false)
			// Сообщение об отмене выхода относится только к обычному выходу из трея.
			s.exitRefused = false
			return
		}
		s.exiting = true
		resumeStage, resumeBackground = id, background
		s.stop()
	}()
}

// Состояние между независимой очередью трея и STA сцены. COM остаётся на STA.
type desktopSession struct {
	support       *support.Client
	apply         func(string)
	updates       updatePanel
	updateOps     sync.WaitGroup
	release       atomic.Pointer[releaseView]
	worker        atomic.Pointer[channel.Worker]
	onSceneReady  func()
	mu            sync.Mutex
	stop          context.CancelFunc
	cancelScene   context.CancelFunc
	retry         bool
	exiting       bool
	exitPending   bool
	exitRefused   bool
	allowTrayExit func() bool
	wallpaper     wallpaperStatus
	panel         uintptr
	panelPending  bool
	trayPresent   atomic.Bool
}

func (session *desktopSession) beginScene(ctx context.Context) context.Context {
	session.mu.Lock()
	defer session.mu.Unlock()
	var attempt context.Context
	attempt, session.cancelScene = context.WithCancel(ctx)
	session.retry = false
	return attempt
}

func (session *desktopSession) finishScene() {
	session.mu.Lock()
	defer session.mu.Unlock()
	session.cancelScene()
	session.cancelScene = nil
}

func (session *desktopSession) requestRetry() {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.retry || session.exiting || session.exitPending {
		return
	}
	session.retry = true
	if session.cancelScene != nil {
		session.cancelScene()
	}
}

func (session *desktopSession) requestExit() {
	session.mu.Lock()
	session.exiting = true
	session.mu.Unlock()
	session.stop()
}

func (session *desktopSession) requestTrayExit() {
	if session.allowTrayExit == nil {
		session.requestExit()
		return
	}
	session.mu.Lock()
	if session.exiting || session.exitPending {
		session.mu.Unlock()
		return
	}
	session.exitPending = true
	session.exitRefused = false
	session.mu.Unlock()
	go func() {
		allowed := session.allowTrayExit()
		session.mu.Lock()
		session.exitPending = false
		stop := allowed && !session.exiting
		session.exitRefused = !allowed && !session.exiting
		if stop {
			session.exiting = true
		}
		session.mu.Unlock()
		if stop {
			session.stop()
		}
	}()
}

func (session *desktopSession) retryRequested() bool {
	session.mu.Lock()
	defer session.mu.Unlock()
	return session.retry
}

func (session *desktopSession) wallpaperStatus() wallpaperStatus {
	session.mu.Lock()
	defer session.mu.Unlock()
	status := session.wallpaper
	if session.exiting {
		status.state = "recovering"
		status.detail = windowsText("Завершаю Day on Display…", "Closing Day on Display…", "Cerrando Day on Display…")
	} else if session.exitPending {
		status.detail = windowsText("Жду завершения сохранения в Task Manager…", "Waiting for Task Manager to save…", "Esperando a que Task Manager guarde los cambios…")
	} else if session.retry {
		status.state = "recovering"
		status.detail = windowsText("Повтор запрошен. Жду завершения предыдущей попытки…", "Retry requested. Waiting for the previous attempt to finish…", "Reintento solicitado. Esperando a que termine el intento anterior…")
	} else if session.exitRefused {
		status.detail = windowsText("Выход отменён. Проверьте Task Manager.", "Exit cancelled. Check Task Manager.", "Salida cancelada. Revisa Task Manager.")
	}
	return status
}

func (session *desktopSession) setWallpaper(status wallpaperStatus) {
	session.mu.Lock()
	defer session.mu.Unlock()
	session.wallpaper = status
}

func (session *desktopSession) attachPanel(window uintptr) {
	session.mu.Lock()
	defer session.mu.Unlock()
	session.panel = window
	if window != 0 && session.panelPending {
		postMessage.Call(window, showPanelMessage, 0, 0)
		session.panelPending = false
	}
}

func (session *desktopSession) showPanel() {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.exiting {
		return
	}
	if session.panel == 0 {
		session.panelPending = true
		return
	}
	postMessage.Call(session.panel, showPanelMessage, 0, 0)
}
