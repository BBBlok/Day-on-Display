package main

import (
	"fmt"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	rawMouseLeftDown = 1
	rawMouseLeftUp   = 2
)

var (
	registerRawInput        = user32.NewProc("RegisterRawInputDevices")
	getRawInputData         = user32.NewProc("GetRawInputData")
	desktopCursorPhysical   = user32.NewProc("GetPhysicalCursorPos")
	desktopPhysicalToScreen = user32.NewProc("PhysicalToLogicalPointForPerMonitorDPI")
	desktopWindowFromPoint  = user32.NewProc("WindowFromPhysicalPoint")
	desktopClassName        = user32.NewProc("GetClassNameW")
	desktopAccessibleObject = windows.NewLazySystemDLL("oleacc.dll").NewProc("AccessibleObjectFromWindow")
	desktopClearVariant     = windows.NewLazySystemDLL("oleaut32.dll").NewProc("VariantClear")
	desktopIIDAccessible    = windows.GUID{Data1: 0x618736e0, Data2: 0x3c3d, Data3: 0x11cf, Data4: [8]byte{0x81, 0x0c, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
)

type desktopRawInputHeader struct {
	Kind, Size uint32
	Device     uintptr
	Param      uintptr
}

type desktopRawMouse struct {
	Header      desktopRawInputHeader
	Flags       uint16
	_           uint16
	ButtonFlags uint16
	_           uint16
	RawButtons  uint32
	DeltaX      int32
	DeltaY      int32
	Extra       uint32
}

type desktopRawDevice struct {
	UsagePage, Usage uint16
	Flags            uint32
	Target           uintptr
}

func setDesktopRawDevice(flags uint32, target uintptr) error {
	device := desktopRawDevice{UsagePage: 1, Usage: 2, Flags: flags, Target: target}
	if ok, _, err := registerRawInput.Call(uintptr(unsafe.Pointer(&device)), 1, unsafe.Sizeof(device)); ok == 0 {
		return fmt.Errorf("регистрация Raw Input мыши: %w", err)
	}
	return nil
}

type desktopHitTest struct {
	host     *hostWindow
	explorer uint32
}

func (i *desktopHitTest) desktopAt(screen point) (uintptr, bool) {
	// Важен реальный HWND под курсором. На другом мониторе в это время
	// может оставаться активным обычное окно.
	var hit uintptr
	if unsafe.Sizeof(uintptr(0)) == 8 {
		packed := uint64(uint32(screen.X)) | uint64(uint32(screen.Y))<<32
		hit, _, _ = desktopWindowFromPoint.Call(uintptr(packed))
	} else {
		hit, _, _ = desktopWindowFromPoint.Call(uintptr(screen.X), uintptr(screen.Y))
	}
	if hit == 0 {
		return 0, false
	}
	var view uintptr
	switch desktopWindowClass(hit) {
	case "SysListView32":
		view, _, _ = getParent.Call(hit)
	case "SHELLDLL_DefView":
		view = hit
	case "Progman", "WorkerW":
		if !i.explorerDesktopWindow(hit) {
			return 0, false
		}
		view, _, _ = findWindowEx.Call(hit, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("SHELLDLL_DefView"))), 0)
		if hit == i.host.placement.worker {
			if !i.host.placement.layeredWindowsInOrder() {
				return 0, false
			}
			view = i.host.placement.icons
		}
		if view == 0 {
			return 0, true
		}
	default:
		return 0, false
	}
	if desktopWindowClass(view) != "SHELLDLL_DefView" {
		return 0, false
	}
	root, _, _ := getParent.Call(view)
	if !i.explorerDesktopWindow(root) {
		return 0, false
	}
	list, _, _ := findWindowEx.Call(view, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("SysListView32"))), 0)
	return list, true
}

func (i *desktopHitTest) explorerDesktopWindow(window uintptr) bool {
	if window == 0 {
		return false
	}
	var pid uint32
	getWindowThreadPID.Call(window, uintptr(unsafe.Pointer(&pid)))
	if pid != i.explorer {
		return false
	}
	switch desktopWindowClass(window) {
	case "Progman":
		return true
	case "WorkerW":
		view, _, _ := findWindowEx.Call(window, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("SHELLDLL_DefView"))), 0)
		return window == i.host.parent || window == i.host.placement.worker || view != 0
	default:
		return false
	}
}

func desktopWindowClass(window uintptr) string {
	var name [64]uint16
	length, _, _ := desktopClassName.Call(window, uintptr(unsafe.Pointer(&name[0])), uintptr(len(name)))
	return windows.UTF16ToString(name[:length])
}

func desktopBlankAt(list uintptr, screen point) bool {
	// Вызываем только после проверки окна рабочего стола в desktopAt.
	// Скрытый список Explorer может по-прежнему возвращать ID значков через MSAA.
	if visible, _, _ := isWindowVisible.Call(list); visible == 0 {
		return true
	}
	// MSAA отличает значок от пустой области одного SysListView32.
	// CHILDID_SELF (0) с VT_I4 означает фон, остальные результаты не копируем.
	var accessible *[25]uintptr
	result, _, _ := desktopAccessibleObject.Call(list, uintptr(uint32(0xfffffffc)), uintptr(unsafe.Pointer(&desktopIIDAccessible)), uintptr(unsafe.Pointer(&accessible)))
	if int32(result) < 0 || accessible == nil {
		return false
	}
	vtable := *(**[25]uintptr)(unsafe.Pointer(accessible))
	defer syscall.SyscallN(vtable[2], uintptr(unsafe.Pointer(accessible)))
	var variant struct {
		Type uint16
		_    [3]uint16
		Data [2]uintptr
	}
	// IAccessible::accHitTest следует за IUnknown, IDispatch и accNavigate.
	hr, _, _ := syscall.SyscallN(vtable[24], uintptr(unsafe.Pointer(accessible)), uintptr(screen.X), uintptr(screen.Y), uintptr(unsafe.Pointer(&variant)))
	defer desktopClearVariant.Call(uintptr(unsafe.Pointer(&variant)))
	return int32(hr) == 0 && variant.Type == 3 && uint32(variant.Data[0]) == 0
}
