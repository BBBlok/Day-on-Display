package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

const (
	trayIconID         = 1
	trayMessage        = 0x8055
	showPanelMessage   = install.ShowPanel
	trayContextMenu    = 0x007B
	trayLeftButtonUp   = 0x0202
	trayRightButtonUp  = 0x0205
	traySelect         = 0x0400
	trayKeySelect      = 0x0401
	trayAdd            = 0
	trayModify         = 1
	trayDelete         = 2
	traySetFocus       = 3
	traySetVersion     = 4
	trayRetryCommand   = 1
	trayJournalCommand = 2
	trayCloseCommand   = 3
	trayPanelCommand   = 4
	trayEditorCommand  = 5
	trayTimerID        = 1
	wmEnterMenuLoop    = 0x0211
)

var (
	shellNotifyIcon      = windows.NewLazySystemDLL("shell32.dll").NewProc("Shell_NotifyIconW")
	registerShellMessage = user32.NewProc("RegisterWindowMessageW")
	setForegroundWindow  = user32.NewProc("SetForegroundWindow")
	isIconic             = user32.NewProc("IsIconic")
	getCursorPosition    = user32.NewProc("GetCursorPos")
	createPopupMenu      = user32.NewProc("CreatePopupMenu")
	appendMenu           = user32.NewProc("AppendMenuW")
	trackPopupMenu       = user32.NewProc("TrackPopupMenu")
	destroyMenu          = user32.NewProc("DestroyMenu")
	endTrayMenu          = user32.NewProc("EndMenu")
	trayWindows          sync.Map
)

const (
	controlWindowClass = install.ControlClass
	trayWindowClass    = install.TrayClass
	trayWindowTitle    = install.TrayTitle
)

type notifyIconData struct {
	Size                uint32
	Window              uintptr
	ID, Flags, Callback uint32
	Icon                uintptr
	Tip                 [128]uint16
	State, StateMask    uint32
	Info                [256]uint16
	Version             uint32
	InfoTitle           [64]uint16
	InfoFlags           uint32
	GUID                windows.GUID
	BalloonIcon         uintptr
}

type desktopTray struct {
	ctx                          context.Context
	session                      *desktopSession
	window, icon, taskbarCreated uintptr
	journal, journalText         uintptr
	processView                  processView
	present, version4            bool
	retryAt                      time.Time
	notifyIcon                   func(uintptr, *notifyIconData) bool
	openEditor                   func()
	windowName                   string
}

var desktopTrayProc = syscall.NewCallback(func(hwnd, message, wParam, lParam uintptr) uintptr {
	if value, ok := trayWindows.Load(hwnd); ok {
		tray := value.(*desktopTray)
		if hwnd == tray.journal {
			switch message {
			case wmSize:
				setWindowPos.Call(tray.journalText, 0, 0, 0, uintptr(uint16(lParam)), uintptr(uint16(lParam>>16)), 0x0014)
			case wmClose:
				showControlWindow.Call(hwnd, 0) // SW_HIDE
				return 0
			}
			result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
			return result
		}
		if tray.taskbarCreated != 0 && message == tray.taskbarCreated {
			tray.present = false
			tray.session.trayPresent.Store(false)
			tray.retryAt = time.Time{}
			tray.ensure(time.Now())
			return 0
		}
		switch message {
		case trayMessage:
			tray.onTrayMessage(wParam, lParam)
			return 0
		case showPanelMessage:
			tray.session.showPanel()
			return 0
		case wmEnterMenuLoop:
			if wParam != 0 {
				at, status := time.Now(), tray.session.wallpaperStatus()
				go logTrayEvent(at, status.attempt, "tray.menu.open")
			}
		case wmCommand:
			if lParam == 0 {
				tray.command(wParam)
				return 0
			}
		case wmQueryEndSession:
			return 1
		case wmClose:
			tray.session.requestTrayExit()
			return 0
		case wmEndSession:
			if wParam != 0 {
				tray.session.requestExit()
			}
			return 0
		case wmTimer:
			if wParam == trayTimerID {
				if tray.ctx.Err() != nil {
					endTrayMenu.Call()
				} else {
					now := time.Now()
					tray.ensure(now)
					if tray.journal != 0 && tray.processView.refresh(tray.journal, now) {
						tray.renderJournalView(false)
					}
				}
				return 0
			}
		}
	}
	result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
	return result
})

