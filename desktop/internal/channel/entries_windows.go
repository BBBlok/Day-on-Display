package channel

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

var entries = []string{install.Uninstall, install.Exe}

// Копируем через новый файл на том же томе. До публикации сверяем именно записанные байты.
func publishEntry(src, dir, name string, r install.Record) error {
	f, e := pinnedFile(src)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = r.CheckEntry(src); e != nil {
		return e
	}
	part := rand.Text() + ".part"
	return (cache{dir: dir}).replace(context.Background(), part, name, func(w io.Writer) error {
		if _, err := io.Copy(w, f); err != nil {
			return err
		}
		return r.CheckEntry(filepath.Join(dir, part))
	})
}

func probeEntry(path string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--probe-entry-v2")
	cmd.Dir = filepath.Dir(path)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, e := cmd.Output()
	if e != nil || string(out) != "DayOnDisplay/2" {
		return errors.New("нет ответа от нового входа")
	}
	return nil
}

func (u updater) verifyProbe(path string, r install.Record) error {
	f, e := pinnedFile(path)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = r.CheckEntry(path); e != nil {
		return e
	}
	return u.probe(path)
}

func (u updater) changeEntries(a, b install.Record, dir string, forward bool) error {
	files := filepath.Join(dir, "files")
	for _, name := range entries {
		path := filepath.Join(a.Root, name)
		old := filepath.Join(dir, "previous-"+name)
		if forward {
			if e := a.CheckEntry(path); e != nil {
				return e
			}
			if e := publishEntry(path, dir, filepath.Base(old), a); e != nil {
				return e
			}
			candidate := filepath.Join(files, name)

			if e := u.verifyProbe(candidate, b); e != nil {
				return e
			}
			if e := publishEntry(candidate, a.Root, name, b); e != nil {
				return e
			}
			if u.checkpoint != nil {
				if e := u.checkpoint(name); e != nil {
					return e
				}
			}

			if e := u.verifyProbe(path, b); e != nil {
				return e
			}
		} else if a.CheckEntry(path) != nil {
			if u.guard != "" {
				old = u.guard
			} else if e := b.CheckEntry(path); e != nil {
				return errors.New("неизвестная версия входа при откате")
			}
			if e := publishEntry(old, a.Root, name, a); e != nil {
				return e
			}
			if e := a.CheckEntry(path); e != nil {
				return e
			}
		}
	}
	return nil
}

// Помощник запускается из отдельного временного каталога. Исходный EXE может выйти,
// сохраняя непрерывное владение через унаследованный дескриптор install.lock.
func delegate(root, mode string, args []string, h windows.Handle) error {
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	if !strings.EqualFold(filepath.Dir(exe), root) {
		return errors.New("чужая точка входа")
	}
	r, e := install.ReadRecord(root)
	if e != nil {
		return e
	}
	if r.CheckEntry(exe) != nil {
		var j journal
		if e = readState(filepath.Join(root, switchFile), &j); e != nil {
			return e
		}
		s, e := j.selection(production)
		if e != nil {
			return e
		}
		if r != j.Old && r != j.target(s) {
			return errors.New("чужая операция")
		}
		r = j.target(s)
		if e = r.CheckEntry(exe); e != nil {
			return e
		}
	}
	dir, e := os.MkdirTemp("", "DayOnDisplay-")
	if e != nil {
		return e
	}
	helper := filepath.Join(dir, "maintenance.exe")
	ok := false
	defer func() {
		if !ok {
			os.Remove(helper)
			os.Remove(dir)
		}
	}()
	if e = publishEntry(exe, dir, "maintenance.exe", r); e != nil {
		return e
	}
	f, e := pinnedFile(helper)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = r.CheckEntry(helper); e != nil {
		return e
	}
	cmd := exec.Command(helper, append([]string{"--owned-maintenance", root, mode}, args...)...)
	if e = install.Transfer(cmd, dir, h); e != nil {
		return e
	}
	ok = true
	return nil
}

