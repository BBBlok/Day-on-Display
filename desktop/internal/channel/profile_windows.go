package channel

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
)

func writeState(dir, name string, v any) error {
	return (cache{dir: dir}).replace(context.Background(), rand.Text()+".part", name, func(w io.Writer) error { return json.NewEncoder(w).Encode(v) })
}
func readState(path string, v any) error {
	f, err := pinnedFile(path)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 2<<20))
	if err != nil || len(b) >= 2<<20 {
		return errors.New("не удалось прочитать состояние")
	}
	return json.Unmarshal(b, v)
}

type seal struct {
	ID          string
	State       install.ProfileState
	Fingerprint string
}

const profileProof = "profile-state.json"

// Учитываем хранилища всех трёх контекстов, исключаем временные кеши Chromium.
func fingerprint(dir string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if e = ordinary(path, d.IsDir()); e != nil {
			return e
		}
		if d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(dir, path)
		switch d.Name() {
		case "Preferences", "Local State", "dod-cef-probe.profile", "monitor-preference.json":
		default:
			if !strings.Contains(rel, "Local Storage") && !strings.Contains(rel, "IndexedDB") && !strings.Contains(rel, "Session Storage") {
				return nil
			}
		}
		f, e := pinnedFile(path)
		if e != nil {
			return e
		}
		defer f.Close()
		sum := sha256.New()
		if _, e = io.Copy(sum, f); e != nil {
			return e
		}
		fmt.Fprintf(h, "%q %x\n", rel, sum.Sum(nil))
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), err
}
func profileState(data, id, cef string) (install.ProfileState, error) {
	var proof seal
	dir := filepath.Join(data, "CEF Profile")
	scope, e := notestore.ProfileKey(filepath.Join(data, "Tasks"))
	if e != nil {
		return install.ProfileState{}, e
	}
	expected := install.ProfileState{Directory: dir, DataSchema: 1, CEF: cef, EditorScope: scope, Clean: true}
	if e = readState(filepath.Join(data, profileProof), &proof); e != nil {
		return expected, e
	}
	hash, e := fingerprint(dir)
	if e != nil || proof.ID != id || proof.State != expected || hash != proof.Fingerprint {
		return expected, errors.New("не подтверждено происхождение профиля")
	}
	return expected, nil
}

// Открытие погашает подтверждение до первого писателя. Не усыновляем чужой каталог.
func BeginProfile(data, root string, out *install.ProfileState) (func() error, error) {
	var r install.Record
	if err := readState(filepath.Join(root, "install.json"), &r); err != nil {
		return nil, err
	}
	var m struct{ CEF string }
	if err := readState(filepath.Join(root, "payload.json"), &m); err != nil || m.CEF == "" {
		return nil, errors.New("нет версии CEF")
	}
	state, err := profileState(data, r.ID, m.CEF)
	if err != nil {
		entries, e := os.ReadDir(filepath.Join(data, "CEF Profile"))
		if e != nil || len(entries) != 0 || state.EditorScope == "" {
			return nil, err
		}
	}
	if e := os.Remove(filepath.Join(data, profileProof)); e != nil && !os.IsNotExist(e) {
		return nil, e
	}
	*out = state
	return func() error {
		hash, e := fingerprint(state.Directory)
		if e != nil {
			return e
		}
		return writeState(data, profileProof, seal{r.ID, state, hash})
	}, nil
}
func (s Selection) dataCheck(data string, a install.Record, reverse bool, store *notestore.Store) error {
	profile, e := profileState(data, a.ID, s.release.CEF)
	if e != nil {
		return e
	}
	if store == nil {
		store, e = notestore.Open(filepath.Join(data, "Tasks"))
		if e != nil {
			return e
		}
		defer store.Close()
	}
	if err := s.compatible(a, reverse, store, profile); err != nil {
		return err
	}
	if !reverse {
		return s.compatible(a, true, store, profile)
	}
	return nil
}
func (s Selection) compatible(a install.Record, reverse bool, store *notestore.Store, profile install.ProfileState) error {
	old := install.DataContract{DataSchema: 1, CEF: s.release.CEF, Protocol: a.Protocol, InstallSchema: a.Schema}
	if _, e := hex.Decode(old.PayloadHash[:], []byte(a.PayloadHash)); e != nil {
		return e
	}
	next := old
	if _, e := hex.Decode(next.PayloadHash[:], []byte(s.target.PayloadSHA256)); e != nil {
		return e
	}
	next.DataSchema = s.release.DataSchema
	next.Protocol = s.release.Protocol
	next.InstallSchema = s.release.InstallSchema
	if reverse {
		return install.CheckDataTransition(next, old, old.PayloadHash, profile, store)
	}
	return s.CheckTransition(old, next.PayloadHash, profile, store)
}
