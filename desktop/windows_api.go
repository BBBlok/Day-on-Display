//go:build windows

package main

import (
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	wmClose         = 0x0010
	wmDestroy       = 0x0002
	wmTimer         = 0x0113
	wmRawInput      = 0x00FF
	wmDesktopAV     = 0x8054
	wmPollRequested = 0x8058
	perMonitorV1    = ^uintptr(2)
	perMonitorV2    = ^uintptr(3)
	windowExStyle   = ^uintptr(19) // GWL_EXSTYLE (-20)
	windowExTool    = 0x00000080   // WS_EX_TOOLWINDOW
)

var (
	user32               = windows.NewLazySystemDLL("user32.dll")
	dwmAPI               = windows.NewLazySystemDLL("dwmapi.dll")
	getMonitorInfo       = user32.NewProc("GetMonitorInfoW")
	enumDisplayMonitors  = user32.NewProc("EnumDisplayMonitors")
	setThreadDPIContext  = user32.NewProc("SetThreadDpiAwarenessContext")
	setProcessDPIContext = user32.NewProc("SetProcessDpiAwarenessContext")
	getWindowDPIContext  = user32.NewProc("GetWindowDpiAwarenessContext")
	getDPIForWindow      = user32.NewProc("GetDpiForWindow")
	findWindow           = user32.NewProc("FindWindowW")
	findWindowEx         = user32.NewProc("FindWindowExW")
	enumWindows          = user32.NewProc("EnumWindows")
	getWindow            = user32.NewProc("GetWindow")
	getWindowThreadPID   = user32.NewProc("GetWindowThreadProcessId")
	sendMessageTimeout   = user32.NewProc("SendMessageTimeoutW")
	isWindowVisible      = user32.NewProc("IsWindowVisible")
	screenToClient       = user32.NewProc("ScreenToClient")
	getClientRect        = user32.NewProc("GetClientRect")
	getWindowRect        = user32.NewProc("GetWindowRect")
	getWindowStyle       = user32.NewProc("GetWindowLongW")
	setWindowStyle       = user32.NewProc("SetWindowLongW")
	setLayeredAttributes = user32.NewProc("SetLayeredWindowAttributes")
	getParent            = user32.NewProc("GetParent")
	isWindow             = user32.NewProc("IsWindow")
	setTimer             = user32.NewProc("SetTimer")
	killTimer            = user32.NewProc("KillTimer")
	registerClass        = user32.NewProc("RegisterClassW")
	unregisterClass      = user32.NewProc("UnregisterClassW")
	createWindowEx       = user32.NewProc("CreateWindowExW")
	defWindowProc        = user32.NewProc("DefWindowProcW")
	destroyWindow        = user32.NewProc("DestroyWindow")
	setWindowPos         = user32.NewProc("SetWindowPos")
	postMessage          = user32.NewProc("PostMessageW")
	getMessage           = user32.NewProc("GetMessageW")
	translateMessage     = user32.NewProc("TranslateMessage")
	dispatchMessage      = user32.NewProc("DispatchMessageW")
)

type point struct{ X, Y int32 }
type rectangle struct{ Left, Top, Right, Bottom int32 }

type monitor struct {
	Handle  uintptr
	Name    string
	Bounds  rectangle
	Primary bool
}

type monitorInfo struct {
	Size    uint32
	Monitor rectangle
	Work    rectangle
	Flags   uint32
	Device  [32]uint16
}

// EnumDisplayMonitors вызывает callback синхронно. Переиспользуем один
// Win32 trampoline, потому что хост повторяет перечисление во время работы.
var monitorScan struct {
	sync.Mutex
	items []monitor
	err   error
}

var monitorCallback = syscall.NewCallback(func(handle, _, _, _ uintptr) uintptr {
	var info monitorInfo
	info.Size = uint32(unsafe.Sizeof(info))
	if ok, _, err := getMonitorInfo.Call(handle, uintptr(unsafe.Pointer(&info))); ok == 0 {
		monitorScan.err = fmt.Errorf("прочитать параметры дисплея: %w", err)
		return 0
	}
	monitorScan.items = append(monitorScan.items, monitor{
		Handle: handle, Name: windows.UTF16ToString(info.Device[:]), Bounds: info.Monitor, Primary: info.Flags&1 != 0,
	})
	return 1
})

