package install

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

func (r Record) firstStart() Login {
	key, err := currentLogin()
	return r.remember(key, err, ticks())
}

func (r Record) remember(key Login, err error, now int64) Login {
	// Если предыдущая запись не удалась (например, logon.json был занят),
	// первый успешный запуск только восстанавливает границу времени.
	blocked := filepath.Join(r.Root, "logon.blocked")
	first, saveErr := r.consume(key, now, false)
	if saveErr != nil {
		if f, e := os.OpenFile(blocked, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600); e == nil {
			f.Sync()
			f.Close()
		}
		return Login{}
	}
	if e := regular(blocked, false); !os.IsNotExist(e) {
		if e == nil {
			os.Remove(blocked)
		}
		return Login{}
	}
	if err != nil || !first {
		return Login{}
	}
	return key
}

type Updater interface {
	Start(Record, []string, windows.Handle, Login, string) (bool, error)
	Removal(Record) error
}

func Launch(root string, args []string) error { return LaunchWith(root, args, nil) }

func LaunchWith(root string, args []string, u Updater) error {
	if len(args) > 1 && (args[0] == "--maintenance" || args[0] == "--initialize-install") {
		return service(root, args, u)
	}
	init := len(args) == 1 && args[0] == "--initialize-install"
	version := len(args) == 1 && args[0] == "--version"
	desktop := len(args) == 0 || Background(args)
	dir := filepath.Join(root, "app")
	host := filepath.Join(dir, Exe)
	var lock windows.Handle
	var err error
	var request string
	if len(args) == 2 && args[0] == "--resume-update" {
		request = args[1]
		lock, err = acceptRestart(host)
		if err != nil {
			return err
		}
		desktop = true
		args = nil
		if strings.HasPrefix(request, "background:") {
			args = []string{"--app", "--packaged"}
		}
		_, request, _ = strings.Cut(request, ":")
	} else {
		lock, err = Lock(root)
	}
	busy := errors.Is(err, windows.ERROR_SHARING_VIOLATION)
	if err != nil && (!busy || init) {
		return err
	}
	if !busy {
		defer windows.CloseHandle(lock)
		if init {
			return initialize(root, false, false, false)
		}
	}
	if _, pending := os.Lstat(filepath.Join(root, "remove.json")); !os.IsNotExist(pending) {
		return ErrRemoving
	}
	if _, pending := os.Lstat(filepath.Join(root, "switch.json")); !os.IsNotExist(pending) && u != nil {
		if busy || !desktop {
			return ErrBusy
		}
		if recovery, ok := u.(interface {
			Resume(string, []string, windows.Handle) error
		}); ok {
			if e := recovery.Resume(root, args, lock); e != nil {
				return errors.Join(ErrRecovery, e)
			}
			return nil
		}
	}
	r, err := load(root)
	if err != nil {
		return err
	}
	if busy && version {
		return ErrBusy
	}
	if busy {
		if desktop {
			r.firstStart()
		}
		if Background(args) {
			return nil
		}
		if len(args) == 0 {
			for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
				if Activate(true, host) {
					return nil
				}
				time.Sleep(50 * time.Millisecond)
			}
		}
		return fmt.Errorf("%w, панель недоступна", ErrBusy)
	}
	if !busy {
		if desktop && request == "" {
			if _, e := os.Lstat(filepath.Join(root, "switch.json")); os.IsNotExist(e) {
				if checker, ok := u.(interface{ CheckNotes(Record, bool) error }); ok {
					if err = checker.CheckNotes(r, !Background(args)); err != nil {
						return err
					}
				}
			}
		}
		// Профиль проверяем до запуска хоста и очереди обновлений.
		// При отказе регистрация остаётся действительной для следующей попытки.
		if r.ProfilePending && !version {
			adopter, ok := u.(interface{ AdoptProfile(Record) error })
			if !ok {
				return ErrSavedProfile
			}
			if err = adopter.AdoptProfile(r); err != nil {
				return err
			}
			r.ProfilePending = false
		}
		var first Login
		if desktop && request == "" {
			first = r.firstStart()
		}
		_, legacy := os.Lstat(filepath.Join(root, "transaction.json"))
		if err = r.recover(); err != nil {
			return err
		}
		if desktop {
			// Внутренний старт и восстановление не получают второй попытки.
			if !os.IsNotExist(legacy) {
				first = Login{}
				request = ""
			}
			if u != nil {
				handled, e := u.Start(r, args, lock, first, request)
				if e != nil || handled {
					return e
				}
			}
		}
		if _, e := os.Lstat(filepath.Join(root, "switch.json")); !os.IsNotExist(e) {
			return ErrRecovery
		}
	}
	return StartHost(root, args, lock)
}
func StartHost(root string, args []string, lock windows.Handle) error {
	dir := filepath.Join(root, "app")
	host := filepath.Join(dir, Exe)
	version := len(args) == 1 && args[0] == "--version"
	desktop := len(args) == 0 || Background(args)
	var err error
	if err = regular(dir, true); err != nil {
		return err
	}
	if err = regular(host, false); err != nil {
		return err
	}
	cmd := exec.Command(host, args...)
	cmd.Dir = dir
	if version {
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		return cmd.Run()
	}
	for _, name := range []string{CEFExe, CEFDLL, "Autostart-DayOnDisplay.ps1"} {
		if err = regular(filepath.Join(dir, name), false); err != nil {
			return fmt.Errorf("неполная установка: %w", err)
		}
	}
	if desktop {
		if err = handoff(cmd, lock); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	// При нестандартных аргументах ждём только результат разбора хостом.
	cmd.Stderr = os.Stderr
	reader, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer reader.Close()
	if err = handoff(cmd, lock); err != nil {
		return err
	}
	var ack [1]byte
	if n, _ := reader.Read(ack[:]); n != 1 || ack[0] != 1 {
		return cmd.Wait()
	}
	return cmd.Process.Release()
}
