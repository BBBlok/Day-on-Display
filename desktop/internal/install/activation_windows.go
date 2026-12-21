package install

import (
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	TrayClass    = "Day on Display Native Tray"
	TrayTitle    = "Day on Display — трей"
	ControlClass = "Day on Display Tray Controls"
	ShowPanel    = 0x8056
)

var ui = windows.NewLazySystemDLL("user32.dll")

func Activate(show bool, host string) bool {
	for _, class := range []string{TrayClass, ControlClass} {
		var title *uint16
		if class == TrayClass {
			title = windows.StringToUTF16Ptr(TrayTitle)
		}
		className := windows.StringToUTF16Ptr(class)
		// В сеансе могут одновременно работать разные копии. Ищем окно
		// нужного процесса, даже если первым в списке идёт чужое.
		find := ui.NewProc("FindWindowExW")
		var hwnd uintptr
		for {
			hwnd, _, _ = find.Call(0, hwnd, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(title)))
			runtime.KeepAlive(className)
			runtime.KeepAlive(title)
			if hwnd == 0 {
				break
			}
			var pid uint32
			ui.NewProc("GetWindowThreadProcessId").Call(hwnd, uintptr(unsafe.Pointer(&pid)))
			if pid == 0 || host != "" && !matches(pid, host) {
				continue
			}
			if !show {
				return true
			}
			ui.NewProc("AllowSetForegroundWindow").Call(uintptr(pid))
			ok, _, _ := ui.NewProc("PostMessageW").Call(hwnd, ShowPanel, 0, 0)
			if ok != 0 {
				return true
			}
		}
	}
	return false
}

func matches(pid uint32, path string) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var b [32768]uint16
	n := uint32(len(b))
	return windows.QueryFullProcessImageName(h, 0, &b[0], &n) == nil && strings.EqualFold(windows.UTF16ToString(b[:n]), path)
}