func useDPIContext(context uintptr) (func(), error) {
	if err := setThreadDPIContext.Find(); err != nil {
		return nil, hostNotice{errors.New(windowsText("Недоступно управление масштабом экрана. Обновите Windows и повторите запуск", "Display scaling is unavailable. Update Windows and try again", "La escala de pantalla no está disponible. Actualiza Windows y vuelve a intentarlo"))}
	}
	previous, _, err := setThreadDPIContext.Call(context)
	if previous == 0 && context == perMonitorV2 && errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		previous, _, err = setThreadDPIContext.Call(perMonitorV1)
	}
	if previous == 0 {
		return nil, fmt.Errorf("установить контекст DPI: %w", err)
	}
	return func() { setThreadDPIContext.Call(previous) }, nil
}

func listMonitors() ([]monitor, error) {
	monitorScan.Lock()
	defer monitorScan.Unlock()
	monitorScan.items, monitorScan.err = nil, nil
	ok, _, err := enumDisplayMonitors.Call(0, 0, monitorCallback, 0)
	if monitorScan.err != nil {
		return nil, monitorScan.err
	}
	if ok == 0 {
		return nil, fmt.Errorf("перечислить дисплеи: %w", err)
	}
	monitors := monitorScan.items
	if len(monitors) == 0 {
		return nil, hostNotice{errors.New(windowsText("Windows не обнаружила мониторов", "Windows detected no displays", "Windows no detectó ningún monitor"))}
	}
	slices.SortFunc(monitors, func(a, b monitor) int { return strings.Compare(a.Name, b.Name) })
	return monitors, nil
}

var errDesktopNotReady = errors.New("Explorer ещё не подготовил рабочий стол")

var workerScan struct {
	sync.Mutex
	explorerPID uint32
	worker      uintptr
}

type desktopPlacement struct {
	parent uintptr
	icons  uintptr
	worker uintptr
}

func windowPID(window uintptr) uint32 {
	var pid uint32
	getWindowThreadPID.Call(window, uintptr(unsafe.Pointer(&pid)))
	return pid
}

var workerCallback = syscall.NewCallback(func(window, _ uintptr) uintptr {
	icons, _, _ := findWindowEx.Call(window, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("SHELLDLL_DefView"))), 0)
	if icons == 0 {
		return 1
	}
	if workerScan.explorerPID == 0 || workerScan.explorerPID != windowPID(window) {
		return 1
	}
	class := windows.StringToUTF16Ptr("WorkerW")
	// Не перескакиваем через первое окно WorkerW, принадлежащее Explorer.
	// Занятый слой может означать, что обоями уже управляет другое приложение.
	for after := window; ; {
		layer, _, _ := findWindowEx.Call(0, after, uintptr(unsafe.Pointer(class)), 0)
		if layer == 0 {
			return 1
		}
		if windowPID(layer) != workerScan.explorerPID {
			after = layer
			continue
		}
		child, _, _ := getWindow.Call(layer, 5) // GW_CHILD
		visible, _, _ := isWindowVisible.Call(layer)
		if child == 0 && visible != 0 {
			workerScan.worker = layer
			return 0
		}
		return 1
	}
})

