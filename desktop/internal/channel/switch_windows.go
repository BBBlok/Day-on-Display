package channel

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"golang.org/x/sys/windows"
)

type updater struct {
	guard    string
	handover bool
	probe    func(string) error
	source   Verifier
	data     string
	// Подменяются только локальным стендом.
	task       func(string) string
	trial      func(install.Record, []string, windows.Handle, string) string
	checkpoint func(string) error
}

func (u updater) boundary(step string) error {
	if u.checkpoint != nil {
		return u.checkpoint(step)
	}
	return nil
}

func SystemUpdater() install.Updater {
	return updater{probe: probeEntry, handover: true, source: production, data: filepath.Join(os.Getenv("LOCALAPPDATA"), "Day on Display"), task: startup, trial: runTrial}
}

type evidence struct {
	Cursor          Cursor
	Body, Signature []byte
}

func (p evidence) verify(v Verifier) (Verified, error) {
	signed, e := v.verifyPair(p.Cursor.Channel, p.Cursor, p.Body, p.Signature)
	if e != nil || signed.Cursor() != p.Cursor {
		return Verified{}, errors.New("подпись операции не подтверждена")
	}
	return signed, nil
}

type journal struct {
	Failed  bool
	Phase   string
	Old     install.Record
	Stage   Preparation
	Proof   evidence
	Consent *Consent
}

func (j journal) target(s Selection) install.Record {
	b := j.Old
	b.LauncherBytes, b.LauncherHash = s.target.LauncherBytes, s.target.LauncherSHA256
	if b.OriginalHash == "" {
		b.OriginalHash = b.PayloadHash
	}
	b.Channel, b.Version, b.PayloadHash = s.channel, s.release.Version, s.target.PayloadSHA256
	return b
}

const switchFile = "switch.json"

