package channel

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func local(en, ru, es string) string {
	lang, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetUserDefaultUILanguage").Call()
	switch lang & 1023 {
	case 25:
		return ru
	case 10:
		return es
	}
	return en
}
func message(text string, flags uintptr) uintptr {
	ret, _, _ := windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Day on Display"))), flags)
	return ret
}

func Uninstall(root string, args []string) (err error) {
	silent, restore := false, false
	for _, arg := range args {
		switch strings.ToUpper(arg) {
		case "/VERYSILENT", "/SILENT":
			silent = true
		case "/NORESTART", "/SUPPRESSMSGBOXES", "/LOG":
		case "/RECOVER":
			restore = true
		default:
			if !strings.HasPrefix(strings.ToUpper(arg), "/LOG=") {
				return errors.New("неизвестный параметр удаления")
			}
			log, e := os.OpenFile(arg[5:], os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if e != nil {
				return e
			}
			defer func() { fmt.Fprintln(log, "Day on Display", err); log.Close() }()
		}
	}
	showFailure := !silent
	if showFailure {
		defer func() {
			if err != nil && showFailure {
				message(local("Could not complete maintenance. Close the app and try again.", "Не удалось завершить обслуживание. Закройте приложение и повторите попытку.", "No se pudo completar la operación. Cierra la aplicación e inténtalo de nuevo.")+"\n"+err.Error(), 16)
			}
		}()
	}
	h, e := install.Lock(root)
	if e != nil {
		return e
	}
	defer func() {
		if h != 0 {
			windows.CloseHandle(h)
		}
	}()
	_, pending := os.Lstat(filepath.Join(root, switchFile))
	if pending != nil && !os.IsNotExist(pending) {
		return pending
	}
	if pending == nil && !silent && !restore {
		switch message(local("An update was interrupted. Recover without uninstalling? Choose No to continue to uninstall.", "Обновление прервано. Восстановить приложение без удаления? Выберите «Нет», чтобы перейти к удалению.", "La actualización se interrumpió. ¿Recuperar sin desinstalar? Elige No para continuar con la desinstalación."), 35) {
		case 6:
			restore = true
		case 7:
		default:
			return nil
		}
	}
	if restore {
		if pending != nil {
			return errors.New("нет незавершённого обновления")
		}
		return delegate(root, "restore", nil, h)
	}
	if pending == nil {
		if !silent {
			return delegate(root, "interactive-remove", nil, h)
		}
		return delegate(root, "remove", nil, h)
	}
	showFailure = false
	return SystemUpdater().(updater).uninstall(root, &h, silent)
}

func (u updater) uninstall(root string, h *windows.Handle, silent bool) error {
	if silent {
		return u.remove(root, h, false)
	}
	return removalDialog(u.data, func(purge bool) error { return u.remove(root, h, purge) })
}

// Ярлык может быть заменён пользователем. Совпадения имени недостаточно.
func shortcuts(root string) error {
	sys, e := windows.GetSystemDirectory()
	if e != nil {
		return e
	}
	cmd := exec.Command(filepath.Join(sys, "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", `
 $ErrorActionPreference='Stop'
 $root=$env:DOD_REMOVE_ROOT
 $shell=New-Object -ComObject WScript.Shell
 foreach($known in 'Programs','DesktopDirectory'){
 $path=Join-Path ([Environment]::GetFolderPath($known)) 'Day on Display.lnk'
 if(Test-Path -LiteralPath $path -PathType Leaf){
 if((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
 $link=$shell.CreateShortcut($path)
 if($link.TargetPath -ieq (Join-Path $root 'DayOnDisplay.exe') -and $link.WorkingDirectory -ieq $root -and !$link.Arguments){Remove-Item -LiteralPath $path}
 }
 }`)
	cmd.Env = append(cmd.Environ(), "DOD_REMOVE_ROOT="+root)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd.Run()
}

type removal struct {
	Record    install.Record
	FilesDone bool
}

func (u updater) remove(root string, h *windows.Handle, purge bool) error {
	r, e := install.ReadRecord(root)
	if e != nil {
		return e
	}
	if e = r.CheckEntry(filepath.Join(root, install.Uninstall)); e != nil {
		return e
	}
	if e = registration(r, r, false); e != nil {
		return e
	}
	var m removal
	e = readState(filepath.Join(root, "remove.json"), &m)
	resume := e == nil
	if resume && m.Record != r {
		return errors.New("чужая операция удаления")
	}
	if !resume && !os.IsNotExist(e) {
		return e
	}
	if !m.FilesDone {
		if e = u.Removal(r); e != nil {
			return e
		}
		files, e := r.OwnedFiles(resume)
		if e != nil {
			return e
		}
		if !resume {
			if e = r.CheckEntry(filepath.Join(root, install.Exe)); e != nil {
				return e
			}
			if _, e = systemTool(`WindowsPowerShell\v1.0\powershell.exe`, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", filepath.Join(root, "app", "Autostart-DayOnDisplay.ps1"), "-InstallRoot", root, "-Action", "Remove", "-OnlyOwned"); e != nil {
				return e
			}
			if e = shortcuts(root); e != nil {
				return e
			}
			m.Record = r
			if e = writeState(root, "remove.json", m); e != nil {
				return e
			}
		}
		if purge {
			if e = clearUserData(root, u.data); e != nil {
				return e
			}
		}
		for _, file := range files {
			if e = os.Remove(file); e != nil {
				return e
			}
			os.Remove(filepath.Dir(file))
		}
		os.Remove(filepath.Join(root, "app"))
		m.FilesDone = true
		if e = writeState(root, "remove.json", m); e != nil {
			return e
		}
	} else if purge {
		if e = clearUserData(root, u.data); e != nil {
			return e
		}
	}
	if e = r.CheckEntry(filepath.Join(root, install.Exe)); e != nil && !os.IsNotExist(e) {
		return e
	}
	for _, name := range []string{"logon.json", "logon.blocked", "installed-proof.json", "last-update.json", "payload.json", install.Exe} {
		if e = os.Remove(filepath.Join(root, name)); e != nil && !os.IsNotExist(e) {
			return e
		}
	}
	if e = registration(r, r, false); e != nil {
		return e
	}
	// Текущий образ Windows освободит только при выходе. Уборщик проверяет
	// хеш, отсутствие записи установки и не удаляет непустой каталог.
	entry := filepath.Join(root, install.Uninstall)
	if e = discardHelper(entry, r.LauncherHash); e != nil {
		return e
	}
	base, e := registry.OpenKey(registry.CURRENT_USER, filepath.Dir(uninstallKey), registry.WRITE|registry.WOW64_32KEY)
	if e != nil {
		return e
	}
	defer base.Close()
	if e = registry.DeleteKey(base, filepath.Base(uninstallKey)); e != nil {
		return e
	}
	for _, name := range []string{"install.json", "remove.json"} {
		if e = os.Remove(filepath.Join(root, name)); e != nil {
			return e
		}
	}
	windows.CloseHandle(*h)
	*h = 0
	if e = os.Remove(filepath.Join(root, "install.lock")); e != nil {
		return e
	}
	os.Remove(root)
	return nil
}
