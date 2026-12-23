package channel

import (
	"context"
	"crypto/rand"
	"debug/pe"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"day-on-display/desktop/internal/install"
)

// Нулевой ReadyAt означает только зарезервированную операцию.
// Путь всегда выводится из проверенного корня и случайного идентификатора.
type Preparation struct {
	ID, SourceHash, PayloadHash string
	Cursor                      Cursor
	Login                       install.Login
	ReadyAt                     int64
}

func (p Preparation) dir(root string) (string, error) {
	raw, e := hex.DecodeString(p.ID)
	if e != nil || len(raw) != 16 || !validHash(p.PayloadHash) || !filepath.IsAbs(root) {
		return "", errors.New("неверная операция подготовки")
	}
	return filepath.Join(root, "staging", p.ID), nil
}
func (p Preparation) marker() string { return p.ID + ":" + strings.ToUpper(p.PayloadHash) }
func (p Preparation) matches(dir, name string) bool {
	f, e := pinnedFile(filepath.Join(dir, name))
	if e != nil {
		return false
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, 128))
	return e == nil && string(b) == p.marker()
}

func (w *Worker) discard(p Preparation) {
	w.removeStage(p, false)
}
func (w *Worker) removeStage(p Preparation, confirmed bool) {
	dir, err := p.dir(w.current.Root)
	if err != nil || p.SourceHash != w.current.PayloadHash {
		return
	}
	var locked pins
	defer locked.close()
	if locked.directory(filepath.Dir(dir)) != nil || ordinary(dir, true) != nil || !p.matches(dir, "request") {
		return
	}
	// Обычная отмена подготовки никогда не владеет резервом переключения.
	if !confirmed {
		if _, e := os.Lstat(filepath.Join(dir, "backup")); !os.IsNotExist(e) {
			return
		}
	}
	// Удаляем только собственный уникальный каталог. Не следуем за ссылками.
	if err = filepath.WalkDir(dir, func(path string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		return ordinary(path, d.IsDir())
	}); err != nil {
		return
	}
	os.RemoveAll(dir)
}

func checkPE(path, arch string) error {
	f, err := pe.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	machine := map[string]uint16{"x64": pe.IMAGE_FILE_MACHINE_AMD64, "x86": pe.IMAGE_FILE_MACHINE_I386, "arm64": pe.IMAGE_FILE_MACHINE_ARM64}[arch]
	if machine == 0 || f.Machine != machine {
		return errors.New("чужая архитектура PE")
	}
	return nil
}

