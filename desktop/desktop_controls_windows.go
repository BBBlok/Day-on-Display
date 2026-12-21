package main

import (
	"context"
	_ "embed"
	"fmt"
	"log"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	controlTimerID      = 1
	controlWidth        = 480
	controlHeight       = 520
	controlMinWidth     = 400
	controlMinHeight    = 350
	controlStartTimeout = 15 * time.Second
	controlBackground   = 0x1D1918 // COLORREF
	controlText         = 0xEBE6E4
	wmSize              = 0x0005
	wmGetMinMaxInfo     = 0x0024
	wmCommand           = 0x0111
	wmStaticColor       = 0x0138
	wmDPIChanged        = 0x02E0
	wmQueryEndSession   = 0x0011
	wmEndSession        = 0x0016
)

var (
	controlWindows    sync.Map
	loadIcon          = user32.NewProc("LoadIconW")
	createControlIcon = user32.NewProc("CreateIconFromResourceEx")
	destroyIcon       = user32.NewProc("DestroyIcon")
	loadCursor        = user32.NewProc("LoadCursorW")
	setWindowText     = user32.NewProc("SetWindowTextW")
	showControlWindow = user32.NewProc("ShowWindow")
	peekMessage       = user32.NewProc("PeekMessageW")
	waitWindowMessage = user32.NewProc("MsgWaitForMultipleObjectsEx")
	messageBox        = user32.NewProc("MessageBoxW")
	dwmSetAttribute   = dwmAPI.NewProc("DwmSetWindowAttribute")
	controlGDI        = windows.NewLazySystemDLL("gdi32.dll")
	createSolidBrush  = controlGDI.NewProc("CreateSolidBrush")
	deleteGDIObject   = controlGDI.NewProc("DeleteObject")
	setTextColor      = controlGDI.NewProc("SetTextColor")
	setBackground     = controlGDI.NewProc("SetBkColor")
)

//go:embed controls/icon.png
var controlIcon []byte

type desktopControls struct {
	app          *desktopApp
	ctx          context.Context
	stop         context.CancelFunc
	window       uintptr
	diagnostics  controlDiagnostics
	brush        uintptr
	icon         uintptr
	class        *uint16
	instance     windows.Handle
	panelOpen    bool
	ready        bool
	initDeadline time.Time
	lastState    string
	sequence     uint64
	state        controlState
	panel        *cefPanel
}

type minMaxInfo struct {
	Reserved, MaxSize, MaxPosition, MinTrackSize, MaxTrackSize point
}

var desktopControlsProc = syscall.NewCallback(func(hwnd, message, wParam, lParam uintptr) uintptr {
	if value, ok := controlWindows.Load(hwnd); ok {
		controls := value.(*desktopControls)
		switch message {
		case wmClose:
			controls.hidePanel()
			return 0
		case showPanelMessage:
			controls.showPanel()
			return 0
		case wmQueryEndSession:
			return 1
		case wmEndSession:
			if wParam != 0 {
				controls.stop()
			}
			return 0
		case wmSize:
			if wParam != 1 {
				controls.layoutDiagnostics()
				if controls.panel != nil {
					controls.panel.resize()
				}
			}
		case wmCommand:
			if controls.diagnostics.copyButton != 0 && lParam == controls.diagnostics.copyButton && wParam>>16 == 0 {
				controls.copyDiagnostics()
				return 0
			}
		case wmGetMinMaxInfo:
			dpi := controlDPI(hwnd)
			info := (*minMaxInfo)(unsafe.Pointer(lParam))
			info.MinTrackSize = point{int32(scaleControl(controlMinWidth, dpi)), int32(scaleControl(controlMinHeight, dpi))}
			return 0
		case wmDPIChanged:
			rect := (*rectangle)(unsafe.Pointer(lParam))
			setWindowPos.Call(hwnd, 0, uintptr(rect.Left), uintptr(rect.Top), uintptr(rect.Right-rect.Left), uintptr(rect.Bottom-rect.Top), 0x0014)
			controls.layoutDiagnostics()
			if controls.panel != nil {
				controls.panel.resize()
			}
			return 0
		case wmStaticColor:
			setTextColor.Call(wParam, controlText)
			setBackground.Call(wParam, controlBackground)
			return controls.brush
		case wmTimer:
			if wParam == controlTimerID {
				controls.tick()
				return 0
			}
		case wmPollRequested:
			if controls.panel != nil {
				controls.tick()
			}
			return 0
		}
	}
	result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
	return result
})

