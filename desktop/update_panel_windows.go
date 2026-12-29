package main

import (
	"context"
	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"day-on-display/desktop/internal/productversion"
	"encoding/hex"
	"errors"
	"golang.org/x/sys/windows"
	"time"
)

type updateView struct {
	Language   string       `json:"language"`
	Version    string       `json:"version"`
	Installed  string       `json:"installed"`
	Channel    string       `json:"channel"`
	Target     string       `json:"target"`
	AutoCheck  bool         `json:"autoCheck"`
	Automatic  bool         `json:"automatic"`
	Configured bool         `json:"configured"`
	Available  bool         `json:"available"`
	Success    string       `json:"success"`
	Attempt    string       `json:"attempt"`
	Pending    bool         `json:"pending"`
	Ready      string       `json:"ready"`
	Downloaded bool         `json:"downloaded"`
	Busy       bool         `json:"busy"`
	Previewing bool         `json:"previewing"`
	Error      string       `json:"error"`
	Release    *releaseView `json:"release,omitempty"`
}

// Защищается session.mu. Сетевые операции и запись файлов выполняются вне блокировки.
type updatePanel struct {
	ctx          context.Context
	bridge       *cefTasksBridge
	record       install.Record
	busy         bool
	problem      string
	problemStage string
	cancel       context.CancelFunc
}

func (s *desktopSession) updateProblem(problem string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates.problem = problem
	s.updates.problemStage = ""
}

func (s *desktopSession) configureUpdates(ctx context.Context, b *cefTasksBridge, r install.Record, w *channel.Worker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updates = updatePanel{ctx: ctx, bridge: b, record: r}
	if w != nil {
		p := s.updates
		w.SetProfileCheck(p.checkCandidate)
	}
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
		Error: p.problem, Release: s.release.Load(),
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
		st := w.Status()
		switch v.Error {
		case "editor", "pending", "stale", "incompatible", "notesTooLarge":
			if p.problemStage != st.Ready.ID {
				v.Error = ""
			}
		}
		v.setStatus(st)
	}
	return v
}

func (v *updateView) setStatus(st channel.Status) {
	v.Available = true
	v.AutoCheck = st.AutoCheck
	v.Automatic = st.AutoCheck && st.AutoInstall
	// Отказ при попытке применения не должен скрывать новую ошибку проверки.
	switch v.Error {
	case "editor", "pending", "stale", "incompatible", "notesTooLarge":
		if st.CheckError != nil || st.CheckFailed && st.AutoCheck {
			v.Error = ""
		}
	}
	if v.Error == "" && !v.Busy {
		switch {
		case errors.Is(st.CheckError, channel.ErrDownload):
			v.Error = "downloadFailed"
		case errors.Is(st.CheckError, channel.ErrNoSpace):
			v.Error = "noSpace"
		case errors.Is(st.CheckError, channel.ErrPreparation):
			v.Error = "stageFailed"
		case errors.Is(st.CheckError, channel.ErrSignature):
			v.Error = "signature"
		case errors.Is(st.CheckError, channel.ErrEmpty):
			v.Error = "empty"
		case errors.Is(st.CheckError, notestore.ErrTooLarge):
			v.Error = "notesTooLarge"
		case errors.Is(st.CheckError, notestore.ErrCorrupt):
			v.Error = "notesInvalid"
		case errors.Is(st.CheckError, notestore.ErrRead), errors.Is(st.CheckError, notestore.ErrClosed):
			v.Error = "notesUnavailable"
		case errors.Is(st.CheckError, channel.ErrIncompatible):
			v.Error = "incompatible"
		case errors.Is(st.CheckError, channel.ErrUnsettled):
			v.Error = "pending"
		case errors.Is(st.CheckError, channel.ErrRejected):
			v.Error = "stale"
		case st.CheckError != nil || st.CheckFailed && st.AutoCheck:
			v.Error = "offline"
		}
	}
	v.Channel, v.Target = st.Channel, st.Version
	v.Pending, v.Downloaded, v.Ready = st.Pending || st.Channel != st.Installed, st.Downloaded, ""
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
	case "update-switch":
		return r.Enabled == nil && r.Operation == "" && r.Token == "" && (r.Channel == "dev" || r.Channel == "stable")
	case "update-automatic":
		return r.Enabled != nil && r.Channel == "" && r.Token == "" && r.Operation == ""
	case "update-reset", "update-cancel":
		return r.Enabled == nil && r.Channel == "" && r.Token == "" && r.Operation == ""
	case "update-apply":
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
	if r.Type == "update-cancel" {
		if p.cancel != nil {
			p.cancel()
		}
		return
	}
	if p.busy || s.exitPending || s.exiting || p.record.ID == "" {
		return
	}
	w := s.worker.Load()
	if w == nil && r.Type != "update-automatic" {
		return
	}
	p.problem = ""
	p.problemStage = ""
	p.busy = true
	ctx := p.ctx
	if r.Type == "update-switch" {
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

// Выбор канала сохраняется независимо. Подготовку разрешаем только для проверенного профиля.
func (p updatePanel) checkCandidate(v channel.Verified) error {
	if !profileSettled.Load() || unsafeExit.Load() || p.bridge.inflight.Load() != 0 {
		return channel.ErrUnsettled
	}
	store := p.bridge.store.Load()
	if store == nil {
		return notestore.ErrClosed
	}
	if err := v.CheckPreview(p.record, openProfile, store); err != nil {
		if errors.Is(err, notestore.ErrTooLarge) || errors.Is(err, notestore.ErrCorrupt) || errors.Is(err, notestore.ErrRead) || errors.Is(err, notestore.ErrClosed) {
			return err
		}
		return channel.ErrIncompatible
	}
	return nil
}

func (s *desktopSession) performUpdate(ctx context.Context, w *channel.Worker, p updatePanel, r controlRequest) {
	var problem string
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
	case "update-switch":
		if err := w.Prefer(ctx, r.Channel); errors.Is(err, channel.ErrPreparation) {
			problem = "prepareFailed"
		} else if err != nil {
			problem = "save"
		}
	case "update-reset":
		if w.Choose(ctx, channel.Cursor{}) != nil {
			problem = "save"
		}
	}
	if p.cancel != nil {
		if ctx.Err() != nil {
			problem = ""
		}
		p.cancel()
	}
	s.mu.Lock()
	s.updates.cancel = nil
	s.updates.record = p.record
	s.updates.busy = false
	s.updates.problem = problem
	s.mu.Unlock()
}
