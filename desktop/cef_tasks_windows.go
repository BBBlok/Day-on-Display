package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	"day-on-display/desktop/internal/notestore"
	"golang.org/x/sys/windows"
)

const cefNotesLimit = notestore.MaxWireBytes

var cefOpenInShell = windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteW")

type cefTasksBridge struct {
	windows           cefWindowGroup
	inflight          atomic.Int32
	frozen            atomic.Bool
	store             atomic.Pointer[notestore.Store]
	storeReady        chan struct{}
	firstAttempt      chan struct{}
	nativeData        string
	state             atomic.Uint32
	editor            *cefEditor
	editorSetupFailed bool
	appearance        atomic.Pointer[cefEditorAppearance]
}

type cefEditorAppearance struct {
	Language string `json:"language"`
	Light    bool   `json:"light"`
}

func (bridge *cefTasksBridge) editorAppearance() cefEditorAppearance {
	if appearance := bridge.appearance.Load(); appearance != nil {
		return *appearance
	}
	return cefEditorAppearance{Language: "en"}
}

func (bridge *cefTasksBridge) setEditorAppearance(appearance cefEditorAppearance) {
	bridge.appearance.Store(&appearance)
	if bridge.editor != nil {
		if hwnd := bridge.editor.window.Load(); hwnd != 0 {
			postMessage.Call(hwnd, wmPollRequested, 0, 0)
		}
	}
}

func newCEFTasksBridge(nativeData string) *cefTasksBridge {
	bridge := &cefTasksBridge{nativeData: nativeData, storeReady: make(chan struct{}), firstAttempt: make(chan struct{})}
	if nativeData == "" {
		bridge.state.Store(apiOffline)
	}
	return bridge
}

func (bridge *cefTasksBridge) runStore(ctx context.Context) {
	first := true
	for ctx.Err() == nil {
		store, err := notestore.Open(bridge.nativeData)
		if err == nil {
			defer store.Close()
			defer bridge.store.Store(nil)
			if err := store.RefreshBackup(); err != nil {
				log.Print("CEF: не удалось синхронизировать копии заметок")
			}
			_, _ = store.Read()
			bridge.store.Store(store)
			close(bridge.storeReady)
			if first {
				close(bridge.firstAttempt)
			}
			log.Print("CEF: Go получил владение каталогом задач")
			states, unsubscribe := store.Subscribe()
			defer unsubscribe()
			for {
				select {
				case <-ctx.Done():
					return
				case state := <-states:
					if state.Error != "" {
						bridge.state.Store(apiOffline)
					} else if state.HasSnapshot {
						bridge.state.Store(apiReady)
					}
				}
			}
		}
		bridge.state.Store(apiOffline)
		if first {
			close(bridge.firstAttempt)
			first = false
		}
		log.Printf("CEF: Go-хранилище недоступно: %v", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

type cefTaskRequest struct {
	Op    string          `json:"op"`
	Value json.RawMessage `json:"value"`
}

func (bridge *cefTasksBridge) reply(ctx context.Context, role cefRole, raw string) (int, string) {
	if bridge.frozen.Load() {
		return 503, "busy"
	}
	var request cefTaskRequest
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF {
		return 400, "invalid_request"
	}
	if role == cefEditorRole && request.Op == "editor.scope" && len(request.Value) == 0 && bridge.editor != nil {
		return 200, fmt.Sprintf("%q", bridge.editor.scope)
	}
	if role == cefEditorRole && request.Op == "editor.appearance" && len(request.Value) == 0 {
		body, _ := json.Marshal(bridge.editorAppearance())
		return 200, string(body)
	}
	if (role == cefSceneRole || role == cefEditorRole) && request.Op == "tasks.watch" && len(request.Value) == 0 {
		if bridge.nativeData != "" {
			// При отказе открытия клиент должен увидеть offline уже при первом чтении.
			select {
			case <-ctx.Done():
				return 1, "tasks_unavailable"
			case <-bridge.firstAttempt:
			}
			return 200, "true"
		}
		return 200, "false"
	}
	if role != cefSceneRole && (role != cefEditorRole || request.Op != "tasks.read" && request.Op != "tasks.save") {
		return 403, "invalid_role"
	}
	switch request.Op {
	case "scene.appearance":
		var appearance cefEditorAppearance
		if len(request.Value) > 128 || json.Unmarshal(request.Value, &appearance) != nil ||
			appearance.Language != "en" && appearance.Language != "ru" && appearance.Language != "es" {
			return 400, "invalid_appearance"
		}
		bridge.setEditorAppearance(appearance)
		return 200, "null"
	case "tasks.read":
		if len(request.Value) != 0 {
			return 400, "invalid_request"
		}
		if bridge.nativeData != "" {
			return bridge.replyStore(nil)
		}
	case "tasks.save":
		if len(request.Value) > cefNotesLimit {
			return 413, "body_too_large"
		}
		if len(request.Value) == 0 || request.Value[0] != '{' {
			return 400, "invalid_request"
		}
		if bridge.nativeData != "" {
			return bridge.replyStore(request.Value)
		}
	case "tasks.editor":
		var language string
		if json.Unmarshal(request.Value, &language) != nil || language != "en" && language != "ru" && language != "es" {
			return 400, "invalid_language"
		}
		if bridge.nativeData != "" {
			if bridge.editor == nil {
				if bridge.editorSetupFailed {
					return 503, "editor_unavailable"
				}
				return 503, "editor_pending"
			}
			if err := bridge.editor.open(ctx); err != nil {
				log.Printf("CEF: открыть редактор: %v", err)
				return 503, "editor_unavailable"
			}
			return 200, "null"
		}
	default:
		return 400, "invalid_request"
	}
	return 1, "tasks_unavailable"
}

func (bridge *cefTasksBridge) replyStore(value json.RawMessage) (int, string) {
	store := bridge.store.Load()
	if store == nil {
		if bridge.state.Load() == 0 {
			return 1, "tasks_starting"
		}
		return 1, "tasks_unavailable"
	}
	var snapshot notestore.Snapshot
	var err error
	if value == nil {
		snapshot, err = store.Read()
	} else {
		snapshot, err = store.Save(value)
	}
	if err == nil {
		return 200, snapshot.JSON
	}
	var failure *notestore.Failure
	if errors.As(err, &failure) {
		return failure.Status, failure.Code
	}
	return 500, "storage_error"
}

func cefOpenDefault(target string) bool {
	address, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return false
	}
	result, _, _ := cefOpenInShell.Call(0, 0, uintptr(unsafe.Pointer(address)), 0, 0, 1)
	return result > 32
}