func controlDPI(window uintptr) uintptr {
	dpi, _, _ := getDPIForWindow.Call(window)
	if dpi == 0 {
		return baseWindowsDPI
	}
	return dpi
}

func scaleControl(size, dpi uintptr) uintptr {
	return (size*dpi + baseWindowsDPI/2) / baseWindowsDPI
}

func createDesktopControlsClass(ctx context.Context, stop context.CancelFunc, app *desktopApp, name string) (*desktopControls, error) {
	restore, err := useDPIContext(perMonitorV2)
	if err != nil {
		return nil, err
	}
	defer restore()
	controls := &desktopControls{
		app: app, ctx: ctx, stop: stop, class: windows.StringToUTF16Ptr(name),
		state: controlState{Wallpaper: "starting", Monitor: -1, AutostartAvailable: app.autostart != nil},
	}
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &controls.instance); err != nil {
		return nil, err
	}
	controls.brush, _, _ = createSolidBrush.Call(controlBackground)
	controls.icon, _, _ = createControlIcon.Call(uintptr(unsafe.Pointer(&controlIcon[0])), uintptr(len(controlIcon)), 1, 0x00030000, 32, 32, 0)
	icon := controls.icon
	if icon == 0 {
		icon, _, _ = loadIcon.Call(0, 32512) // IDI_APPLICATION
	}
	cursor, _, _ := loadCursor.Call(0, 32512) // IDC_ARROW
	class := windowClass{
		WndProc: desktopControlsProc, Instance: uintptr(controls.instance), Name: controls.class,
		Icon: icon, Cursor: cursor, Background: controls.brush,
	}
	if ok, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); ok == 0 {
		deleteGDIObject.Call(controls.brush)
		if controls.icon != 0 {
			destroyIcon.Call(controls.icon)
		}
		return nil, fmt.Errorf("зарегистрировать окно управления: %w", err)
	}
	title := windows.StringToUTF16Ptr("Day on Display")
	window, _, err := createWindowEx.Call(windowExTool, uintptr(unsafe.Pointer(controls.class)), uintptr(unsafe.Pointer(title)),
		0x02CF0000, 0x80000000, 0x80000000, controlWidth, controlHeight, 0, 0, uintptr(controls.instance), 0)
	if window == 0 {
		controls.close()
		return nil, fmt.Errorf("создать окно управления: %w", err)
	}
	controls.window = window
	controlWindows.Store(window, controls)
	enabled := uint32(1)
	if hr, _, _ := dwmSetAttribute.Call(window, 20, uintptr(unsafe.Pointer(&enabled)), 4); int32(hr) < 0 {
		dwmSetAttribute.Call(window, 19, uintptr(unsafe.Pointer(&enabled)), 4)
	}
	dpi := controlDPI(window)
	setWindowPos.Call(window, 0, 0, 0, scaleControl(controlWidth, dpi), scaleControl(controlHeight, dpi), 0x0016)
	if err := controls.createDiagnostics(); err != nil {
		controls.close()
		return nil, err
	}
	if id, _, err := setTimer.Call(window, controlTimerID, 200, 0); id == 0 {
		controls.close()
		return nil, fmt.Errorf("запустить таймер панели: %w", err)
	}
	return controls, nil
}

