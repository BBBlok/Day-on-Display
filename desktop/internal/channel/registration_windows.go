package channel

import (
	"context"

	"errors"
	"fmt"

	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/productversion"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const uninstallKey = `Software\Microsoft\Windows\CurrentVersion\Uninstall\DayOnDisplay-429DC13D-2A62-4ABF-A87C-094313F53C68_is1`

func registration(a, b install.Record, update bool) error {
	return (updater{}).registration(a, b, update)
}

func (u updater) registration(a, b install.Record, update bool) error {
	access := uint32(registry.QUERY_VALUE | registry.WOW64_32KEY)
	if update {
		access |= registry.SET_VALUE
	}
	k, e := registry.OpenKey(registry.CURRENT_USER, uninstallKey, access)
	if e != nil {
		return e
	}
	defer k.Close()
	location, _, _ := k.GetStringValue("InstallLocation")
	command, _, _ := k.GetStringValue("UninstallString")
	version, _, _ := k.GetStringValue("DisplayVersion")
	if !strings.EqualFold(filepath.Clean(location), a.Root) || !strings.EqualFold(command, `"`+filepath.Join(a.Root, install.Uninstall)+`"`) || (version != a.Version && version != b.Version) {
		return errors.New("чужая регистрация")
	}
	if !update {
		return nil
	}
	v, e := productversion.Parse(b.Version)
	if e != nil {
		return e
	}
	var major, minor uint32
	if _, e = fmt.Sscanf(v.Windows, "%d.%d", &major, &minor); e != nil {
		return e
	}
	path := filepath.Join(a.Root, "payload.json")
	n, e := payloadSize(path)
	if e != nil {
		return e
	}
	info, e := os.Stat(path)
	if e != nil {
		return e
	}
	for name, value := range map[string]uint32{"MajorVersion": major, "VersionMajor": major, "MinorVersion": minor, "VersionMinor": minor, "EstimatedSize": uint32((n + info.Size() + 2*b.LauncherBytes + 1023) / 1024)} {
		if e = k.SetDWordValue(name, value); e != nil {
			return e
		}
		if e = u.boundary("registry-" + name); e != nil {
			return e
		}
	}
	return k.SetStringValue("DisplayVersion", b.Version)
}
func systemTool(name string, args ...string) (string, error) {
	system, e := windows.GetSystemDirectory()
	if e != nil {
		return "", e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(system, name), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.Dir = system
	out, e := cmd.Output()
	return strings.TrimSpace(string(out)), e
}
func startup(root string) string {
	s, e := systemTool(`WindowsPowerShell\v1.0\powershell.exe`, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", filepath.Join(root, "app", "Autostart-DayOnDisplay.ps1"), "-Action", "Status", "-InstallRoot", root)
	if e != nil {
		return ""
	}
	return s
}
func grant(app string) error {
	if _, e := systemTool("icacls.exe", app, "/grant", "*S-1-15-2-2:(OI)(CI)(RX)"); e != nil {
		return e
	}
	_, e := systemTool("icacls.exe", app, "/verify")
	return e
}
func (u updater) Removal(r install.Record) error {
	if err := registration(r, r, false); err != nil {
		return err
	}
	// Для первой версии ожидаемый хеш передаёт сам Inno.
	if r.OriginalHash == "" {
		return nil
	}
	_, err := u.installedRelease(r)
	return err
}

func (u updater) installedRelease(r install.Record) (Release, error) {
	v, err := u.source.installedProof(r)
	if err != nil {
		return Release{}, err
	}
	release, _ := v.Release()
	return release, nil
}

func (source Verifier) installedProof(r install.Record) (Verified, error) {
	var proof evidence
	if err := readState(filepath.Join(r.Root, "installed-proof.json"), &proof); err != nil {
		return Verified{}, err
	}
	v, err := proof.verify(source)
	if err != nil {
		return Verified{}, err
	}
	if err = v.identify(r, proof.Cursor); err != nil {
		return Verified{}, err
	}
	return v, nil
}