// Скрытое верхнеуровневое окно получает TaskbarCreated и обслуживает меню
// на своём потоке, даже если поток сцены занят.
func (tray *desktopTray) run(ready chan<- struct{}) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var instance windows.Handle
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance); err != nil {
		return err
	}
	className := trayWindowClass
	if tray.windowName != "" {
		className = tray.windowName
	}
	name := windows.StringToUTF16Ptr(className)
	class := windowClass{WndProc: desktopTrayProc, Instance: uintptr(instance), Name: name}
	if ok, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); ok == 0 {
		return fmt.Errorf("зарегистрировать окно трея: %w", err)
	}
	defer unregisterClass.Call(uintptr(unsafe.Pointer(name)), uintptr(instance))
	title := windows.StringToUTF16Ptr(trayWindowTitle)
	window, _, err := createWindowEx.Call(windowExTool, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)), 0, 0, 0, 0, 0, 0, 0, uintptr(instance), 0)
	if window == 0 {
		return fmt.Errorf("создать окно трея: %w", err)
	}
	defer destroyWindow.Call(window)
	tray.window = window
	trayWindows.Store(window, tray)
	defer trayWindows.Delete(window)
	tray.icon, _, _ = createControlIcon.Call(uintptr(unsafe.Pointer(&controlIcon[0])), uintptr(len(controlIcon)), 1, 0x00030000, 32, 32, 0)
	if tray.icon == 0 {
		tray.icon, _, _ = loadIcon.Call(0, 32512) // IDI_APPLICATION
	} else {
		defer destroyIcon.Call(tray.icon)
	}
	taskbar := windows.StringToUTF16Ptr("TaskbarCreated")
	tray.taskbarCreated, _, _ = registerShellMessage.Call(uintptr(unsafe.Pointer(taskbar)))
	if id, _, err := setTimer.Call(window, trayTimerID, 200, 0); id == 0 {
		return fmt.Errorf("запустить таймер трея: %w", err)
	}
	defer killTimer.Call(window, trayTimerID)
	defer func() {
		if tray.present {
			tray.notify(trayDelete)
			tray.session.trayPresent.Store(false)
		}
		if validWindow(tray.journal) {
			trayWindows.Delete(tray.journal)
			destroyWindow.Call(tray.journal)
		}
	}()
	close(ready)
	tray.ensure(time.Now())
	var message windowMessage
	for tray.ctx.Err() == nil {
		result, _, err := getMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		switch int32(result) {
		case -1:
			return fmt.Errorf("цикл сообщений трея: %w", err)
		case 0:
			return nil
		}
		dispatchDesktopMessage(&message)
	}
	return nil
}

func (tray *desktopTray) notify(action uintptr) bool {
	if tray.window == 0 {
		return false
	}
	data := notifyIconData{
		Size: uint32(unsafe.Sizeof(notifyIconData{})), Window: tray.window, ID: trayIconID,
		Flags:    0x0001 | 0x0002 | 0x0004 | 0x0080, // NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP
		Callback: trayMessage, Icon: tray.icon, Version: 4,
	}
	copy(data.Tip[:], windows.StringToUTF16("Day on Display"))
	if tray.notifyIcon != nil {
		return tray.notifyIcon(action, &data)
	}
	ok, _, _ := shellNotifyIcon.Call(action, uintptr(unsafe.Pointer(&data)))
	return ok != 0
}

func (tray *desktopTray) ensure(now time.Time) {
	if tray.window == 0 || tray.present || now.Before(tray.retryAt) {
		return
	}
	tray.retryAt = now.Add(2 * time.Second)
	if tray.notify(trayAdd) || tray.notify(trayModify) {
		tray.present = true
		tray.version4 = tray.notify(traySetVersion)
		tray.session.trayPresent.Store(true)
		go logTrayEvent(time.Now(), 0, "tray")
	}
}

