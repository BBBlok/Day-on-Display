package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unsafe"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

var enumDisplayDevices = user32.NewProc("EnumDisplayDevicesW")
var displayConfigSizes = user32.NewProc("GetDisplayConfigBufferSizes")
var queryDisplayConfig = user32.NewProc("QueryDisplayConfig")
var displayConfigInfo = user32.NewProc("DisplayConfigGetDeviceInfo")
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

// Размеры и порядок полей DISPLAYCONFIG_PATH_INFO и DISPLAYCONFIG_TARGET_DEVICE_NAME
// из wingdi.h одинаковы на x86, x64 и ARM64. Режимы читать не требуется.
type displayConfigPath struct {
	Source  [5]uint32
	Adapter windows.LUID
	ID      uint32
	Rest    [10]uint32
}

type displayConfigName struct {
	Type, Size uint32
	Adapter    windows.LUID
	ID         uint32
	Details    [4]uint32
	Model      [64]uint16
	Path       [128]uint16
}

// Сопоставляем имена по пути интерфейса, а не по порядку экранов.
// Если во время запроса кабель отключён, выбор по EnumDisplayDevices остаётся доступен.
func displayModels() map[string]string {
	const active = 2 // QDC_ONLY_ACTIVE_PATHS
	var n, m uint32
	if rc, _, _ := displayConfigSizes.Call(active, uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&m))); rc != 0 || n == 0 || m == 0 {
		return nil
	}
	paths := make([]displayConfigPath, n)
	modes := make([][8]uint64, m) // DISPLAYCONFIG_MODE_INFO
	if rc, _, _ := queryDisplayConfig.Call(active, uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&paths[0])), uintptr(unsafe.Pointer(&m)), uintptr(unsafe.Pointer(&modes[0])), 0); rc != 0 {
		return nil
	}
	models := make(map[string]string)
	for _, p := range paths[:n] {
		info := displayConfigName{Type: 2, Adapter: p.Adapter, ID: p.ID} // DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME
		info.Size = uint32(unsafe.Sizeof(info))
		if rc, _, _ := displayConfigInfo.Call(uintptr(unsafe.Pointer(&info))); rc == 0 {
			path := strings.ToUpper(windows.UTF16ToString(info.Path[:]))
			if path != "" {
				models[path] = windows.UTF16ToString(info.Model[:])
			}
		}
	}
	return models
}

var displayModelID = regexp.MustCompile(`^[A-Z]{3}[A-F0-9]{4}$`)

func displayModel(model, label, path string) string {
	for _, name := range []string{model, label} {
		name = strings.TrimSpace(name)
		lower := strings.ToLower(name)
		if name != "" && !strings.ContainsAny(name, "\\#\r\n") && !strings.Contains(lower, "generic") &&
			!strings.Contains(lower, "универсальн") && !strings.Contains(lower, "стандартн") && !strings.Contains(lower, "genéric") && !strings.Contains(lower, "pnp") {
			return name
		}
	}
	if tail, ok := strings.CutPrefix(path, `\\?\DISPLAY#`); ok {
		if id, _, found := strings.Cut(tail, "#"); found && displayModelID.MatchString(id) {
			return id
		}
	}
	return ""
}

func desktopDisplayTargets() ([]displayTarget, error) {
	monitors, err := listMonitors()
	if err != nil {
		return nil, err
	}
	models := displayModels()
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
			path := strings.ToUpper(windows.UTF16ToString(device.Path[:]))
			if target.Model == "" {
				target.Model = displayModel(models[path], windows.UTF16ToString(device.Label[:]), path)
			}
			if path != "" {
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
	if target.Model != "" {
		name = target.Model + " (" + screen + ")"
	}
	return fmt.Sprintf("%s%s · %d×%d", name, position, target.Bounds.Right-target.Bounds.Left, target.Bounds.Bottom-target.Bounds.Top)
}
