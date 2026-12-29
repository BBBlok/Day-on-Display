package install

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// При повторе очистки проверяем каждый оставшийся файл бывшей установки.
func (r Record) VerifyRemainingPayload(path, dir, cef string) error {
	return r.inspectFiles(path, dir, cef, nil, true)
}

// После записи намерения отсутствующие файлы могли быть удалены прошлой попыткой.
// Каждый оставшийся файл всё равно сверяем с исходной описью.
func (r Record) OwnedFiles(resume bool) ([]string, error) {
	if e := checkDirectory(r.Root); e != nil {
		return nil, e
	}
	dir := filepath.Join(r.Root, "app")
	var paths []string
	if e := regular(dir, true); e != nil {
		if resume && os.IsNotExist(e) {
			return nil, nil
		}
		return nil, e
	}
	if e := r.inspectFiles(filepath.Join(r.Root, "payload.json"), dir, "", &paths, resume); e != nil {
		return nil, e
	}
	for _, path := range paths {
		f, e := os.Open(path)
		if e != nil {
			return nil, e
		}
		e = checkHandle(windows.Handle(f.Fd()), path)
		f.Close()
		if e != nil {
			return nil, e
		}
	}
	return paths, nil
}