func logTrayEvent(at time.Time, attempt int, name string) {
	if name == "tray" {
		if startupDiagnostics == "on" {
			recordStartup(at, sceneTrace{}, name, true, true)
		}
		startupLog.Printf("Значок в трее зарегистрирован за %s от Go", at.Sub(goStart).Round(time.Millisecond))
		return
	}
	if startupDiagnostics == "on" {
		recordStartup(at, sceneTrace{attempt: attempt}, name, nil, true)
	}
}

func trayEvent(wParam, lParam uintptr, version4 bool) (uint16, bool) {
	if version4 {
		return uint16(lParam), uint16(lParam>>16) == trayIconID
	}
	return uint16(lParam), wParam == trayIconID
}

func (tray *desktopTray) onTrayMessage(wParam, lParam uintptr) {
	event, own := trayEvent(wParam, lParam, tray.version4)
	if !own || !tray.present || tray.ctx.Err() != nil {
		return
	}
	switch event {
	case traySelect, trayKeySelect, trayLeftButtonUp:
		tray.session.showPanel()
	case trayContextMenu:
		if tray.version4 {
			tray.menu()
		}
	case trayRightButtonUp:
		if !tray.version4 {
			tray.menu()
		}
	}
}

func (tray *desktopTray) menu() {
	menu, _, _ := createPopupMenu.Call()
	if menu == 0 {
		return
	}
	defer destroyMenu.Call(menu)
	status := tray.session.wallpaperStatus()
	if status.detail == "" {
		switch status.state {
		case "active":
			status.detail = windowsText("Сцена CEF работает", "CEF scene running", "Escena CEF activa")
		case "paused":
			status.detail = windowsText("Обои приостановлены", "Wallpaper paused", "Fondo en pausa")
		case "automatic":
			status.detail = windowsText("Автопауза", "Automatic pause", "Pausa automática")
		}
	}
	if status.detail != "" {
		label := []rune(strings.Join(strings.Fields(status.detail), " "))
		if len(label) > 110 {
			label = append(label[:109], '…')
		}
		text := windows.StringToUTF16Ptr(strings.ReplaceAll(string(label), "&", "&&"))
		appendMenu.Call(menu, 0x0001, 0, uintptr(unsafe.Pointer(text))) // MF_GRAYED
		appendMenu.Call(menu, 0x0800, 0, 0)                             // MF_SEPARATOR
	}
	for _, item := range []struct {
		command uintptr
		text    string
	}{
		{trayPanelCommand, windowsText("Открыть панель", "Open panel", "Abrir panel")},
		{trayEditorCommand, windowsText("Открыть редактор заметок", "Open notes editor", "Abrir editor de notas")},
		{trayRetryCommand, windowsText("Повторить запуск обоев", "Retry wallpaper startup", "Reintentar el inicio del fondo")},
		{trayJournalCommand, windowsText("Открыть журнал", "Open event log", "Abrir registro")},
		{trayCloseCommand, windowsText("Выход", "Exit", "Salir")},
	} {
		if item.command == trayEditorCommand && tray.openEditor == nil {
			continue
		}
		if item.command == trayJournalCommand && tray.windowName != "" {
			continue
		}
		text := windows.StringToUTF16Ptr(item.text)
		if ok, _, _ := appendMenu.Call(menu, 0, item.command, uintptr(unsafe.Pointer(text))); ok == 0 {
			return
		}
	}
	var cursor point
	if ok, _, _ := getCursorPosition.Call(uintptr(unsafe.Pointer(&cursor))); ok == 0 {
		return
	}
	setForegroundWindow.Call(tray.window)
	const popupFlags = 0x0102 // TPM_RETURNCMD | TPM_RIGHTBUTTON
	selected, _, _ := trackPopupMenu.Call(menu, popupFlags, uintptr(cursor.X), uintptr(cursor.Y), 0, tray.window, 0)
	postMessage.Call(tray.window, 0, 0, 0) // WM_NULL завершает обработку системного меню.
	if selected == 0 {
		tray.notify(traySetFocus)
	} else {
		postMessage.Call(tray.window, wmCommand, selected, 0)
	}
}