// Вызывается только из проверочного EXE полного Setup под блокировкой Inno.
// До подтверждения допустим Setup A, после подтверждения — только Setup B.
func (u updater) RepairPending(r install.Record, manifest string) error {
	var j journal
	if e := readState(filepath.Join(r.Root, switchFile), &j); e != nil {
		return e
	}
	s, e := j.selection(u.source)
	if e != nil {
		return e
	}
	b := j.target(s)
	target := j.Old
	if j.Phase == "confirmed" {
		target = b
	}
	if (r != j.Old && r != target) || !strings.EqualFold(target.PayloadHash, manifest) || j.Stage.SourceHash != j.Old.PayloadHash || j.Stage.PayloadHash != b.PayloadHash {
		return errors.New("неверная сборка восстановления")
	}
	if e = registration(j.Old, b, false); e != nil {
		return e
	}
	guard, e := os.Executable()
	if e != nil {
		return e
	}
	if e = target.CheckEntry(guard); e != nil {
		return e
	}
	u.guard = guard
	_, e = u.resolve(r, j, nil, 0, false)
	return e
}

func (u updater) Resume(root string, args []string, h windows.Handle) error {
	return delegate(root, "recover", args, h)
}

func discardHelper(exe, hash string) error {
	system, e := windows.GetSystemDirectory()
	if e != nil {
		return e
	}
	cmd := exec.Command(filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command",
		`$p=$env:DOD_TEMP_ENTRY;$dir=[IO.Path]::GetDirectoryName($p)
 for($i=0;$i -lt 120;$i++){
 try{
 if($env:DOD_ENTRY_HASH){
 if([IO.File]::Exists([IO.Path]::Combine($dir,'install.json'))){Start-Sleep -Milliseconds 250;continue}
 $stream=[IO.File]::OpenRead($p)
 try{$sha=[Security.Cryptography.SHA256]::Create()
 try{$sum=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')}finally{$sha.Dispose()}
 }finally{$stream.Dispose()}
 if($sum -ine $env:DOD_ENTRY_HASH){break}
 }
 [IO.File]::Delete($p)
 try{[IO.Directory]::Delete($dir)}catch{}
 break
 }catch{Start-Sleep -Milliseconds 250}
 }`)
	cmd.Env = append(cmd.Environ(), "DOD_TEMP_ENTRY="+exe, "DOD_ENTRY_HASH="+hash)
	cmd.Dir = system
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	if e = cmd.Start(); e != nil {
		return e
	}
	return cmd.Process.Release()
}
func Maintenance(root, mode string, args []string) error {
	h, e := install.AcceptHelper(root)
	if e != nil {
		return e
	}
	defer func() {
		if h != 0 {
			windows.CloseHandle(h)
		}
	}()
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	if filepath.Base(exe) != "maintenance.exe" || !strings.HasPrefix(filepath.Base(filepath.Dir(exe)), "DayOnDisplay-") || !strings.EqualFold(filepath.Dir(filepath.Dir(exe)), filepath.Clean(os.TempDir())) {
		return errors.New("неверный путь помощника")
	}
	defer discardHelper(exe, "")
	u := SystemUpdater().(updater)
	var j journal
	if e = readState(filepath.Join(root, switchFile), &j); e == nil {
		r, err := install.ReadRecord(root)
		if err != nil {
			return err
		}
		if r.CheckEntry(exe) != nil {
			s, e := j.selection(u.source)
			if e != nil || mode == "apply" || j.target(s).CheckEntry(exe) != nil {
				return errors.New("чужой помощник")
			}
		}
		handled, err := u.resolve(r, j, args, h, mode == "apply")
		if err != nil || handled {
			return err
		}
	} else if !os.IsNotExist(e) || mode == "apply" {
		return e
	}
	switch mode {
	case "apply", "recover":
		return install.StartHost(root, args, h)
	case "restore":
		return nil
	case "remove", "interactive-remove":
		return u.uninstall(root, &h, mode == "remove")
	}
	return errors.New("неизвестный режим обслуживания")
}
