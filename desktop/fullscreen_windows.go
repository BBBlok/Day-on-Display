package main

import (
	"os"
	"sync"
	"syscall"
	"unsafe"
)

const (
	dwmExtendedFrameBounds = 9
	dwmCloaked             = 14
	windowExTransparent    = 0x00000020
	windowExLayered        = 0x00080000
)

var (
	dwmGetAttribute = dwmAPI.NewProc("DwmGetWindowAttribute")
)

type fullscreenDetector struct {
	window uintptr
}

func (detector *fullscreenDetector) on(target, worker uintptr) bool {
	// Границы DWM даны в физических пикселях. WorkerW может иметь свой
	// DPI-контекст, поэтому читаем границы монитора в Per-Monitor V2.
	restore, err := useDPIContext(perMonitorV2)
	if err != nil {
		return false
	}
	var info monitorInfo
	info.Size = uint32(unsafe.Sizeof(info))
	ok, _, _ := getMonitorInfo.Call(target, uintptr(unsafe.Pointer(&info)))
	restore()
	if ok == 0 {
		return false
	}

	var workerPID uint32
	getWindowThreadPID.Call(worker, uintptr(unsafe.Pointer(&workerPID)))
	ownPID := uint32(os.Getpid())
	detector.window = coveringWindow(detector.window, func(window uintptr) bool {
		return windowCoversMonitor(window, info.Monitor, workerPID, ownPID)
	}, findCoveringWindow)
	return detector.window != 0
}

func coveringWindow(previous uintptr, matches func(uintptr) bool, find func(func(uintptr) bool) uintptr) uintptr {
	if previous != 0 && matches(previous) {
		return previous
	}
	return find(matches)
}

func windowCoversMonitor(window uintptr, screen rectangle, workerPID, ownPID uint32) bool {
	visible, _, _ := isWindowVisible.Call(window)
	if visible == 0 {
		return false
	}
	minimized, _, _ := isIconic.Call(window)
	if minimized != 0 {
		return false
	}
	var pid uint32
	getWindowThreadPID.Call(window, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 || pid == workerPID || pid == ownPID {
		return false
	}

	var frame rectangle
	result, _, _ := dwmGetAttribute.Call(window, dwmExtendedFrameBounds, uintptr(unsafe.Pointer(&frame)), unsafe.Sizeof(frame))
	if int32(result) < 0 || !frameCoversMonitor(frame, screen) {
		return false
	}
	style, _, _ := getWindowStyle.Call(window, windowExStyle)
	if style&(windowExTransparent|windowExLayered) != 0 {
		return false
	}
	var cloaked uint32
	result, _, _ = dwmGetAttribute.Call(window, dwmCloaked, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked))
	return int32(result) >= 0 && cloaked == 0
}

func frameCoversMonitor(frame, screen rectangle) bool {
	return frame.Left <= screen.Left && frame.Top <= screen.Top &&
		frame.Right >= screen.Right && frame.Bottom >= screen.Bottom
}

// EnumWindows синхронен. Один Win32 callback обслуживает все проверки и
// завершает перечисление, как только найдено окно на нужном мониторе.
var fullscreenScan struct {
	sync.Mutex
	matches func(uintptr) bool
	window  uintptr
}

var fullscreenCallback = syscall.NewCallback(func(window, _ uintptr) uintptr {
	if fullscreenScan.matches(window) {
		fullscreenScan.window = window
		return 0
	}
	return 1
})

func findCoveringWindow(matches func(uintptr) bool) uintptr {
	fullscreenScan.Lock()
	defer fullscreenScan.Unlock()
	fullscreenScan.matches, fullscreenScan.window = matches, 0
	enumWindows.Call(fullscreenCallback, 0)
	fullscreenScan.matches = nil
	return fullscreenScan.window
}
