package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unsafe"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

var enumDisplayDevices = user32.NewProc("EnumDisplayDevicesW")
var getMonitorDPI = windows.NewLazySystemDLL("shcore.dll").NewProc("GetDpiForMonitor")

const baseWindowsDPI = 96

func (target displayTarget) dpi() uint32 {
	if runtime.GOARCH != "amd64" {
		return 0
	}
	var x, y uint32
	if status, _, _ := getMonitorDPI.Call(target.Handle, 0, uintptr(unsafe.Pointer(&x)), uintptr(unsafe.Pointer(&y))); int32(status) != 0 {
		return 0
	}
	return x
}

type displayDevice struct {
	Size  uint32
	Name  [32]uint16
	Label [128]uint16
	Flags uint32
	Path  [128]uint16
	Key   [128]uint16
}

type displayTarget struct {
	monitor
	Model string
	Paths []string
}

func desktopDisplayTargets() ([]displayTarget, error) {
	monitors, err := listMonitors()
	if err != nil {
		return nil, err
	}
	var targets []displayTarget
	for _, screen := range monitors {
		target := displayTarget{monitor: screen}
		name := windows.StringToUTF16Ptr(screen.Name)
		for index := uintptr(0); ; index++ {
			var device displayDevice
			device.Size = uint32(unsafe.Sizeof(device))
			// EDD_GET_DEVICE_INTERFACE_NAME возвращает системный путь устройства.
			ok, _, _ := enumDisplayDevices.Call(uintptr(unsafe.Pointer(name)), index, uintptr(unsafe.Pointer(&device)), 1)
			if ok == 0 {
				break
			}
			if device.Flags&1 == 0 { // DISPLAY_DEVICE_ACTIVE
				continue
			}
			if target.Model == "" {
				target.Model = strings.TrimSpace(windows.UTF16ToString(device.Label[:]))
			}
			if path := strings.ToUpper(windows.UTF16ToString(device.Path[:])); path != "" {
				target.Paths = append(target.Paths, path)
			}
		}
		slices.Sort(target.Paths)
		target.Paths = slices.Compact(target.Paths)
		// Дублируемые панели с общей областью рабочего стола образуют одну цель.
		if duplicate := slices.IndexFunc(targets, func(item displayTarget) bool { return item.Bounds == screen.Bounds }); duplicate >= 0 {
			previous := targets[duplicate]
			if !target.Primary {
				target, previous = previous, target
			}
			target.Paths = append(target.Paths, previous.Paths...)
			slices.Sort(target.Paths)
			target.Paths = slices.Compact(target.Paths)
			targets[duplicate] = target
		} else {
			targets = append(targets, target)
		}
	}
	return targets, nil
}

type displayPreference struct {
	Path string `json:"devicePath"`
}

type desktopDisplays struct {
	file        string
	preference  displayPreference
	sessionName string
}

func loadDesktopDisplays(root string) *desktopDisplays {
	displays := &desktopDisplays{file: filepath.Join(root, "monitor-preference.json")}
	path, err := install.ReadMonitor(displays.file)
	if err != nil {
		log.Printf("Не удалось прочитать выбор монитора: %v", err)
	}
	displays.preference.Path = strings.ToUpper(strings.TrimSpace(path))
	return displays
}

func (displays *desktopDisplays) target(targets []displayTarget) (int, bool) {
	if displays.preference.Path != "" {
		index := slices.IndexFunc(targets, func(target displayTarget) bool {
			return slices.Contains(target.Paths, displays.preference.Path)
		})
		if index >= 0 {
			return index, false
		}
	} else if displays.sessionName != "" {
		index := slices.IndexFunc(targets, func(target displayTarget) bool {
			return strings.EqualFold(target.Name, displays.sessionName)
		})
		if index >= 0 {
			return index, false
		}
	}
	return max(0, slices.IndexFunc(targets, func(target displayTarget) bool { return target.Primary })),
		displays.preference.Path != "" || displays.sessionName != ""
}

func (displays *desktopDisplays) selectTarget(target displayTarget) (string, error) {
	displays.useTarget(target)
	if len(target.Paths) == 0 {
		// Этот экран остаётся выбранным в текущем сеансе. Старый выбор убираем.
		return windowsText("Выбор действует до выхода: у экрана нет ID.", "Selection lasts until exit. This display has no ID.", "La selección dura hasta salir. Esta pantalla no tiene ID."), displays.save()
	}
	return "", displays.save()
}

func (displays *desktopDisplays) override(targets []displayTarget, name string) error {
	for _, target := range targets {
		if strings.EqualFold(target.Name, name) {
			displays.useTarget(target)
			return nil
		}
	}
	return fmt.Errorf("дисплей %q не найден, проверьте --list-monitors", name)
}

func (displays *desktopDisplays) useTarget(target displayTarget) {
	displays.sessionName = target.Name
	if len(target.Paths) == 0 {
		displays.preference = displayPreference{}
	} else if !slices.Contains(target.Paths, displays.preference.Path) {
		displays.preference.Path = target.Paths[0]
	}
}

func (displays *desktopDisplays) save() error {
	if _, err := install.ReadMonitor(displays.file); err != nil {
		return err
	}
	body, err := json.Marshal(displays.preference)
	if err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(displays.file), "monitor-preference-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	_, writeErr := temp.Write(body)
	if err := errors.Join(writeErr, temp.Close()); err != nil {
		return err
	}
	if err := os.Rename(temp.Name(), displays.file); err != nil {
		return fmt.Errorf("сохранить монитор: %w", err)
	}
	return nil
}

func (target displayTarget) label() string {
	screen := strings.TrimPrefix(target.Name, `\\.\DISPLAY`)
	position := ""
	switch {
	case target.Primary:
		position = windowsText(" · основной", " · primary", " · principal")
	case target.Bounds.Right <= 0:
		position = windowsText(" · слева", " · left", " · izquierda")
	case target.Bounds.Bottom <= 0:
		position = windowsText(" · сверху", " · above", " · arriba")
	case target.Bounds.Top > 0 && target.Bounds.Left <= 0 && target.Bounds.Right > 0:
		position = windowsText(" · снизу", " · below", " · abajo")
	case target.Bounds.Left > 0:
		position = windowsText(" · справа", " · right", " · derecha")
	}
	name := windowsText("Монитор ", "Monitor ", "Monitor ") + screen
	if target.Model != "" && !strings.HasPrefix(strings.ToLower(target.Model), "generic ") {
		name = target.Model + " (" + screen + ")"
	}
	return fmt.Sprintf("%s%s · %d×%d", name, position, target.Bounds.Right-target.Bounds.Left, target.Bounds.Bottom-target.Bounds.Top)
}
