package main

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var startupLog = log.New(io.Discard, "", log.LstdFlags|log.Lmicroseconds)

func openStartupLog(path string, boot time.Time) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	// Блокируем байт за содержимым файла, чтобы журнал можно было читать во время работы.
	handle := windows.Handle(file.Fd())
	lock := windows.Overlapped{OffsetHigh: 1}
	err = windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &lock)
	if err == nil {
		var info os.FileInfo
		info, err = file.Stat()
		if err == nil && info.ModTime().Before(boot) {
			err = file.Truncate(0)
		}
	}
	if err == nil {
		_, err = file.Seek(0, io.SeekEnd)
	}
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

func traceShellReady() func() bool {
	last := -1
	return func() bool {
		state := 0
		if windows.GetShellWindow() != 0 {
			state = 1
			taskbar, _, _ := findWindow.Call(uintptr(unsafe.Pointer(shellTaskbarClass)), 0)
			if taskbar != 0 {
				state = 2
			}
		}
		// 0 — нет окна оболочки, панель не проверялась. 1 — нет панели. 2 — доступны оба.
		if state != last {
			sceneTrace{}.mark("shell.state", state)
			last = state
		}
		return state == 2
	}
}

var shellTaskbarClass = windows.StringToUTF16Ptr("Shell_TrayWnd")

func waitForLogonShell(ctx context.Context, interval time.Duration, ready func() bool) error {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if ready() {
			return nil
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
	return ctx.Err()
}
