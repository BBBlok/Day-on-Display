package support

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

const cacheName = "support.json"

type record struct {
	Body             []byte
	Revision         int64
	Hash             [32]byte
	PublishedAt      string
	ETag             string
	Attempt, Success time.Time
	Failures         int
}

func (r record) accept(body []byte, key ed25519.PublicKey, now time.Time) (Payload, [32]byte, error) {
	p, raw, err := decode(body, key, now)
	h := sha256.Sum256(raw)
	if err != nil || p.Revision < r.Revision || p.PublishedAt < r.PublishedAt || p.Revision == r.Revision && h != r.Hash {
		return Payload{}, [32]byte{}, invalid
	}
	return p, h, nil
}

func (r record) snapshot(key ed25519.PublicKey, now time.Time) *Snapshot {
	p, _, err := r.accept(r.Body, key, now)
	if err != nil || p.Revision != r.Revision || p.PublishedAt != r.PublishedAt {
		return nil
	}
	return &Snapshot{p.TotalSupporters, p.Nicknames}
}

// Другой экземпляр хоста не должен одновременно заменять запись.
// Закрытие дескриптора снимает блокировку, в том числе при аварийном выходе.
func openCache(dir string) (*os.Root, *os.File, error) {
	if !filepath.IsAbs(dir) {
		return nil, nil, invalid
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return nil, nil, invalid
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	lock, err := root.OpenFile("writer.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err == nil {
		err = windows.LockFileEx(windows.Handle(lock.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{})
		if err != nil {
			lock.Close()
		}
	}
	if err != nil {
		root.Close()
		return nil, nil, err
	}
	return root, lock, nil
}

// При очистке тела последняя граница остаётся. Имена в ней не нужны.
const floorName = "support-revision.json"

type boundary struct {
	Revision    int64
	Hash        [32]byte
	PublishedAt string
}

func (r record) boundary() boundary { return boundary{r.Revision, r.Hash, r.PublishedAt} }
func (b boundary) valid() bool {
	d, err := time.Parse(dateFormat, b.PublishedAt)
	return b.Revision > 0 && b.Revision <= maxInteger && b.Hash != [32]byte{} && err == nil && d.Year() > 0 && d.Format(dateFormat) == b.PublishedAt
}
func readLocal(root *os.Root, name string, limit int64, dst any) error {
	info, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return invalid
	}
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(b)) > limit || !canonical(b, dst) {
		return invalid
	}
	return nil
}
func readCache(root *os.Root) (record, error) {
	var r record
	if err := readLocal(root, cacheName, 2*maxObject, &r); err != nil && !errors.Is(err, os.ErrNotExist) {
		return record{}, err
	}
	if r.Failures < 0 || r.Failures > 4 || (r.boundary() != (boundary{}) && !r.boundary().valid()) {
		return record{}, invalid
	}
	var floor boundary
	err := readLocal(root, floorName, 1024, &floor)
	if err == nil {
		if !floor.valid() || floor.Revision == r.Revision && floor != r.boundary() || r.Revision > floor.Revision && r.PublishedAt < floor.PublishedAt {
			return record{}, invalid
		}
		if floor.Revision > r.Revision {
			r = record{Revision: floor.Revision, Hash: floor.Hash, PublishedAt: floor.PublishedAt}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return record{}, err
	}
	if r.Revision > floor.Revision {
		if err := writeLocal(root, floorName, r.boundary()); err != nil {
			return record{}, err
		}
	}
	if !validETag(r.ETag) {
		r.ETag = ""
	}
	return r, nil
}
func (r record) save(root *os.Root) error {
	return writeLocal(root, cacheName, r)
}
func writeLocal(root *os.Root, name string, value any) error {
	b, err := json.Marshal(value)
	if err != nil {
		return err
	}
	tmp := "support-" + rand.Text() + ".tmp"
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	check, err := root.ReadFile(tmp)
	if err != nil || !bytes.Equal(b, check) {
		return invalid
	}
	return root.Rename(tmp, name)
}