func desktopLayer() (desktopPlacement, error) {
	progman, _, _ := findWindow.Call(uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Progman"))), 0)
	pid := windowPID(progman)
	if pid == 0 {
		return desktopPlacement{}, fmt.Errorf("%w: окно Progman отсутствует", errDesktopNotReady)
	}
	style, _, _ := getWindowStyle.Call(progman, windowExStyle)
	const noRedirectionBitmap = 0x00200000 // WS_EX_NOREDIRECTIONBITMAP
	layered := style&noRedirectionBitmap != 0
	findClassicLayer := func() desktopPlacement {
		workerScan.Lock()
		defer workerScan.Unlock()
		workerScan.explorerPID, workerScan.worker = pid, 0
		enumWindows.Call(workerCallback, 0)
		return desktopPlacement{parent: workerScan.worker}
	}
	if !layered {
		if placement := findClassicLayer(); placement.parent != 0 {
			return placement, nil
		}
	}
	// Explorer может использовать этот запрос для включения прозрачности окна значков.
	var messageResult uintptr
	ok, _, err := sendMessageTimeout.Call(progman, 0x052C, 0xD, 1, 0x2, 1000, uintptr(unsafe.Pointer(&messageResult)))
	if ok == 0 {
		return desktopPlacement{}, fmt.Errorf("%w: нет ответа на запрос слоя обоев: %v", errDesktopNotReady, err)
	}
	if layered {
		icons, _, _ := findWindowEx.Call(progman, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("SHELLDLL_DefView"))), 0)
		if icons != 0 {
			worker, _, _ := findWindowEx.Call(progman, icons, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("WorkerW"))), 0)
			placement := desktopPlacement{parent: progman, icons: icons, worker: worker}
			if placement.layeredWindowsInOrder() {
				return placement, nil
			}
		}
		return desktopPlacement{}, fmt.Errorf("%w: Progman не предоставил окно значков и слой обоев в ожидаемом порядке", errDesktopNotReady)
	}
	if placement := findClassicLayer(); placement.parent != 0 {
		return placement, nil
	}
	return desktopPlacement{}, fmt.Errorf("%w: пустой видимый WorkerW за значками не найден", errDesktopNotReady)
}

func (placement desktopPlacement) layeredWindowsInOrder() bool {
	pid := windowPID(placement.parent)
	if pid == 0 || placement.worker == 0 ||
		windowPID(placement.icons) != pid || windowPID(placement.worker) != pid {
		return false
	}
	iconsParent, _, _ := getParent.Call(placement.icons)
	workerParent, _, _ := getParent.Call(placement.worker)
	if iconsParent != placement.parent || workerParent != placement.parent ||
		desktopWindowClass(placement.icons) != "SHELLDLL_DefView" || desktopWindowClass(placement.worker) != "WorkerW" {
		return false
	}
	// FindWindowEx с указанием окна значков ищет только среди окон ниже него.
	worker, _, _ := findWindowEx.Call(placement.parent, placement.icons, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("WorkerW"))), 0)
	return worker == placement.worker
}

func clientBounds(parent uintptr, screen rectangle) (rectangle, error) {
	topLeft := point{screen.Left, screen.Top}
	bottomRight := point{screen.Right, screen.Bottom}
	for _, corner := range []*point{&topLeft, &bottomRight} {
		ok, _, err := screenToClient.Call(parent, uintptr(unsafe.Pointer(corner)))
		if ok == 0 {
			return rectangle{}, fmt.Errorf("перевести координаты дисплея в WorkerW: %w", err)
		}
	}
	var client rectangle
	if ok, _, err := getClientRect.Call(parent, uintptr(unsafe.Pointer(&client))); ok == 0 {
		return rectangle{}, fmt.Errorf("прочитать границы WorkerW: %w", err)
	}
	result := rectangle{topLeft.X, topLeft.Y, bottomRight.X, bottomRight.Y}
	if result.Left < client.Left || result.Top < client.Top || result.Right > client.Right ||
		result.Bottom > client.Bottom || result.Right <= result.Left || result.Bottom <= result.Top {
		return rectangle{}, fmt.Errorf("слой WorkerW %+v не покрывает выбранный дисплей %+v", client, result)
	}
	return result, nil
}

type windowClass struct {
	Style                              uint32
	WndProc                            uintptr
	ClassExtra, WindowExtra            int32
	Instance, Icon, Cursor, Background uintptr
	Menu, Name                         *uint16
}

