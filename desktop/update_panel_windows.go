package main

import (
	"context"
	"crypto/rand"
	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/productversion"
	"encoding/hex"
	"errors"
	"golang.org/x/sys/windows"
	"time"
)

type updatePreview struct {
	Version   string `json:"version"`
	Channel   string `json:"channel"`
	Token     string `json:"token"`
	Downgrade bool   `json:"downgrade"`
}
type updateView struct {
	Language   string         `json:"language"`
	Version    string         `json:"version"`
	Installed  string         `json:"installed"`
	Channel    string         `json:"channel"`
	Target     string         `json:"target"`
	AutoCheck  bool           `json:"autoCheck"`
	Automatic  bool           `json:"automatic"`
	Configured bool           `json:"configured"`
	Available  bool           `json:"available"`
	Success    string         `json:"success"`
	Attempt    string         `json:"attempt"`
	Pending    bool           `json:"pending"`
	Ready      string         `json:"ready"`
	Downloaded bool           `json:"downloaded"`
	Busy       bool           `json:"busy"`
	Previewing bool           `json:"previewing"`
	Error      string         `json:"error"`
	Preview    *updatePreview `json:"preview"`
	Release    *releaseView   `json:"release,omitempty"`
}

// Защищается session.mu. Сетевые операции и запись файлов выполняются вне блокировки.
type updatePanel struct {
	ctx       context.Context
	bridge    *cefTasksBridge
	record    install.Record
	busy      bool
	problem   string
	preview   *updatePreview
	candidate channel.Verified
	cancel    context.CancelFunc
}

func (s *desktopSession) updateProblem(problem string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates.problem = problem
}

func (s *desktopSession) configureUpdates(ctx context.Context, b *cefTasksBridge, r install.Record, w *channel.Worker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates = updatePanel{ctx: ctx, bridge: b, record: r}
	s.worker.Store(w)
}

var updateLanguage = func() string {
	lang, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetUserDefaultUILanguage").Call()
	switch lang & 1023 {
	case 25:
		return "ru"
	case 10:
		return "es"
	}
	return "en"
}()

// Панель и трей нужны даже при сбое сцены, когда язык профиля ещё недоступен.
func windowsText(ru, en, es string) string {
	switch updateLanguage {
	case "ru":
		return ru
	case "es":
		return es
	default:
		return en
	}
}

func updateTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}
func (s *desktopSession) updateView() updateView {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.updates
	v := updateView{
		Version: productVersion, Language: updateLanguage, Configured: p.record.ID != "",
		AutoCheck: p.record.AutoCheck,
		Automatic: p.record.AutoCheck && p.record.AutoInstall,
		Busy:      p.busy || s.exitPending || s.exiting, Previewing: p.cancel != nil,
		Error: p.problem, Preview: p.preview, Release: s.release.Load(),
	}
	if ver, e := productversion.Parse(productVersion); e == nil {
		v.Installed = ver.Channel
	}
	if v.Configured {
		v.Installed = p.record.Channel
		v.Version = p.record.Version
	}
	v.Channel = v.Installed
	if w := s.worker.Load(); w != nil {
		v.setStatus(w.Status())
	}
	return v
}

func (v *updateView) setStatus(st channel.Status) {
	v.Available = true
	v.AutoCheck = st.AutoCheck
	v.Automatic = st.AutoCheck && st.AutoInstall
	if st.CheckFailed && st.AutoCheck && v.Error == "" && !v.Busy && v.Preview == nil {
		v.Error = "offline"
	}
	v.Channel, v.Target = st.Channel, st.Version
	v.Pending, v.Downloaded, v.Ready = st.Pending, st.Downloaded, ""
	if st.Downloaded && st.Ready.Cursor == st.Cursor && st.Version != "" {
		v.Ready = st.Ready.ID
	}
	v.Success, v.Attempt = updateTime(st.Success), updateTime(st.Attempt)
}

func updateID(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, e := hex.DecodeString(id)
	return e == nil
}

func validUpdateRequest(r controlRequest) bool {
	if r.Index != nil || r.Revision != nil {
		return false
	}
	switch r.Type {
	case "update-preview":
		return r.Enabled == nil && r.Operation == "" && r.Token == "" && (r.Channel == "dev" || r.Channel == "stable")
	case "update-automatic":
		return r.Enabled != nil && r.Channel == "" && r.Token == "" && r.Operation == ""
	case "update-reset", "update-cancel":
		return r.Enabled == nil && r.Channel == "" && r.Token == "" && r.Operation == ""
	case "update-apply", "update-choose":
		return r.Enabled == nil && r.Channel == "" && r.Operation == "" && updateID(r.Token)
	case "update-read":
		return r.Enabled == nil && r.Channel == "" && r.Token == "" && updateID(r.Operation)
	}
	return false
}