func payloadSize(path string) (int64, error) {
	f, err := pinnedFile(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	var m struct{ PayloadBytes int64 }
	if err = json.NewDecoder(io.LimitReader(f, 2<<20)).Decode(&m); err != nil {
		return 0, err
	}
	if m.PayloadBytes <= 0 || m.PayloadBytes > 8<<30 {
		return 0, errors.New("неверный размер app")
	}
	return m.PayloadBytes, nil
}

func (s Selection) verifyStage(ctx context.Context, p Preparation, dir string) error {
	if !p.matches(dir, "request") || !p.matches(dir, "complete") || p.PayloadHash != s.target.PayloadSHA256 {
		return errors.New("нет подтверждения операции")
	}
	files := filepath.Join(dir, "files")
	if err := ordinary(files, true); err != nil {
		return err
	}
	entries, err := os.ReadDir(files)
	if err != nil {
		return err
	}
	if len(entries) != 4 {
		return errors.New("неверный состав staging")
	}
	for _, name := range []string{install.Exe, install.Uninstall} {
		entry := filepath.Join(files, name)
		launcher, err := pinnedFile(entry)
		if err != nil {
			return err
		}
		defer launcher.Close()
		if err = s.VerifyLauncher(launcher); err != nil {
			return err
		}
		if err = checkPE(entry, s.target.Architecture); err != nil {
			return err
		}
	}
	manifest, app := filepath.Join(files, "payload.json"), filepath.Join(files, "app")
	if err = s.VerifyPayload(manifest, app); err != nil {
		return err
	}
	n, err := payloadSize(manifest)
	if err != nil || n != s.target.PayloadBytes {
		return errors.New("размер распаковки отличается от подписанного")
	}
	var total int64
	err = filepath.WalkDir(app, func(path string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		if e = ordinary(path, d.IsDir()); e != nil {
			return e
		}
		if d.IsDir() {
			list, e := os.ReadDir(path)
			if e != nil || len(list) == 0 {
				return errors.New("лишний или недоступный каталог")
			}
			return nil
		}
		info, e := d.Info()
		if e != nil {
			return e
		}
		total += info.Size()
		switch strings.ToLower(filepath.Ext(path)) {
		case ".exe", ".dll":
			return checkPE(path, s.target.Architecture)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if total != n {
		return errors.New("не совпадает суммарный размер app")
	}
	return nil
}

// Свободное место уже исключает работающую A и скачанный Setup.
// Резервируем ещё одну A, распаковку B, оболочку и временные файлы Inno.
func stageSpace(c cache, root, tmp string, a int64, t Target) error {
	type need struct {
		path  string
		bytes int64
	}
	volumes := map[string]need{}
	for _, item := range []need{{c.dir, 1 << 20}, {tmp, t.SetupBytes + 32<<20}, {root, a + t.PayloadBytes + t.LauncherBytes + t.UninstallBytes + 3*(64<<20) + 16<<20}} {
		vol := strings.ToUpper(filepath.VolumeName(item.path))
		item.bytes += volumes[vol].bytes
		volumes[vol] = item
	}
	for _, item := range volumes {
		if err := c.space(item.path, item.bytes); err != nil {
			return err
		}
	}
	return nil
}

func (w *Worker) checkSource(s Selection) (int64, error) {
	a := w.current
	r, err := install.UpdateRecord(a.Root, a.Version)
	if err != nil || r.ID != a.ID || r.PayloadHash != a.PayloadHash || r.Architecture != s.target.Architecture || r.Protocol != s.release.Protocol || r.Schema != s.release.InstallSchema || s.release.DataSchema != 1 {
		return 0, errors.New("не подтверждена совместимость установки")
	}
	path := filepath.Join(a.Root, "payload.json")
	if err = r.VerifyPayload(path, filepath.Join(a.Root, "app"), s.release.CEF); err != nil {
		return 0, err
	}
	return payloadSize(path)
}

func (w *Worker) resume(ctx context.Context, s Selection) error {
	p := *w.state.Stage
	dir, err := p.dir(w.current.Root)
	if err != nil || p.SourceHash != w.current.PayloadHash || p.Cursor != w.Status().Cursor || p.ReadyAt <= 0 {
		return errors.New("незавершённая подготовка")
	}
	var locked pins
	defer locked.close()
	if err = locked.directory(dir); err != nil {
		return err
	}
	if _, err = w.checkSource(s); err != nil {
		return err
	}
	if err = s.verifyStage(ctx, p, dir); err != nil {
		return err
	}
	w.verifiedID = p.ID
	w.publish(true)
	return nil
}

// Prepare не захватывает install.lock. Владелец установки остаётся живым.
func (w *Worker) Prepare(parent context.Context, expected Cursor) error {
	ctx, done := w.operation(parent)
	defer done()
	if !w.current.AutoCheck {
		return errors.New("автоматическая подготовка отключена")
	}
	return w.prepare(ctx, expected)
}

func (w *Worker) prepare(ctx context.Context, expected Cursor) error {
	_, s, exe, err := w.downloaded(ctx, expected)
	if err != nil {
		return err
	}
	if w.state.Stage != nil {
		if err = w.resume(ctx, s); err == nil {
			return nil
		}
		w.verifiedID = ""
		w.publish(true)
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	root := w.current.Root
	var locked pins
	defer locked.close()
	for _, d := range []string{root, filepath.Join(root, "app"), filepath.Dir(exe), os.TempDir()} {
		if err = locked.directory(d); err != nil {
			return err
		}
	}
	setup, err := pinnedFile(exe)
	if err != nil {
		return err
	}
	defer setup.Close()
	if err = s.VerifySetup(cancelReader{ctx, setup}); err != nil {
		return err
	}
	a, err := w.checkSource(s)
	if err != nil {
		return err
	}
	if err = stageSpace(w.cache, root, os.TempDir(), a, s.target); err != nil {
		return err
	}
	var token [16]byte
	rand.Read(token[:])
	p := Preparation{ID: fmt.Sprintf("%x", token), SourceHash: w.current.PayloadHash, PayloadHash: s.target.PayloadSHA256, Cursor: expected}
	dir, err := p.dir(root)
	if err != nil {
		return err
	}
	base := filepath.Dir(dir)
	if err = os.Mkdir(base, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	if err = locked.directory(base); err != nil {
		return err
	}
	if err = os.Mkdir(dir, 0700); err != nil {
		return err
	}
	// До коммита готовности у операции нет потребителя. При отмене снимаем
	// дескрипторы только после остановки задания и убираем своё дерево.
	published := false
	defer func() {
		if !published {
			locked.close()
			w.discard(p)
		}
	}()
	if err = locked.directory(dir); err != nil {
		return err
	}
	request := filepath.Join(dir, "request")
	f, err := os.OpenFile(request, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.WriteString(f, p.marker())
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	h := w.state
	h.Stage = &p
	if err = w.commit(ctx, h); err != nil {
		return err
	}
	runCtx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if err = runStage(runCtx, exe, root, dir, p.ID); err != nil {
		return err
	}
	if err = s.verifyStage(ctx, p, dir); err != nil {
		return err
	}
	if _, err = w.checkSource(s); err != nil {
		return err
	}
	if _, _, _, err = w.downloaded(ctx, expected); err != nil {
		return err
	}
	ready := p
	ready.Login, ready.ReadyAt = install.PreparationTime()
	h.Stage = &ready
	if err = w.commit(ctx, h); err != nil {
		return err
	}
	published = true
	w.verifiedID = p.ID
	w.publish(true)
	return nil
}
