// Короткоживущая точка входа установленного приложения.
package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unsafe"

	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

func main() {
	exe, err := os.Executable()
	if err == nil {
		args := os.Args[1:]
		switch {
		case len(args) == 1 && args[0] == "--probe-entry-v2":
			fmt.Print("DayOnDisplay/2")
		case len(args) >= 3 && args[0] == "--owned-maintenance":
			err = channel.Maintenance(args[1], args[2], args[3:])
		case strings.EqualFold(filepath.Base(exe), install.Uninstall):
			err = channel.Uninstall(filepath.Dir(exe), args)
		default:
			err = install.LaunchWith(filepath.Dir(exe), args, channel.SystemUpdater())
		}
	}
	if err == nil {
		return
	}
	if errors.Is(err, channel.ErrNotesHandled) {
		os.Exit(1)
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		os.Exit(exit.ExitCode())
	}
	fmt.Fprintln(os.Stderr, err)
	if (len(os.Args) == 1 || install.Background(os.Args[1:]) && errors.Is(err, install.ErrSavedProfile)) && !strings.EqualFold(filepath.Base(exe), install.Uninstall) {
		windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(channel.LaunchMessage(err)))), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Day on Display"))), 0x10)
	}
	os.Exit(1)
}