type hostWindow struct {
	handle    uintptr
	parent    uintptr
	placement desktopPlacement
	className *uint16
	instance  windows.Handle
	destroyed bool
	shown     bool
	closing   bool
	timerID   uintptr
	onTick    func()
	onClose   func()
	onInput   func(uintptr)
	onAV      func()
	onDestroy func()
}

var hostWindows sync.Map

var hostWindowProc = syscall.NewCallback(func(hwnd, message, wParam, lParam uintptr) uintptr {
	if value, ok := hostWindows.Load(hwnd); ok {
		window := value.(*hostWindow)
		switch message {
		case wmPollRequested:
			if !window.closing && window.onTick != nil {
				window.onTick()
			}
			return 0
		case wmClose:
			if window.onClose != nil {
				window.onClose()
			} else {
				window.closing = true
			}
			return 0
		case wmRawInput:
			if window.onInput != nil {
				window.onInput(lParam)
			}
		case wmDesktopAV:
			if window.onAV != nil {
				window.onAV()
			}
			return 0
		case wmDestroy:
			window.finish()
			return 0
		}
	}
	result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
	return result
})

func createHostWindow(placement desktopPlacement, bounds rectangle, windowed bool) (*hostWindow, error) {
	parent := placement.parent
	var instance windows.Handle
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance); err != nil {
		return nil, fmt.Errorf("дескриптор приложения: %w", err)
	}
	name := windows.StringToUTF16Ptr("Day on Display Desktop Prototype")
	window := &hostWindow{parent: parent, placement: placement, className: name, instance: instance}
	class := windowClass{WndProc: hostWindowProc, Instance: uintptr(instance), Name: name}
	if ok, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); ok == 0 {
		return nil, fmt.Errorf("регистрация окна прототипа: %w", err)
	}
	const (
		wsPopup        = 0x80000000
		wsChild        = 0x40000000
		wsDisabled     = 0x08000000
		wsClipChildren = 0x02000000
		wsExNoActivate = 0x08000000
		wsCaption      = 0x00C00000
		wsSysMenu      = 0x00080000
	)
	style := uintptr(wsPopup | wsClipChildren)
	extended := uintptr(wsExNoActivate | windowExTool)
	if windowed {
		style = wsCaption | wsSysMenu | wsClipChildren
		extended = 0
	}
	if parent != 0 {
		// Explorer сохраняет обычный ввод, виджеты получают копию через Raw Input.
		style = wsChild | wsDisabled | wsClipChildren
	}
	if placement.icons != 0 {
		extended |= windowExLayered
	}
	handle, _, err := createWindowEx.Call(extended,
		uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(name)), style,
		uintptr(bounds.Left), uintptr(bounds.Top), uintptr(bounds.Right-bounds.Left), uintptr(bounds.Bottom-bounds.Top),
		parent, 0, uintptr(instance), 0)
	if handle == 0 {
		unregisterClass.Call(uintptr(unsafe.Pointer(name)), uintptr(instance))
		return nil, fmt.Errorf("создать окно прототипа: %w", err)
	}
	window.handle = handle
	hostWindows.Store(handle, window)
	if placement.icons != 0 {
		if ok, _, err := setLayeredAttributes.Call(handle, 0, 255, 2); ok == 0 { // LWA_ALPHA
			window.close()
			return nil, fmt.Errorf("настроить непрозрачность слоя обоев: %w", err)
		}
	}
	return window, nil
}

func (window *hostWindow) startPoll(fn func()) error {
	// Explorer может забрать HWND без нашего WM_DESTROY. Таймер UI-потока
	// остаётся доступен после потери окна и позволяет пересоздать поверхность.
	id, _, err := setTimer.Call(0, 0, 500, 0)
	if id == 0 {
		return fmt.Errorf("таймер хоста сцены: %w", err)
	}
	window.timerID = id
	window.onTick = fn
	return nil
}

