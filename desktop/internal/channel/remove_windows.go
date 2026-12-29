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
	return languageText(lang, en, ru, es)
}

func languageText(lang uintptr, en, ru, es string) string {
	switch lang & 1023 {
	case 25:
		return ru
	case 10:
		return es
	}
	return en
}

// LaunchMessage оставляет пути и технические подробности в диагностике.
func LaunchMessage(err error) string {
	return failureMessage(err, false)
}

func failureMessage(err error, maintenance bool) string {
	var issue profileIssue
	var text string
	switch {
	case errors.As(err, &issue):
		return issue.Error()
	case errors.Is(err, install.ErrSavedProfile):
		return profileMessage(err).Error()
	case errors.Is(err, install.ErrBusy), errors.Is(err, windows.ERROR_SHARING_VIOLATION), errors.Is(err, windows.ERROR_LOCK_VIOLATION):
		text = local("Day on Display is busy. Close it or wait for setup to finish, then try again.", "Day on Display занят. Закройте приложение или дождитесь завершения установки и повторите попытку.", "Day on Display está ocupado. Cierra la aplicación o espera a que termine la instalación e inténtalo de nuevo.")
	case errors.Is(err, install.ErrRemoving):
		text = local("Run Uninstall.exe to finish uninstalling Day on Display.", "Запустите Uninstall.exe, чтобы завершить удаление Day on Display.", "Ejecuta Uninstall.exe para terminar de desinstalar Day on Display.")
	case errors.Is(err, install.ErrRecovery):
		text = local("The update was interrupted. Run Uninstall.exe and choose recovery.", "Обновление прервано. Запустите Uninstall.exe и выберите восстановление.", "La actualización se interrumpió. Ejecuta Uninstall.exe y elige la opción de recuperación.")
	case errors.Is(err, os.ErrPermission):
		text = local("Check your access to the installation and data folders and try again.", "Проверьте права доступа к папкам программы и данных и повторите попытку.", "Comprueba los permisos de las carpetas de instalación y de datos e inténtalo de nuevo.")
	case errors.Is(err, windows.ERROR_DISK_FULL):
		text = local("Free up disk space and try again.", "Освободите место на диске и повторите попытку.", "Libera espacio en el disco e inténtalo de nuevo.")
	case maintenance:
		text = local("Could not complete maintenance. Close the app and try again.", "Не удалось завершить обслуживание. Закройте приложение и повторите попытку.", "No se pudo completar la operación. Cierra la aplicación e inténtalo de nuevo.")
	default:
		text = local("Day on Display could not start. Check the installation. To repair it, run the installer for the same build.", "Не удалось запустить Day on Display. Проверьте установку. Для ремонта запустите установщик той же сборки.", "No se pudo iniciar Day on Display. Comprueba la instalación. Para repararla, ejecuta el instalador de la misma compilación.")
	}
	var code syscall.Errno
	if errors.As(err, &code) && code != 0 {
		text += fmt.Sprintf("\n\nWindows (%d)", uint32(code))
	}
	return text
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
				message(failureMessage(err, true), 16)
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

// Удаление выполняется под install.lock до очистки данных и регистрации.
// Имя каталога само по себе не доказывает принадлежность распаковки.
func (u updater) removeStaging(r install.Record) error {
	if _, err := os.Lstat(filepath.Join(r.Root, switchFile)); !os.IsNotExist(err) {
		return errors.New("не завершено переключение версии")
	}
	base := filepath.Join(r.Root, "staging")
	var held pins
	defer held.close()
	if err := held.directory(base); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	list, err := os.ReadDir(base)
	if err != nil {
		return err
	}
	if len(list) > 0 {
		c := cache{dir: cacheDirectory(u.data, r.ID)}
		h, err := c.load(r.ID)
		if err != nil {
			return err
		}
		if len(list) != 1 {
			return errors.New("не подтверждена принадлежность staging")
		}
		if h.Stage == nil {
			held.close()
			if err = c.retryCleanup(r, u.source); err != nil {
				return err
			}
			if _, err = os.Lstat(base); !os.IsNotExist(err) {
				return errors.New("не подтверждена принадлежность staging")
			}
			return nil
		}
		if list[0].Name() != h.Stage.ID {
			return errors.New("не подтверждена принадлежность staging")
		}
		if err = h.stageJournal(r).cleanup(r, u.source); err != nil {
			return err
		}
	}
	held.close()
	return os.Remove(base)
}

// Для удаления копии нужен тот же подписанный хеш описи, что и для запуска.
// Разрешаем только перечисленные пути и их родительские каталоги.
type stageInventory struct {
	CEF   string
	Files []struct{ Path string }
}

func (m stageInventory) allowDirs(allowed map[string]bool, app string) error {
	allowed[app] = true
	for _, f := range m.Files {
		if !filepath.IsLocal(f.Path) || filepath.Clean(f.Path) == "." {
			return errors.New("чужой путь подготовки")
		}
		for parent := filepath.Dir(filepath.Join(app, f.Path)); parent != app; parent = filepath.Dir(parent) {
			allowed[parent] = true
		}
	}
	return nil
}

// Сначала проверяем всё дерево. После прерывания опись позволяет проверить
// оставшиеся файлы, поэтому сама опись и маркеры уходят последними.
func removePrepared(dir string, p Preparation, b install.Record, switched *journal) error {
	var held pins
	defer held.close()
	if err := held.directory(dir); err != nil {
		return err
	}
	list, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	if len(list) == 0 {
		held.close()
		return os.Remove(dir)
	}
	if !p.matches(dir, "request") {
		return errors.New("чужая операция подготовки")
	}
	files := filepath.Join(dir, "files")
	manifest := filepath.Join(files, "payload.json")
	allowed := map[string]bool{dir: true, files: true, filepath.Join(dir, "request"): false, filepath.Join(dir, "setup.log"): false}
	complete := filepath.Join(dir, "complete")
	saved := filepath.Join(dir, "previous-payload.json")
	if p.matches(dir, "complete") {
		allowed[complete] = false
	}
	if found, err := existsDir(files); err != nil {
		return err
	} else if found {
		if err = held.directory(files); err != nil {
			return err
		}
		var m stageInventory
		if err = readVerifiedState(manifest, &m, p.PayloadHash); err == nil {
			if p.ReadyAt > 0 && !p.matches(dir, "complete") {
				return errors.New("утрачено подтверждение подготовки")
			}
			allowed[manifest] = false
			b.Root = files
			owned, err := b.OwnedFiles(true)
			if err != nil {
				return err
			}
			for _, path := range owned {
				allowed[path] = false
			}
			if err = m.allowDirs(allowed, filepath.Join(files, "app")); err != nil {
				return err
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		for _, name := range entries {
			path := filepath.Join(files, name)
			if err = b.CheckEntry(path); err == nil {
				allowed[path] = false
			} else if !os.IsNotExist(err) {
				return err
			}
		}
	}
	if switched != nil {
		old := switched.Old
		for _, name := range entries {
			path := filepath.Join(dir, "previous-"+name)
			if err = old.CheckEntry(path); err == nil {
				allowed[path] = false
			} else if !os.IsNotExist(err) {
				return err
			}
		}
		// Новый хост сохраняет опись ещё до готовности. При откате
		// удаляем только подтверждённую копию от этой же установки.
		var m stageInventory
		if err = readVerifiedState(saved, &m, old.PayloadHash); err == nil {
			allowed[saved] = false
		} else if !os.IsNotExist(err) {
			return err
		}
		// Только завершённая замена оставляет резерв A. При отмене и
		// удалении он не входит в разрешённое множество.
		if switched.Phase == "confirmed" {
			backup := filepath.Join(dir, "backup")
			found, err := existsDir(backup)
			if err != nil {
				return err
			}
			if found {
				if _, ok := allowed[saved]; !ok {
					return errors.New("нет проверенной описи резервной версии")
				}
				if err = old.VerifyRemainingPayload(saved, backup, m.CEF); err != nil {
					return err
				}
				if err = m.allowDirs(allowed, backup); err != nil {
					return err
				}
				for _, f := range m.Files {
					allowed[filepath.Join(backup, f.Path)] = false
				}
			}
		}
	}
	if err = vacant(dir); err != nil {
		return err
	}
	var paths []string
	err = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if isDir, ok := allowed[path]; !ok || isDir != d.IsDir() {
			return errors.New("посторонние данные в подготовке")
		}
		if !d.IsDir() {
			info, err := d.Info()
			if err != nil {
				return err
			}
			if info.Mode().Perm()&0200 == 0 {
				return os.ErrPermission
			}
			f, err := pinnedFile(path)
			if err != nil {
				return err
			}
			f.Close()
		}
		if path != saved && path != manifest && path != files && path != dir && path != complete && path != filepath.Join(dir, "request") {
			paths = append(paths, path)
		}
		return nil
	})
	if err != nil {
		return err
	}
	held.close()
	for i := len(paths) - 1; i >= 0; i-- {
		if err = os.Remove(paths[i]); err != nil {
			return err
		}
	}
	if _, ok := allowed[saved]; ok {
		if err = os.Remove(saved); err != nil {
			return err
		}
	}
	for _, path := range []string{manifest, files, complete, filepath.Join(dir, "request"), dir} {
		if err = os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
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
	}
	if e = u.removeStaging(r); e != nil {
		return e
	}
	if !m.FilesDone {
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
