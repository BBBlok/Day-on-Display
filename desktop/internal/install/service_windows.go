package install

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
)

var ErrBusy = errors.New("установка занята")
var ErrRemoving = errors.New("завершите удаление через Uninstall.exe")
var ErrRecovery = errors.New("нужно восстановление обновления")
var ErrSavedProfile = errors.New("не удалось подтвердить сохранённый профиль")

func contains(base, path string) bool {
	rel, err := filepath.Rel(base, path)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

// Проверяем каждый существующий компонент до того, как Inno создаст каталоги.
func checkDirectory(root string) error {
	volume := filepath.VolumeName(root)
	if len(volume) != 2 || !filepath.IsAbs(root) || root != filepath.Clean(root) || len(root) <= 3 || strings.Contains(root[2:], ":") {
		return errors.New("ожидался отдельный локальный каталог")
	}
	drive := volume + "\\"
	if windows.GetDriveType(windows.StringToUTF16Ptr(drive)) != windows.DRIVE_FIXED {
		return errors.New("нужен локальный диск")
	}
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return err
	}
	profile := filepath.Join(local, "Day on Display")
	if contains(root, profile) || contains(profile, root) {
		return errors.New("пересечение с профилем")
	}
	for _, id := range []*windows.KNOWNFOLDERID{windows.FOLDERID_Windows, windows.FOLDERID_ProgramFiles, windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_ProgramData} {
		if p, e := windows.KnownFolderPath(id, 0); e == nil && contains(p, root) {
			return errors.New("системный каталог")
		}
	}
	path := drive
	for _, part := range strings.Split(root[3:], "\\") {
		if strings.TrimRight(part, " .") != part || !filepath.IsLocal(part) {
			return errors.New("недопустимый компонент пути")
		}
		path = filepath.Join(path, part)
		if err := regular(path, true); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// Inno держит открытый файл до конца операции. Копия того же дескриптора
// подтверждает владение без интервала между освобождением и новым захватом.
func held(root, pid, number string) error {
	id, err := strconv.ParseUint(pid, 10, 32)
	if err != nil {
		return err
	}
	handle, err := strconv.ParseUint(number, 10, 32)
	if err != nil {
		return err
	}
	parent, err := windows.OpenProcess(windows.PROCESS_DUP_HANDLE, false, uint32(id))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(parent)
	var h windows.Handle
	if err = windows.DuplicateHandle(parent, windows.Handle(handle), windows.CurrentProcess(), &h, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	if err = checkHandle(h, filepath.Join(root, "install.lock")); err != nil {
		return err
	}
	other, err := Lock(root)
	if err == nil {
		windows.CloseHandle(other)
	}
	if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return errors.New("нет исключительного владения")
	}
	return nil
}

func service(root string, args []string, u Updater) error {
	if args[0] == "--initialize-install" && len(args) == 5 {
		if err := held(root, args[1], args[2]); err != nil {
			return err
		}
		return initialize(root, args[3] == "1", args[4] == "1", true)
	}
	if args[0] != "--maintenance" {
		return errors.New("неверная операция")
	}
	if args[1] == "path" && len(args) == 3 {
		return checkDirectory(args[2])
	}
	if len(args) != 6 {
		return errors.New("неверные параметры обслуживания")
	}
	// Во время ремонта проверку выполняет доверенная копия из установщика.
	if args[1] == "repair" {
		root = args[5]
	} else if !strings.EqualFold(root, args[5]) {
		return errors.New("неверный каталог")
	}
	if err := checkDirectory(root); err != nil {
		return err
	}
	if err := held(root, args[2], args[3]); err != nil {
		return err
	}
	var r Record
	var err error
	if args[1] == "repair" {
		r, err = ReadRecord(root)
		if err == nil {
			for _, name := range []string{Exe, Uninstall, "payload.json"} {
				path := filepath.Join(root, name)
				f, e := os.Open(path)
				if os.IsNotExist(e) {
					continue
				}
				if e != nil {
					return e
				}
				e = checkHandle(windows.Handle(f.Fd()), path)
				f.Close()
				if e != nil {
					return e
				}
			}
		}
	} else {
		r, err = load(root)
	}
	if err != nil {
		return err
	}
	if _, e := os.Lstat(filepath.Join(root, "remove.json")); !os.IsNotExist(e) {
		return errors.New("удаление не завершено")
	}
	if _, e := os.Lstat(filepath.Join(root, "switch.json")); !os.IsNotExist(e) {
		rescue, ok := u.(interface{ RepairPending(Record, string) error })
		if args[1] != "repair" || !ok || e != nil {
			return ErrRecovery
		}
		if err = rescue.RepairPending(r, args[4]); err != nil {
			return err
		}
		if r, err = load(root); err != nil {
			return err
		}
	}
	if args[1] == "repair" {
		guard, e := os.Executable()
		if e != nil {
			return e
		}
		if e = r.CheckEntry(guard); e != nil {
			return e
		}
	}
	if args[1] != "repair" && u != nil {
		if err = u.Removal(r); err != nil {
			return err
		}
	}
	if !strings.EqualFold(r.PayloadHash, args[4]) {
		return errors.New("опись другой сборки")
	}
	if _, err = os.Lstat(filepath.Join(root, "transaction.json")); !errors.Is(err, os.ErrNotExist) {
		return errors.New("нужно восстановление")
	}
	app := filepath.Join(root, "app")
	switch args[1] {
	case "repair":
		// Порча и отсутствие файлов допустимы, ссылки при перезаписи опасны.
		if _, err = os.Lstat(app); errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return filepath.WalkDir(app, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if err = regular(path, d.IsDir()); err != nil {
				return err
			}
			if !d.IsDir() {
				f, err := os.Open(path)
				if err != nil {
					return err
				}
				defer f.Close()
				return checkHandle(windows.Handle(f.Fd()), path)
			}
			return nil
		})
	case "verify":
		if err = r.CheckEntry(filepath.Join(root, Uninstall)); err != nil {
			return err
		}
		var owned []string
		return r.inspect(app, &owned)
	}
	return errors.New("неизвестная операция")
}
