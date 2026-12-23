package install

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

const lockEnv = "DAY_ON_DISPLAY_INSTALL_LOCK"

func exclusive(path string, disposition uint32) (windows.Handle, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, disposition, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return 0, err
	}
	if err = checkHandle(h, path); err != nil {
		windows.CloseHandle(h)
		return 0, err
	}
	return h, nil
}

// Родитель передаёт настоящий дескриптор процесса. PID может быть переиспользован.
func Restart(root, stage string, background bool, h windows.Handle) error {
	mode := "panel:"
	if background {
		mode = "background:"
	}
	return Transfer(exec.Command(filepath.Join(root, Exe), "--resume-update", mode+stage), root, h)
}
func Transfer(cmd *exec.Cmd, root string, h windows.Handle) error {
	var parent windows.Handle
	p := windows.CurrentProcess()
	if err := windows.DuplicateHandle(p, p, p, &parent, windows.SYNCHRONIZE, true, 0); err != nil {
		return err
	}
	defer windows.CloseHandle(parent)
	cmd.Dir = root
	cmd.Env = append(cmd.Environ(), "DOD_PARENT="+strconv.FormatUint(uint64(parent), 10))
	if err := StartOwned(cmd, h, syscall.Handle(parent)); err != nil {
		return err
	}
	return cmd.Process.Release()
}
func AcceptHelper(root string) (windows.Handle, error) {
	if e := checkDirectory(root); e != nil {
		return 0, e
	}
	return acceptRestart(filepath.Join(root, "app", Exe))
}
func acceptRestart(host string) (windows.Handle, error) {
	h, err := Accept(host)
	if err != nil || h == 0 {
		return 0, errors.New("нет передачи владения")
	}
	raw := os.Getenv("DOD_PARENT")
	os.Unsetenv("DOD_PARENT")
	n, err := strconv.ParseUint(raw, 10, strconv.IntSize)
	if err == nil && n > 0 {
		p := windows.Handle(n)
		defer windows.CloseHandle(p)
		if state, e := windows.WaitForSingleObject(p, 30000); e == nil && state == windows.WAIT_OBJECT_0 {
			return h, nil
		}
	}
	windows.CloseHandle(h)
	return 0, errors.New("хост не завершился")
}

func checkHandle(h windows.Handle, path string) error {
	var file windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &file); err != nil {
		return err
	}
	var name [32768]uint16
	n, err := windows.GetFinalPathNameByHandle(h, &name[0], uint32(len(name)), 0)
	if err != nil {
		return err
	}
	if n >= uint32(len(name)) || !strings.EqualFold(windows.UTF16ToString(name[:n]), `\\?\`+path) ||
		file.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 || file.NumberOfLinks != 1 {
		return errors.New("небезопасный путь файла владельца")
	}
	return nil
}

func Lock(root string) (windows.Handle, error) {
	return exclusive(filepath.Join(root, "install.lock"), windows.OPEN_ALWAYS)
}

// Общие данные могут открывать разные установки из разных каталогов.
func LockProfile(data string) (windows.Handle, error) {
	return exclusive(filepath.Join(data, "profile-session.lock"), windows.OPEN_ALWAYS)
}

func handoff(cmd *exec.Cmd, h windows.Handle) error { return StartOwned(cmd, h) }
func StartOwned(cmd *exec.Cmd, h windows.Handle, extra ...syscall.Handle) error {
	if err := windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
		return err
	}
	defer windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, 0)
	cmd.SysProcAttr = &syscall.SysProcAttr{AdditionalInheritedHandles: append([]syscall.Handle{syscall.Handle(h)}, extra...)}
	cmd.Env = append(cmd.Environ(), lockEnv+"="+strconv.FormatUint(uint64(h), 10))
	return cmd.Start()
}

// Установленный хост не может обходить восстановление через прямой запуск.
// Обычные сборки без install.json работают по прежним правилам.
func Accept(host string) (windows.Handle, error) {
	root := filepath.Dir(filepath.Dir(host))
	raw, present := os.LookupEnv(lockEnv)
	if !present {
		if !strings.EqualFold(filepath.Base(filepath.Dir(host)), "app") {
			return 0, nil
		}
		if _, err := os.Lstat(filepath.Join(root, "install.json")); errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, errors.New("запустите DayOnDisplay.exe из корня установки")
	}
	os.Unsetenv(lockEnv)
	v, err := strconv.ParseUint(raw, 10, strconv.IntSize)
	if err != nil {
		return 0, err
	}
	h := windows.Handle(v)
	if err = windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		return 0, err
	}
	if err = checkHandle(h, filepath.Join(root, "install.lock")); err != nil {
		return 0, err
	}
	return h, nil
}

type stamp struct {
	ID      string
	Login   Login
	Checked int64
}

// Максимальное время входа исключает A → B → A и повтор номера сеанса.
// Отдельный короткий захват нужен и при запуске из другого сеанса поверх живого хоста.
func (r Record) consume(key Login, now int64, create bool) (bool, error) {
	path := filepath.Join(r.Root, "logon.json")
	mode := uint32(windows.OPEN_EXISTING)
	if create {
		mode = windows.CREATE_NEW
	}
	h, err := exclusive(path, mode)
	if err != nil {
		return false, err
	}
	f := os.NewFile(uintptr(h), path)
	defer f.Close()
	var old stamp
	if !create {
		var buf [4096]byte
		n, err := f.Read(buf[:])
		if err != nil || n == len(buf) || json.Unmarshal(buf[:n], &old) != nil ||
			old.ID != r.ID || old.Checked <= 0 || old.Checked < old.Login.Time ||
			(old.Login != (Login{}) && (old.Login.SID != r.SID || old.Login.Session == 0 || old.Login.Time <= 0)) {
			return false, errors.New("повреждена отметка входа")
		}
		if now < old.Checked || (key.Time > 0 && key.Time <= old.Login.Time) {
			return false, nil
		}
	}
	if key.SID != r.SID || key.Session == 0 || key.Time <= 0 || now < key.Time {
		// При сбое WTS/LSA сохраняем только границу времени.
		key = Login{}
	}
	next, err := json.Marshal(stamp{r.ID, key, now})
	if err != nil {
		return false, err
	}
	if err = f.Truncate(0); err != nil {
		return false, err
	}
	if _, err = f.WriteAt(next, 0); err != nil {
		return false, err
	}
	if err = f.Sync(); err != nil {
		return false, err
	}
	return !create && key.Time > old.Checked, nil
}