// Пробный хост не должен перезаписать историю, пока запускатель завершает фиксацию.
func WaitForCommit(ctx context.Context, root string) bool {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Minute)
	defer cancel()
	for {
		_, e := os.Lstat(filepath.Join(root, switchFile))
		if os.IsNotExist(e) {
			return true
		}
		if e != nil {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func (u updater) mayApply(a install.Record, args []string, first install.Login, request string, p Preparation) bool {
	if p.ID == "" {
		return false
	}
	if request != "" {
		return request == p.ID
	}
	return a.AutoCheck && a.AutoInstall && first.Allows(args, u.task(a.Root), p.Login, p.ReadyAt)
}

func (u updater) Start(a install.Record, args []string, h windows.Handle, first install.Login, request string) (bool, error) {
	var j journal
	path := filepath.Join(a.Root, switchFile)
	if err := readState(path, &j); !os.IsNotExist(err) {
		if err != nil {
			return false, err
		}
		return u.resolve(a, j, args, h, false)
	}
	if !u.source.ready() || (!u.source.laboratory && u.source.checkPublic() != nil) || request == "" && (!a.AutoInstall || !a.AutoCheck || first == (install.Login{})) {
		return false, nil
	}
	ctx := context.Background()
	// Без готового пакета не перечитываем сотни мегабайт кеша при входе.
	_, history, err := openCache(u.data, a.ID)
	if err != nil || history.Stage == nil || history.Stage.ReadyAt <= 0 {
		return false, nil
	}
	w, e := u.source.open(ctx, u.data, a)
	if e != nil || w == nil {
		return false, nil
	}
	p := w.Status().Ready
	if !u.mayApply(a, args, first, request, p) {
		return false, nil
	}
	if u.Removal(a) != nil || checkSpace(a.Root, 8<<20) != nil {
		return false, nil
	}
	if e = a.CheckEntry(filepath.Join(a.Root, install.Uninstall)); e != nil {
		return false, e
	}
	dir, _ := p.dir(a.Root)
	if _, e = os.Lstat(filepath.Join(dir, "backup")); !os.IsNotExist(e) {
		return false, errors.New("найден прежний резерв")
	}
	var held pins
	if e = held.directory(filepath.Join(dir, "files")); e != nil {
		held.close()
		return false, nil
	}
	e = grant(filepath.Join(dir, "files", "app"))
	held.close()
	if e != nil {
		return false, nil
	}
	j = journal{Phase: "move-old", Old: a, Stage: p, Proof: evidence{p.Cursor, w.state.Body, w.state.Signature}, Consent: w.state.Pending}
	if e = writeState(a.Root, switchFile, j); e != nil {
		return false, nil
	}
	if u.handover {
		return true, delegate(a.Root, "apply", args, h)
	}
	return u.resolve(a, j, args, h, true)
}

func existsDir(path string) (bool, error) {
	e := ordinary(path, true)
	if os.IsNotExist(e) {
		return false, nil
	}
	return e == nil, e
}

// Открытые отображения DLL иногда не мешают переименованию каталога.
// Проверяем возможность эксклюзивного открытия файлов до обоих переносов.
func vacant(dir string) error {
	return filepath.WalkDir(dir, func(path string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ordinary(path, d.IsDir()); e != nil || d.IsDir() {
			return e
		}
		name, e := windows.UTF16PtrFromString(path)
		if e != nil {
			return e
		}
		h, e := windows.CreateFile(name, windows.GENERIC_READ|windows.DELETE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if e != nil {
			return e
		}
		return windows.CloseHandle(h)
	})
}
func moveTree(src, dst string) error {
	if e := vacant(src); e != nil {
		return e
	}
	from, e := windows.UTF16PtrFromString(src)
	if e != nil {
		return e
	}
	to, e := windows.UTF16PtrFromString(dst)
	if e != nil {
		return e
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_WRITE_THROUGH)
}

func (j journal) selection(v Verifier) (Selection, error) {
	proof, e := j.Proof.verify(v)
	if e != nil {
		return Selection{}, e
	}
	return proof.Select(j.Old, j.Stage.Cursor, j.Consent)
}
func (u updater) resolve(current install.Record, j journal, args []string, lock windows.Handle, fresh bool) (bool, error) {
	a := j.Old
	if fresh && j.Proof.Cursor.Revision < u.source.minimum(j.Proof.Cursor.Channel) {
		return false, errors.New("ревизия ниже минимума сборки")
	}
	proof, e := j.Proof.verify(u.source)
	if e != nil {
		return false, e
	}
	s, e := proof.Select(a, j.Stage.Cursor, j.Consent)
	if e != nil || j.Stage.SourceHash != a.PayloadHash || j.Stage.PayloadHash != s.target.PayloadSHA256 || j.Stage.ReadyAt <= 0 || s.release.DataSchema != 1 {
		return false, errors.New("чужая операция")
	}
	b := j.target(s)
	if current != a && (current != b || j.Phase != "confirmed") {
		return false, errors.New("журнал другой установки")
	}
	root := current.Root
	dir, e := j.Stage.dir(root)
	if e != nil {
		return false, e
	}
	files := filepath.Join(dir, "files")
	var held pins
	defer held.close()
	if e = held.directory(files); e != nil {
		return false, e
	}
	if !j.Stage.matches(dir, "request") || !j.Stage.matches(dir, "complete") {
		return false, errors.New("чужая подготовка")
	}
	app, backup, staged := filepath.Join(root, "app"), filepath.Join(dir, "backup"), filepath.Join(files, "app")
	oldManifest, newManifest := filepath.Join(root, "payload.json"), filepath.Join(files, "payload.json")
	c, state, e := openCacheFor(u.data, a.ID, j.Stage.Cursor)
	if e != nil {
		return false, e
	}
	if state.Stage != nil && *state.Stage != j.Stage {
		return false, errors.New("изменилась ревизия операции")
	}
	advance := func(phase string) error {
		j.Phase = phase
		if err := writeState(root, switchFile, j); err != nil {
			return err
		}
		if u.checkpoint != nil {
			return u.checkpoint(phase)
		}
		return nil
	}
	finish := func(ok bool) error {
		if !ok && j.Failed {
			if state.Rejected == nil {
				state.Rejected = map[string]string{}
			}
			state.Rejected[s.channel] = b.PayloadHash
		}
		state.Pending, state.Stage, state.Body, state.Signature = nil, nil, nil, nil
		if err := c.save(context.Background(), state); err != nil {
			return err
		}
		if err := u.boundary("cache"); err != nil {
			return err
		}
		if err := writeState(root, "last-update.json", struct {
			Operation, From, To string
			Confirmed           bool
		}{j.Stage.ID, a.Version, b.Version, ok}); err != nil {
			return err
		}
		if err := u.boundary("event"); err != nil {
			return err
		}
		if !ok {
			j.Phase = "restore"
		}
		if err := c.queueCleanup(j); err != nil {
			return err
		}
		if err := os.Remove(filepath.Join(root, switchFile)); err != nil {
			return err
		}
		held.close()
		owner := a
		if ok {
			owner = b
		}
		_ = c.retryCleanup(owner, u.source)
		return nil
	}
	if fresh {
		if j.Phase != "move-old" || state.Stage == nil {
			return false, errors.New("нет разрешения на замену")
		}
		if found, err := existsDir(backup); err != nil || found {
			return false, errors.New("резерв уже занят")
		}
		// Удерживаем Tasks на время обеих операций. Перед открытием B
		// отдаём каталог её собственному хранилищу.
		store, err := notestore.Open(filepath.Join(u.data, "Tasks"))
		if err != nil {
			return false, os.Remove(filepath.Join(root, switchFile))
		}
		defer store.Close()
		if e = s.dataCheck(u.data, a, "", store, ""); e != nil {
			return false, os.Remove(filepath.Join(root, switchFile))
		}
		if e = u.boundary("before-old"); e != nil {
			return false, e
		}
		if e = moveTree(app, backup); e != nil {
			if err := a.VerifyPayload(oldManifest, app, s.release.CEF); err != nil {
				return false, err
			}
			return false, os.Remove(filepath.Join(root, switchFile))
		}
		if e = u.boundary("after-old"); e != nil {
			return false, e
		}
		if e = advance("move-new"); e != nil {
			return false, e
		}
		if e = moveTree(staged, app); e == nil {
			if e = u.boundary("after-new"); e != nil {
				return false, e
			}
			if e = s.VerifyPayload(newManifest, app); e != nil {
				return false, e
			}
			if e = u.changeEntries(a, b, dir, true); e != nil {
				if u.checkpoint != nil {
					return false, e
				}
				j.Failed = true
				if err = store.Close(); err != nil {
					return false, err
				}
				if err = advance("restore"); err != nil {
					return false, err
				}
				return u.resolve(a, j, args, lock, false)
			}
			if e = advance("trial"); e != nil {
				return false, e
			}
			if e = store.Close(); e != nil {
				return false, e
			}
			switch u.trial(b, args, lock, j.Stage.ID) {
			case "ready":
				if e = advance("confirmed"); e != nil {
					return true, e
				}
			case "failed":
				j.Failed = true
			case "closed":
				return true, advance("closed")
			case "unknown":
				return true, nil
			default:
				return true, errors.New("неизвестный результат запуска")
			}
		} else if err = store.Close(); err != nil {
			return false, err
		}
	}
	// Готовая B ещё владеет профилем. При возобновлении или возврате
	// сначала исключаем живой хост и редактор до конца операции.
	if !fresh || j.Phase != "confirmed" {
		profileLock, err := install.LockProfile(u.data)
		if err != nil {
			return false, err
		}
		defer windows.CloseHandle(profileLock)
		store, err := notestore.Open(filepath.Join(u.data, "Tasks"))
		if err != nil {
			return false, err
		}
		defer store.Close()
		trial := ""
		switch j.Phase {
		case "trial", "confirmed", "closed", "restore":
			trial = j.Stage.ID
		case "move-old", "move-new":
		default:
			return false, fmt.Errorf("неизвестная фаза %q", j.Phase)
		}
		if e = s.dataCheck(u.data, a, j.Phase, store, trial); e != nil {
			return false, fmt.Errorf("не подтверждена сохранность задач и настроек: %w", e)
		}
	}
	switch j.Phase {
	case "confirmed":
		for _, name := range entries {
			if e = b.CheckEntry(filepath.Join(root, name)); e != nil {
				if u.guard == "" {
					return true, e
				}
				if e = publishEntry(u.guard, root, name, b); e != nil {
					return true, e
				}
			}
		}
		if e = proof.VerifyInstalled(b, j.Stage.Cursor, newManifest, app); e != nil {
			return true, e
		}
		if e = u.commitConfirmed(j, b, newManifest); e != nil {
			return true, e
		}
		return fresh, finish(true)
	case "move-old", "move-new", "trial", "restore", "closed":
		// До фиксации A остаётся авторитетной. Не угадываем, успел ли завершиться MoveFileEx.
		if e = u.changeEntries(a, b, dir, false); e != nil {
			return false, e
		}
		old, e := existsDir(backup)
		if e != nil {
			return false, e
		}
		present, e := existsDir(app)
		if e != nil {
			return false, e
		}
		waiting, e := existsDir(staged)
		if e != nil {
			return false, e
		}
		if old {
			if e = a.VerifyPayload(oldManifest, backup, s.release.CEF); e != nil {
				return false, e
			}
			if present == waiting {
				return false, errors.New("неоднозначное расположение B")
			}
			if j.Phase == "trial" {
				j.Failed = true
			}
			if e = advance("restore"); e != nil {
				return false, e
			}
			if present {
				if e = s.VerifyPayload(newManifest, app); e != nil {
					return false, e
				}
				if e = moveTree(app, staged); e != nil {
					return false, e
				}
				if e = u.boundary("return-new"); e != nil {
					return false, e
				}
			}
			if e = moveTree(backup, app); e != nil {
				return false, e
			}
			if e = u.boundary("return-old"); e != nil {
				return false, e
			}
		} else if !present || !waiting {
			return false, errors.New("не найден резерв A")
		}
		if e = a.VerifyPayload(oldManifest, app, s.release.CEF); e != nil {
			return false, e
		}
		if e = s.VerifyPayload(newManifest, staged); e != nil {
			return false, e
		}
		return false, finish(false)
	default:
		return false, fmt.Errorf("неизвестная фаза %q", j.Phase)
	}
}

func copyManifest(src, dir, name string) error {
	f, err := pinnedFile(src)
	if err != nil {
		return err
	}
	defer f.Close()
	return (cache{dir: dir}).replace(context.Background(), rand.Text()+".part", name, func(w io.Writer) error {
		_, err := io.Copy(w, f)
		return err
	})
}

// Старый помощник dev.2 заменяет опись сразу после сигнала ready.
// Пробный хост сохраняет её заранее под блокировкой этой же установки.
func preserveTrialManifest(data, root, trial string, v Verifier) error {
	var j journal
	if err := readState(filepath.Join(root, switchFile), &j); err != nil {
		if os.IsNotExist(err) && v.laboratory && trial == "initial" {
			return nil
		}
		return err
	}
	if j.Phase != "trial" || j.Stage.ID != trial || j.Old.Root != root || j.Stage.SourceHash != j.Old.PayloadHash {
		return errors.New("чужой пробный запуск")
	}
	s, err := j.selection(v)
	if err != nil || s.target.PayloadSHA256 != j.Stage.PayloadHash {
		return errors.New("не подтверждена цель пробного запуска")
	}
	var current install.Record
	if err = readState(filepath.Join(root, "install.json"), &current); err != nil || current != j.Old {
		return errors.New("изменилась исходная установка")
	}
	if err = j.preserveManifest(); err != nil {
		return err
	}
	// dev.2 снимает switch.json до очистки резерва. На случай сбоя между
	// этими действиями оставляем доказательство операции, а не право установки.
	if current.Version == "0.0.1-dev.2" {
		c, h, err := openCacheFor(data, current.ID, j.Stage.Cursor)
		if err != nil {
			return err
		}
		if h.Stage == nil || *h.Stage != j.Stage {
			return errors.New("пробный запуск не соответствует подготовленному обновлению")
		}
		return c.queueCleanup(j)
	}
	return nil
}

func (j journal) preserveManifest() error {
	dir, err := j.Stage.dir(j.Old.Root)
	if err != nil {
		return err
	}
	var held pins
	defer held.close()
	if err = held.directory(dir); err != nil {
		return err
	}
	if !j.Stage.matches(dir, "request") || !j.Stage.matches(dir, "complete") {
		return errors.New("не подтверждена подготовка обновления")
	}
	const name = "previous-payload.json"
	saved := filepath.Join(dir, name)
	if err = readVerifiedState(saved, &stageInventory{}, j.Old.PayloadHash); !os.IsNotExist(err) {
		return err
	}
	src := filepath.Join(j.Old.Root, "payload.json")
	if err = readVerifiedState(src, &stageInventory{}, j.Old.PayloadHash); err != nil {
		return err
	}
	if err = copyManifest(src, dir, name); err != nil {
		return err
	}
	return readVerifiedState(saved, &stageInventory{}, j.Old.PayloadHash)
}

// После подтверждения каждый шаг можно повторить по журналу до его удаления.
func (u updater) commitConfirmed(j journal, target install.Record, manifest string) error {
	root := j.Old.Root
	if err := j.preserveManifest(); err != nil {
		return err
	}
	if err := writeState(root, "installed-proof.json", j.Proof); err != nil {
		return err
	}
	if err := copyManifest(manifest, root, "payload.json"); err != nil {
		return err
	}
	if err := u.boundary("payload"); err != nil {
		return err
	}
	if err := writeState(root, "install.json", target); err != nil {
		return err
	}
	if err := u.boundary("record"); err != nil {
		return err
	}
	if err := u.registration(j.Old, target, true); err != nil {
		return err
	}
	return u.boundary("registration")
}
