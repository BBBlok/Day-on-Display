package install

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
)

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