func (s *desktopSession) handleUpdate(r controlRequest) {
	switch r.Type {
	case "update-read":
		s.readRelease(r.Operation)
		return
	case "update-apply":
		if s.apply != nil {
			s.apply(r.Token)
		}
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p := &s.updates
	if r.Type == "update-cancel" && p.cancel != nil {
		p.cancel()
		return
	}
	if p.busy || s.exitPending || s.exiting || p.record.ID == "" {
		return
	}
	w := s.worker.Load()
	if w == nil && r.Type != "update-automatic" {
		return
	}
	switch r.Type {
	case "update-choose":
		if p.preview == nil || p.preview.Token != r.Token {
			return
		}
	case "update-cancel":
		if p.preview == nil {
			return
		}
	default:
		if p.preview != nil {
			return
		}
	}
	p.problem = ""
	p.busy = true
	ctx := p.ctx
	if r.Type == "update-preview" {
		ctx, p.cancel = context.WithCancel(ctx)
	}
	snapshot := *p
	s.updateOps.Go(func() { s.performUpdate(ctx, w, snapshot, r) })
}

// Не передаём владение установкой, пока запись настроек не завершилась.
func (s *desktopSession) waitUpdates() {
	s.mu.Lock()
	s.exiting = true
	s.mu.Unlock()
	s.updateOps.Wait()
}

// Между показом предложения и ответом пользователя данные могут измениться.
func (p updatePanel) checkCandidate(v channel.Verified) string {
	if !profileSettled.Load() || unsafeExit.Load() || p.bridge.inflight.Load() != 0 {
		return "pending"
	}
	if v.CheckPreview(p.record, openProfile, p.bridge.store.Load()) != nil {
		return "incompatible"
	}
	return ""
}

func (s *desktopSession) performUpdate(ctx context.Context, w *channel.Worker, p updatePanel, r controlRequest) {
	var problem string
	var preview *updatePreview
	var candidate channel.Verified
	switch r.Type {
	case "update-automatic":
		next, err := channel.SaveAutomatic(p.record, *r.Enabled)
		if err != nil {
			problem = "save"
			break
		}
		p.record = next
		if w != nil {
			w.SetAutomatic(next.AutoCheck, next.AutoInstall)
		}
	case "update-preview":
		v, err := w.Preview(ctx, r.Channel)
		if err != nil {
			problem = "offline"
			if errors.Is(err, channel.ErrIncompatible) {
				problem = "incompatible"
			}
			break
		}
		release, ok := v.Release()
		if !ok {
			problem = "empty"
			break
		}
		if problem = p.checkCandidate(v); problem != "" {
			break
		}
		from, _ := productversion.Parse(p.record.Version)
		to, _ := productversion.Parse(release.Version)
		var id [16]byte
		rand.Read(id[:])
		candidate = v
		preview = &updatePreview{Version: release.Version, Channel: r.Channel, Token: hex.EncodeToString(id[:]), Downgrade: productversion.Compare(to, from) < 0}
	case "update-cancel":
		w.CancelPreview()
	case "update-reset":
		if w.Choose(ctx, channel.Cursor{}) != nil {
			problem = "save"
		}
	case "update-choose":
		// Пока пользователь читал предложение, выпуск могли отозвать.
		latest, err := w.Preview(ctx, p.preview.Channel)
		switch {
		case errors.Is(err, channel.ErrIncompatible):
			problem = "incompatible"
		case err != nil:
			problem = "offline"
		case latest.Cursor() != p.candidate.Cursor():
			problem = "stale"
		default:
			problem = p.checkCandidate(latest)
			if problem == "" && w.Choose(ctx, latest.Cursor()) != nil {
				problem = "stale"
			}
		}
		if problem != "" {
			w.CancelPreview()
		}
	}
	s.mu.Lock()
	if p.cancel != nil {
		if ctx.Err() != nil {
			problem, preview, candidate = "", nil, channel.Verified{}
		}
		p.cancel()
		if preview == nil {
			s.mu.Unlock()
			w.CancelPreview()
			s.mu.Lock()
		}
	}
	s.updates.cancel = nil
	s.updates.record = p.record
	s.updates.busy = false
	s.updates.problem = problem
	s.updates.preview, s.updates.candidate = preview, candidate
	s.mu.Unlock()
}