func (tray *desktopTray) command(command uintptr) {
	if tray.ctx.Err() != nil {
		return
	}
	switch command {
	case trayEditorCommand:
		if tray.openEditor != nil {
			tray.openEditor()
		}
	case trayPanelCommand:
		tray.session.showPanel()
	case trayRetryCommand:
		tray.session.requestRetry()
		at, status := time.Now(), tray.session.wallpaperStatus()
		go logTrayEvent(at, status.attempt, "tray.retry")
	case trayJournalCommand:
		tray.showJournal()
	case trayCloseCommand:
		tray.session.requestTrayExit()
	}
}

func (tray *desktopTray) showJournal() {
	if tray.windowName != "" {
		return
	}
	if !validWindow(tray.journal) {
		class := windows.StringToUTF16Ptr(trayWindowClass)
		title := windows.StringToUTF16Ptr(windowsText("Day on Display — журнал событий", "Day on Display — event log", "Day on Display — registro de eventos"))
		var instance windows.Handle
		if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance); err != nil {
			return
		}
		window, _, err := createWindowEx.Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)),
			0x00CF0000, 0x80000000, 0x80000000, 680, 430, 0, 0, uintptr(instance), 0) // WS_OVERLAPPEDWINDOW
		if window == 0 {
			log.Printf("[ERROR] Открыть журнал из трея: %v", err)
			return
		}
		edit := windows.StringToUTF16Ptr("EDIT")
		const editStyle = 0x50210844 // CHILD | VISIBLE | VSCROLL | TABSTOP | READONLY | AUTOVSCROLL | MULTILINE
		var bounds rectangle
		getClientRect.Call(window, uintptr(unsafe.Pointer(&bounds)))
		field, _, err := createWindowEx.Call(0, uintptr(unsafe.Pointer(edit)), 0, editStyle,
			0, 0, uintptr(bounds.Right), uintptr(bounds.Bottom), window, 0, uintptr(instance), 0)
		if field == 0 {
			destroyWindow.Call(window)
			log.Printf("[ERROR] Создать поле журнала: %v", err)
			return
		}
		tray.journal, tray.journalText = window, field
		trayWindows.Store(window, tray)
		font, _, _ := stockControlFont.Call(17) // DEFAULT_GUI_FONT
		sendControlMessage.Call(field, wmSetFont, font, 0)
	}
	tray.processView = processView{text: cefTree.snapshot(), next: time.Now().Add(2 * time.Second)}
	tray.renderJournalView(true)
	showControlWindow.Call(tray.journal, 9)
	setForegroundWindow.Call(tray.journal)
	focusControl.Call(tray.journalText)
}

func (tray *desktopTray) renderJournalView(reset bool) {
	field := tray.journalText
	var top uintptr
	var start, end uint32
	if !reset {
		top, _, _ = sendControlMessage.Call(field, emGetFirstVisible, 0, 0)
		sendControlMessage.Call(field, emGetSel, uintptr(unsafe.Pointer(&start)), uintptr(unsafe.Pointer(&end)))
	}
	text := tray.processView.text + "\r\n\r\n" + windowsText("События", "Events", "Eventos") + "\r\n" + sessionJournal.text(^uint64(0))
	value := windows.StringToUTF16(strings.ReplaceAll(text, "\x00", "�"))
	setWindowText.Call(tray.journalText, uintptr(unsafe.Pointer(&value[0])))
	sendControlMessage.Call(field, emSetSel, uintptr(start), uintptr(end))
	current, _, _ := sendControlMessage.Call(field, emGetFirstVisible, 0, 0)
	sendControlMessage.Call(field, emLineScroll, 0, top-current)
}

func activateRunningPanel(show bool) bool {
	var host string
	if installedHost {
		var err error
		host, err = os.Executable()
		if err != nil {
			return false
		}
	}
	return install.Activate(show, host)
}