func (window *hostWindow) move(bounds rectangle) error {
	const flags = 0x0004 | 0x0010 // NOZORDER | NOACTIVATE
	if ok, _, err := setWindowPos.Call(window.handle, 0, uintptr(bounds.Left), uintptr(bounds.Top),
		uintptr(bounds.Right-bounds.Left), uintptr(bounds.Bottom-bounds.Top), flags); ok == 0 {
		return fmt.Errorf("изменить границы сцены: %w", err)
	}
	return nil
}

func postWindowClose(window uintptr) { postMessage.Call(window, wmClose, 0, 0) }

func validWindow(window uintptr) bool {
	ok, _, _ := isWindow.Call(window)
	return ok != 0
}

func (window *hostWindow) show() error {
	flags := uintptr(0x0001 | 0x0002 | 0x0010 | 0x0040) // NOSIZE | NOMOVE | NOACTIVATE | SHOWWINDOW
	after := window.placement.icons
	if after == 0 {
		flags |= 0x0004 // NOZORDER
	} else if !window.placement.layeredWindowsInOrder() {
		return fmt.Errorf("%w: изменились окна Explorer перед показом обоев", errSurfaceLost)
	}
	if ok, _, err := setWindowPos.Call(window.handle, after, 0, 0, 0, 0, flags); ok == 0 {
		return fmt.Errorf("показать окно прототипа: %w", err)
	}
	parent, _, _ := getParent.Call(window.handle)
	visible, _, _ := isWindowVisible.Call(window.handle)
	if parent != window.parent || visible == 0 {
		return fmt.Errorf("окно прототипа не стало видимым в выбранном слое: родитель 0x%X, ожидается 0x%X", parent, window.parent)
	}
	window.shown = true
	if !window.desktopPlacementIntact() {
		return fmt.Errorf("%w: Explorer изменил порядок слоёв при показе обоев", errSurfaceLost)
	}
	var screen rectangle
	if ok, _, err := getWindowRect.Call(window.handle, uintptr(unsafe.Pointer(&screen))); ok == 0 {
		return fmt.Errorf("проверить экранные границы окна прототипа: %w", err)
	}
	log.Printf("Win32: видимое окно 0x%X, родитель 0x%X, экран %+v", window.handle, parent, screen)
	return nil
}

func (window *hostWindow) desktopPlacementIntact() bool {
	if window.placement.icons == 0 {
		if window.parent == 0 {
			return true
		}
		parent, _, _ := getParent.Call(window.handle)
		return parent == window.parent && validWindow(parent)
	}
	if !window.placement.layeredWindowsInOrder() {
		return false
	}
	parent, _, _ := getParent.Call(window.handle)
	above, _, _ := getWindow.Call(window.handle, 3) // GW_HWNDPREV
	return parent == window.parent && (!window.shown || above == window.placement.icons)
}

func (window *hostWindow) close() {
	if window.timerID != 0 {
		killTimer.Call(0, window.timerID)
	}
	if !window.destroyed {
		destroyWindow.Call(window.handle)
		window.finish()
	}
	unregisterClass.Call(uintptr(unsafe.Pointer(window.className)), uintptr(window.instance))
}

func (window *hostWindow) finish() {
	if window.destroyed {
		return
	}
	window.destroyed = true
	hostWindows.Delete(window.handle)
	window.releaseScene()
}

func (window *hostWindow) releaseScene() {
	cleanup := window.onDestroy
	window.onInput, window.onTick, window.onAV, window.onDestroy = nil, nil, nil, nil
	if cleanup != nil {
		cleanup()
	}
}

type windowMessage struct {
	Window  uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Point   point
	Private uint32
}

func (window *hostWindow) messageLoop() error {
	var message windowMessage
	for !window.destroyed && !window.closing {
		result, _, err := getMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		switch int32(result) {
		case -1:
			return fmt.Errorf("цикл сообщений Win32: %w", err)
		case 0:
			return nil
		}
		if message.Window == 0 && window.onTick != nil &&
			message.Message == wmTimer && message.WParam == window.timerID {
			window.onTick()
			continue
		}
		dispatchDesktopMessage(&message)
	}
	return nil
}
