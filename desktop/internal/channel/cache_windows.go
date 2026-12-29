package channel

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

// Состояние одной установки. Путь к Setup из JSON никогда не читаем.
type history struct {
	Schema           int
	ID               string
	Cursors          map[string]Cursor
	Pending          *Consent
	Body, Signature  []byte
	Attempt, Success time.Time
	Rejected         map[string]string `json:",omitempty"`
	Waiting          string            `json:",omitempty"`
	Stage            *Preparation      `json:",omitempty"`
}

type cache struct {
	dir   string
	space func(string, int64) error
}

func checkSpace(dir string, size int64) error {
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	var free uint64
	if err = windows.GetDiskFreeSpaceEx(name, &free, nil, nil); err != nil {
		return err
	}
	if free < uint64(size)+(1<<20) {
		return windows.ERROR_DISK_FULL
	}
	return nil
}

func ordinary(path string, dir bool) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	attr, err := windows.GetFileAttributes(name)
	if err != nil {
		return err
	}
	if (attr&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != dir || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("небезопасный путь кеша обновлений")
	}
	return nil
}

func cacheDirectory(root, id string) string {
	return filepath.Join(root, "Updates", fmt.Sprintf("%x", sha256.Sum256([]byte(id))))
}

func openCache(root, id string) (cache, history, error) {
	return openCacheFor(root, id, Cursor{})
}

func openCacheFor(root, id string, required Cursor) (cache, history, error) {
	if !filepath.IsAbs(root) || id == "" {
		return cache{}, history{}, errors.New("нет корня данных или идентификатора установки")
	}
	var held pins
	defer held.close()
	if err := held.directory(root); err != nil {
		return cache{}, history{}, err
	}
	dir := cacheDirectory(root, id)
	for _, dir := range []string{filepath.Dir(dir), dir} {
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return cache{}, history{}, err
		}
		h, err := openPinned(dir, true)
		if err != nil {
			return cache{}, history{}, err
		}
		held = append(held, h)
	}
	c := cache{dir, checkSpace}
	h, err := c.load(id)
	if err != nil {
		return cache{}, history{}, err
	}
	// Нельзя очистить следы незавершённой замены или восстановить её из одних границ.
	if required != (Cursor{}) && h.Cursors[required.Channel] != required {
		return cache{}, history{}, errors.New("утрачена история операции")
	}
	// Временные файлы принадлежат только распознанной очереди.
	for _, part := range []string{"state.part", "setup.part", "revisions.part"} {
		path := filepath.Join(c.dir, part)
		if err := ordinary(path, false); !os.IsNotExist(err) {
			if err != nil {
				return cache{}, history{}, err
			}
			if err = os.Remove(path); err != nil {
				return cache{}, history{}, err
			}
		}
	}
	return c, h, nil
}

// Повторное чтение не трогает временные файлы работающего загрузчика.
func (c cache) load(id string) (history, error) {
	return c.readHistory(id, "state.json")
}

func (c cache) readHistory(id, name string) (history, error) {
	var held pins
	defer held.close()
	if err := held.directory(c.dir); err != nil {
		return history{}, err
	}
	path := filepath.Join(c.dir, name)
	if err := ordinary(path, false); os.IsNotExist(err) {
		return history{Schema: 1, ID: id, Cursors: map[string]Cursor{}}, nil
	} else if err != nil {
		return history{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return history{}, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 128<<10))
	if err != nil {
		return history{}, err
	}
	var h history
	if err = json.Unmarshal(b, &h); err != nil {
		return history{}, err
	}
	canonical, err := json.Marshal(h)
	if err != nil || len(b) >= 128<<10 || !bytes.Equal(b, canonical) || h.Schema != 1 || h.ID != id || h.Cursors == nil {
		return history{}, errors.New("повреждена история обновлений")
	}
	for name, cur := range h.Cursors {
		if name != cur.Channel || !validChannel(name) || cur.Revision == 0 || cur.Digest == [32]byte{} {
			return history{}, errors.New("повреждена граница ревизии")
		}
	}
	for name := range h.Rejected {
		if !validChannel(name) {
			return history{}, errors.New("неизвестный канал отклонённой версии")
		}
	}
	if p := h.Pending; p != nil && (!validChannel(p.Channel) || !validChannel(p.Destination.Channel)) {
		return history{}, errors.New("неизвестный канал перехода")
	}
	if h.Waiting != "" && (!validChannel(h.Waiting) || h.Pending != nil || h.Stage != nil || len(h.Body) != 0 || len(h.Signature) != 0) {
		return history{}, errors.New("некорректное ожидание канала")
	}
	if h.Stage != nil && !validChannel(h.Stage.Cursor.Channel) {
		return history{}, errors.New("неизвестный канал подготовки")
	}
	return h, nil
}

// Один писатель под владением установки. Не открываем существующий .part на запись.
func (c cache) replace(ctx context.Context, part, name string, write func(io.Writer) error) error {
	// Родителя могут заменить между открытием кеша и следующей записью.
	// Держим путь до самого MoveFileEx, включая очистку временного файла.
	var held pins
	defer held.close()
	if err := held.directory(c.dir); err != nil {
		return err
	}
	temp := filepath.Join(c.dir, part)
	path := filepath.Join(c.dir, name)
	f, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(temp)
	err = write(f)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = ordinary(path, false); err != nil && !os.IsNotExist(err) {
		return err
	}
	from, err := windows.UTF16PtrFromString(temp)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

// Резерв хранит только границы двух каналов. Согласие и подготовку из него не восстанавливаем.
func (c cache) saveRevisions(ctx context.Context, h history) error {
	return c.writeHistory(ctx, "revisions", history{Schema: 1, ID: h.ID, Cursors: h.Cursors})
}

func (c cache) save(ctx context.Context, h history) error {
	return c.writeHistory(ctx, "state", h)
}

func (c cache) writeHistory(ctx context.Context, name string, h history) error {
	data, err := json.Marshal(h)
	if err != nil {
		return err
	}
	return c.replace(ctx, name+".part", name+".json", func(w io.Writer) error { _, err := w.Write(data); return err })
}

type cancelReader struct {
	ctx context.Context
	io.Reader
}

func (r cancelReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}
func (c cache) setupPath() string { return filepath.Join(c.dir, "setup.exe") }
func (c cache) verified(ctx context.Context, s Selection) bool {
	var held pins
	defer held.close()
	if held.directory(c.dir) != nil {
		return false
	}
	path := c.setupPath()
	if ordinary(path, false) != nil {
		return false
	}
	f, err := pinnedFile(path)
	if err != nil {
		return false
	}
	defer f.Close()
	return s.VerifySetup(cancelReader{ctx, f}) == nil
}

func (c cache) download(ctx context.Context, s Selection) error {
	if err := c.space(c.dir, s.Target().SetupBytes); err != nil {
		return err
	}
	return c.replace(ctx, "setup.part", "setup.exe", func(w io.Writer) error { return s.Download(ctx, w) })
}
