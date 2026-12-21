package main

import (
	"encoding/json"
	"io"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

type controlState struct {
	Updates            updateView `json:"updates"`
	Wallpaper          string     `json:"wallpaper"`
	WallpaperDetail    string     `json:"wallpaperDetail,omitempty"`
	API                string     `json:"api"`
	SceneReady         bool       `json:"sceneReady"`
	ManualPause        bool       `json:"manualPause"`
	AutoPause          bool       `json:"autoPause"`
	AutostartAvailable bool       `json:"autostartAvailable"`
	Autostart          string     `json:"autostart"`
	AutostartPending   bool       `json:"autostartPending"`
	AutostartWorking   bool       `json:"autostartWorking"`
	Monitors           []string   `json:"monitors"`
	Monitor            int        `json:"monitor"`
	MonitorRevision    uint64     `json:"monitorRevision"`
	MonitorMessage     string     `json:"monitorMessage"`
}

type controlRequest struct {
	Channel   string  `json:"channel"`
	Token     string  `json:"token"`
	Operation string  `json:"operation"`
	Type      string  `json:"type"`
	Enabled   *bool   `json:"enabled"`
	Index     *int    `json:"index"`
	Revision  *uint64 `json:"revision"`
}

func parseControlRequest(message string) (controlRequest, bool) {
	var request controlRequest
	if len(message) > 256 {
		return request, false
	}
	decoder := json.NewDecoder(strings.NewReader(message))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil || decoder.Decode(&struct{}{}) != io.EOF {
		return request, false
	}
	if strings.HasPrefix(request.Type, "update-") {
		return request, validUpdateRequest(request)
	}
	if request.Channel != "" || request.Token != "" || request.Operation != "" {
		return request, false
	}
	switch request.Type {
	case "ready", "pause", "autostart", "copy", "clear":
		return request, request.Enabled == nil && request.Index == nil && request.Revision == nil
	case "auto-pause", "processes":
		return request, request.Enabled != nil && request.Index == nil && request.Revision == nil
	case "monitor":
		return request, request.Enabled == nil && request.Index != nil && *request.Index >= 0 && request.Revision != nil
	default:
		return request, false
	}
}

func (panel *cefPanel) handleAction(request controlRequest) {
	controls := panel.desktopControls
	if strings.HasPrefix(request.Type, "update-") {
		controls.lastState = ""
		controls.app.session.handleUpdate(request)
		return
	}
	switch request.Type {
	case "pause", "auto-pause":
		if !panel.state.SceneReady {
			return
		}
		settings := panel.settings
		settings.mu.Lock()
		defer settings.mu.Unlock()
		if request.Type == "pause" {
			settings.manualPause = !settings.manualPause
		} else {
			settings.autoPause = *request.Enabled
		}
		if settings.sceneWindow != 0 {
			postMessage.Call(settings.sceneWindow, wmPollRequested, 0, 0)
		}
	case "autostart":
		if auto := controls.app.autostart; auto != nil && auto.pending == nil {
			action := "Status"
			switch controls.state.Autostart {
			case "Disabled":
				action = "Enable"
			case "Enabled":
				action = "Remove"
			}
			controls.state.AutostartWorking = true
			auto.start(action)
		}
	case "monitor":
		if panel.state.SceneReady {
			panel.settings.selectMonitor(*request.Index, *request.Revision)
		}
	case "processes":
		panel.showProcesses = *request.Enabled
		panel.processView = processView{}
	case "clear":
		if panel.showProcesses {
			return
		}
		controls.sequence = sessionJournal.clear()
		controls.renderJournal(true)
	case "copy":
		text := sessionJournal.text(controls.sequence)
		if panel.showProcesses {
			text = panel.processView.text
		}
		controls.send(map[string]any{"type": "copy-result", "ok": text != "" && copyJournal(controls.window, text)})
	}
}

func (controls *desktopControls) pollAutostart() {
	if auto := controls.app.autostart; auto != nil {
		select {
		case state := <-auto.pending:
			auto.pending = nil
			controls.state.Autostart = state
			controls.state.AutostartWorking = false
		default:
		}
	}
}

func (controls *desktopControls) renderState() {
	state := controls.state
	state.Updates = controls.app.session.updateView()
	if auto := controls.app.autostart; auto != nil && auto.pending != nil {
		state.AutostartPending = true
	}
	body, err := json.Marshal(map[string]any{"type": "state", "state": state})
	if err == nil && string(body) != controls.lastState {
		controls.lastState = string(body)
		controls.post(controls.lastState)
	}
}

func (controls *desktopControls) renderJournal(reset bool) {
	first, records := sessionJournal.read(controls.sequence, 40)
	if !reset && len(records) == 0 {
		return
	}
	controls.send(map[string]any{"type": "journal", "records": records, "first": first, "reset": reset})
	if len(records) != 0 {
		controls.sequence = records[len(records)-1].Sequence
	}
}

func (controls *desktopControls) send(message any) {
	body, err := json.Marshal(message)
	if err != nil {
		return
	}
	controls.post(string(body))
}

func (controls *desktopControls) post(message string) {
	if controls.panel != nil {
		controls.panel.post(message)
	}
}

var (
	openClipboard    = user32.NewProc("OpenClipboard")
	closeClipboard   = user32.NewProc("CloseClipboard")
	emptyClipboard   = user32.NewProc("EmptyClipboard")
	setClipboardData = user32.NewProc("SetClipboardData")
	clipboardKernel  = windows.NewLazySystemDLL("kernel32.dll")
	globalAlloc      = clipboardKernel.NewProc("GlobalAlloc")
	globalLock       = clipboardKernel.NewProc("GlobalLock")
	globalUnlock     = clipboardKernel.NewProc("GlobalUnlock")
	globalFree       = clipboardKernel.NewProc("GlobalFree")
)

func copyJournal(window uintptr, value string) bool {
	chars, err := windows.UTF16FromString(strings.ReplaceAll(value, "\x00", "�"))
	if err != nil {
		return false
	}
	mem, _, _ := globalAlloc.Call(2, uintptr(len(chars))*2) // GMEM_MOVEABLE
	if mem == 0 {
		return false
	}
	defer func() {
		if mem != 0 {
			globalFree.Call(mem)
		}
	}()
	address, _, _ := globalLock.Call(mem)
	if address == 0 {
		return false
	}
	copy(unsafe.Slice((*uint16)(unsafe.Pointer(address)), len(chars)), chars)
	globalUnlock.Call(mem)
	if ok, _, _ := openClipboard.Call(window); ok == 0 {
		return false
	}
	defer closeClipboard.Call()
	if ok, _, _ := emptyClipboard.Call(); ok == 0 {
		return false
	}
	if ok, _, _ := setClipboardData.Call(13, mem); ok == 0 { // CF_UNICODETEXT
		return false
	}
	mem = 0 // Буфер теперь принадлежит Windows.
	return true
}
