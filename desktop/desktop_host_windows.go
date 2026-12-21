package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows"
)

func requireDesktopWindows(major uint32) error {
	if major < 10 {
		return errors.New("для Day on Display нужна Windows 10 или новее")
	}
	return nil
}

func claimDesktopInstance(name string) (windows.Handle, bool, error) {
	handle, err := windows.CreateMutex(nil, false, windows.StringToUTF16Ptr(name))
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		windows.CloseHandle(handle)
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("защита от повторного запуска: %w", err)
	}
	return handle, true, nil
}