func (controls *desktopControls) showPanel() {
	if controls.ctx.Err() != nil {
		return
	}
	if !controls.panelOpen {
		if err := controls.setTaskbarStyle(true); err != nil {
			log.Printf("[WARN] Панель задач: %v", err)
		}
		controls.panelOpen = true
		if auto := controls.app.autostart; auto != nil {
			auto.start("Status")
		}
		controls.renderDiagnostics()
	}
	if minimized, _, _ := isIconic.Call(controls.window); minimized != 0 {
		showControlWindow.Call(controls.window, 9) // SW_RESTORE
	} else {
		showControlWindow.Call(controls.window, 5) // SW_SHOW
	}
	setForegroundWindow.Call(controls.window)
	if controls.panel != nil {
		controls.panel.activated()
	}
	if !controls.ready {
		focusControl.Call(controls.diagnostics.journal)
	}
}

func (controls *desktopControls) hidePanel() {
	if controls.app.session == nil || !controls.app.session.trayPresent.Load() {
		log.Print("[WARN] Значок в трее ещё недоступен. Панель оставлена открытой.")
		return
	}
	controls.panelOpen = false
	if controls.panel != nil {
		controls.panel.hidden()
	}
	showControlWindow.Call(controls.window, 0) // SW_HIDE
	if err := controls.setTaskbarStyle(false); err != nil {
		log.Printf("[WARN] Панель задач: %v", err)
	}
}

func (controls *desktopControls) setTaskbarStyle(show bool) error {
	style, _, _ := getWindowStyle.Call(controls.window, windowExStyle)
	next := style | windowExTool
	if show {
		next = style &^ windowExTool
	}
	if next == style {
		return nil
	}
	if old, _, err := setWindowStyle.Call(controls.window, windowExStyle, next); old == 0 && err != windows.ERROR_SUCCESS {
		return fmt.Errorf("сменить стиль окна управления: %w", err)
	}
	const frameChanged = 0x0037 // FRAMECHANGED | NOACTIVATE | NOZORDER | NOMOVE | NOSIZE
	if ok, _, err := setWindowPos.Call(controls.window, 0, 0, 0, 0, 0, frameChanged); ok == 0 {
		return fmt.Errorf("обновить рамку окна управления: %w", err)
	}
	return nil
}

func (controls *desktopControls) tick() {
	if controls.ctx.Err() != nil {
		return
	}
	if controls.panel != nil {
		controls.panel.tick()
	}
}

func pumpDesktopMessages(ctx context.Context, stop context.CancelFunc, until time.Time, done func() bool) {
	var message windowMessage
	for ctx.Err() == nil && (done == nil || !done()) {
		wait := uintptr(100)
		if !until.IsZero() {
			if remaining := time.Until(until); remaining <= 0 {
				return
			} else {
				wait = min(wait, uintptr(remaining/time.Millisecond)+1)
			}
		}
		result, _, err := waitWindowMessage.Call(0, 0, wait, 0x04FF, 0x0004) // QS_ALLINPUT | MWMO_INPUTAVAILABLE
		if uint32(result) == 0xFFFFFFFF {
			log.Printf("[ERROR] Ожидание сообщений панели: %v", err)
			stop()
			return
		}
		for ctx.Err() == nil && (done == nil || !done()) {
			ok, _, _ := peekMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0, 1)
			if ok == 0 {
				break
			}
			if message.Message == 0x0012 { // WM_QUIT
				stop()
				return
			}
			dispatchDesktopMessage(&message)
		}
	}
}

func (controls *desktopControls) close() {
	if controls.panel != nil {
		controls.panel.close()
	}
	if controls.window != 0 {
		killTimer.Call(controls.window, controlTimerID)
		controlWindows.Delete(controls.window)
		destroyWindow.Call(controls.window)
	}
	unregisterClass.Call(uintptr(unsafe.Pointer(controls.class)), uintptr(controls.instance))
	// Windows освобождает фоновую кисть при снятии регистрации класса.
	if controls.icon != 0 {
		destroyIcon.Call(controls.icon)
	}
}
