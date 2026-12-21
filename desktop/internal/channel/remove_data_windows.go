package channel

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"day-on-display/desktop/internal/notestore"
	"golang.org/x/sys/windows"
)

// Удаляем только общий каталог продукта. Переменная окружения, путь из
// регистрации или аргумент командной строки не могут перенаправить очистку.
func clearUserData(root, data string) error {
	local, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil {
		return err
	}
	return clearDataFolder(local, root, data)
}

func clearDataFolder(local, root, data string) error {
	if !strings.EqualFold(data, filepath.Join(local, "Day on Display")) || !filepath.IsAbs(root) {
		return errors.New("не подтверждён путь профиля")
	}
	for _, pair := range [][2]string{{data, root}, {root, data}} {
		rel, e := filepath.Rel(pair[0], pair[1])
		if e == nil && (rel == "." || filepath.IsLocal(rel)) {
			return errors.New("каталоги приложения и данных пересекаются")
		}
	}
	var held pins
	defer held.close()
	if err := held.directory(local); err != nil {
		return err
	}
	dir, err := openPinned(data, true)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	held = append(held, dir)
	// Общая блокировка не даёт редактору записать заметки во время удаления.
	tasks := filepath.Join(data, "Tasks")
	if err = ordinary(tasks, true); err == nil {
		store, e := notestore.Open(tasks)
		if e != nil {
			return e
		}
		defer store.Close()
	} else if !os.IsNotExist(err) {
		return err
	}
	// До первой записи проверяем всё дерево, включая старые профили и кеш.
	err = filepath.WalkDir(data, func(path string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ordinary(path, d.IsDir()); e != nil {
			return e
		}
		name, e := windows.UTF16PtrFromString(path)
		if e != nil {
			return e
		}
		flags := uint32(windows.FILE_FLAG_OPEN_REPARSE_POINT)
		if d.IsDir() {
			// Занятый каталог иначе обнаружится только после удаления его содержимого.
			flags |= windows.FILE_FLAG_BACKUP_SEMANTICS
		}
		h, e := windows.CreateFile(name, windows.DELETE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, flags, 0)
		if e != nil {
			return e
		}
		return windows.CloseHandle(h)
	})
	if err != nil {
		return err
	}
	scope, err := os.OpenRoot(data)
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(data)
	if err == nil {
		for _, entry := range entries {
			if err = scope.RemoveAll(entry.Name()); err != nil {
				break
			}
		}
	}
	if err = errors.Join(err, scope.Close()); err != nil {
		return err
	}
	windows.CloseHandle(dir)
	held = held[:len(held)-1]
	return os.Remove(data)
}
