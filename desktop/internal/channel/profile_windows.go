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
	"golang.org/x/sys/windows"
)

func writeState(dir, name string, v any) error {
	return (cache{dir: dir}).replace(context.Background(), rand.Text()+".part", name, func(w io.Writer) error { return json.NewEncoder(w).Encode(v) })
}
func readState(path string, v any) error {
	return readVerifiedState(path, v, "")
}
func readVerifiedState(path string, v any, digest string) error {
	f, err := pinnedFile(path)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 2<<20))
	if err != nil || len(b) >= 2<<20 {
		return errors.New("не удалось прочитать состояние")
	}
	if digest != "" && fmt.Sprintf("%x", sha256.Sum256(b)) != digest {
		return errors.New("изменена опись установки")
	}
	return json.Unmarshal(b, v)
}

type seal struct {
	HadNotes    bool `json:"hadNotes,omitempty"`
	HadMarker   bool `json:"hadMarker,omitempty"`
	ID          string
	State       install.ProfileState
	Fingerprint string
	Session     string `json:"session,omitempty"`
	Trial       string `json:"trial,omitempty"`
}

const profileProof = "profile-state.json"

// Только первый запуск после установки. Прежняя очередь остаётся у старого ID.
func (u updater) AdoptProfile(r install.Record) error {
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil || !strings.EqualFold(filepath.Join(base, "Day on Display"), u.data) {
		return install.ErrSavedProfile
	}
	current, err := install.ReadRecord(r.Root)
	if err != nil || current != r || !r.ProfilePending || r.PayloadHash == "" {
		return install.ErrSavedProfile
	}
	return finishProfile(u.data, r)
}

func finishProfile(data string, r install.Record) error {
	var m struct{ CEF string }
	if err := readVerifiedState(filepath.Join(r.Root, "payload.json"), &m, r.PayloadHash); err != nil || m.CEF == "" {
		return install.ErrSavedProfile
	}
	if err := adoptProfile(data, r.ID, m.CEF); err != nil {
		return ProfileProblem(err)
	}
	r.ProfilePending = false
	return writeState(r.Root, "install.json", r)
}

var errProfileCEF = errors.New("другая версия CEF")
var errProfileProof = errors.New("нет подтверждения закрытия профиля")

type profileIssue struct{ error }

func (profileIssue) Unwrap() error { return install.ErrSavedProfile }

// ProfileProblem не выводит в окно пути и внутренние ошибки файловой системы.
func ProfileProblem(err error) error { return profileIssue{profileMessage(err)} }
func profileMessage(err error) error {
	switch {
	case errors.Is(err, notestore.ErrRead):
		return errors.New(notesAccessMessage())
	case errors.Is(err, notestore.ErrInvalidDocument):
		return errors.New(notesFormatMessage())
	case errors.Is(err, notestore.ErrCorrupt):
		return errors.New(local("The notes could not be verified. Open Day on Display manually to review recovery options.", "Не удалось проверить заметки. Откройте Day on Display вручную, чтобы выбрать способ восстановления.", "No se pudieron verificar las notas. Abre Day on Display manualmente para ver las opciones de recuperación."))
	case errors.Is(err, notestore.ErrTooLarge):
		return errors.New(local("The notes file is too large. Keep a copy of the file before trying to recover your notes.", "Файл заметок слишком большой. Перед восстановлением заметок сохраните копию файла.", "El archivo de notas es demasiado grande. Guarda una copia del archivo antes de intentar recuperar las notas."))
	case errors.Is(err, errProfileCEF):
		return errors.New(local("This profile uses a different browser engine. Use the version that saved it.", "Профиль создан другой версией движка. Откройте версию, в которой он был сохранён.", "El perfil usa otra versión del motor. Abre la versión en la que se guardó."))
	case errors.Is(err, errProfileProof):
		return errors.New(local("The profile record is missing. Keep a copy of CEF Profile, including editor drafts. Do not move Tasks.", "Нет записи о профиле. Сохраните копию CEF Profile вместе с черновиками редактора. Не перемещайте Tasks.", "Falta el registro del perfil. Guarda una copia de CEF Profile con los borradores. No muevas Tasks."))
	case errors.Is(err, windows.ERROR_SHARING_VIOLATION), errors.Is(err, notestore.ErrInUse), errors.Is(err, os.ErrPermission):
		return errors.New(local("Close other copies of Day on Display, check folder access and try again.", "Закройте другие копии Day on Display, проверьте доступ к папке и повторите запуск.", "Cierra las demás instancias de Day on Display, comprueba el acceso a la carpeta e inténtalo de nuevo."))
	default:
		return errors.New(local("Could not verify the profile. Keep the original files and check the installation and folder access.", "Не удалось подтвердить профиль. Сохраните исходные файлы и проверьте установку и доступ к папке.", "No se pudo verificar el perfil. Conserva los archivos originales y comprueba la instalación y el acceso a la carpeta."))
	}
}

func adoptProfile(data, id, cef string) error {
	var held pins
	defer held.close()
	if err := held.directory(data); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	lock, err := install.LockProfile(data)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(lock)
	dir := filepath.Join(data, "CEF Profile")
	proofPath := filepath.Join(data, profileProof)
	var proof seal
	err = readState(proofPath, &proof)
	if os.IsNotExist(err) {
		// Впервые запускаемый профиль ещё не имеет печати.
		if err = held.directory(dir); os.IsNotExist(err) {
			return nil
		}
		if err == nil {
			entries, e := os.ReadDir(dir)
			if e == nil && len(entries) == 0 {
				return nil
			}
		}
		return errProfileProof
	}
	if err != nil || cef == "" || id == "" || len(proof.ID) < 26 ||
		strings.Trim(proof.ID, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") != "" {
		return install.ErrSavedProfile
	}
	if proof.State.CEF != cef {
		return errProfileCEF
	}
	if err = held.directory(dir); err != nil {
		return err
	}
	tasks := filepath.Join(data, "Tasks")
	if err = held.directory(tasks); err != nil && !os.IsNotExist(err) {
		return err
	}
	store, err := notestore.Open(tasks)
	if err != nil {
		return err
	}
	defer store.Close()
	if f, e := pinnedFile(filepath.Join(tasks, "notes.json")); e == nil {
		defer f.Close()
	} else if !os.IsNotExist(e) {
		return e
	}
	if err = store.CheckExtendedTransition(proof.State.EditorScope); err != nil {
		return err
	}
	state, err := expectedProfile(data, cef)
	if err != nil || !proof.recognized(state) {
		return install.ErrSavedProfile
	}
	if _, err = install.ReadMonitor(filepath.Join(dir, "monitor-preference.json")); err != nil {
		return err
	}
	proof.ID = id
	return writeState(data, profileProof, proof)
}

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
func expectedProfile(data, cef string) (install.ProfileState, error) {
	dir := filepath.Join(data, "CEF Profile")
	scope, e := notestore.ProfileKey(filepath.Join(data, "Tasks"))
	if e != nil {
		return install.ProfileState{}, e
	}
	return install.ProfileState{Directory: dir, DataSchema: 1, CEF: cef, EditorScope: scope, Clean: true}, nil
}

func (proof seal) matches(expected install.ProfileState) bool {
	if proof.Session != "" || proof.Trial != "" || proof.State != expected {
		return false
	}
	hash, err := fingerprint(expected.Directory)
	return err == nil && hash == proof.Fingerprint
}

func profileForTransition(data, id, cef, trial string, store *notestore.Store) (install.ProfileState, error) {
	profile, e := expectedProfile(data, cef)
	if e != nil {
		return profile, e
	}
	var proof seal
	if e = readState(filepath.Join(data, profileProof), &proof); e != nil {
		return profile, e
	}
	if proof.ID != id || !proof.recognized(profile) {
		return profile, install.ErrSavedProfile
	}
	if proof.Session != "" {
		// Под блокировкой разрешаем только продолжение этой пробы. На диске
		// сеанс остаётся незакрытым до штатного выхода следующего хоста.
		if trial == "" || proof.Trial != trial {
			return profile, install.ErrSavedProfile
		}
		if e = checkSessionData(data, profile, &proof, store); e != nil {
			return profile, e
		}
	}
	return profile, nil
}

// Сеанс с известной привязкой можно открыть снова, но применять к нему
// обновление до полноценного выхода нельзя. Старые отметки не имеют session.
func (proof seal) recognized(state install.ProfileState) bool {
	if proof.Session == "" {
		return proof.matches(state)
	}
	state.Clean = false
	if proof.State != state || len(proof.Session) != 26 || strings.Trim(proof.Session, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567") != "" {
		return false
	}
	if _, err := hex.DecodeString(proof.Fingerprint); err != nil || len(proof.Fingerprint) != 64 {
		return false
	}
	// Базы Chromium меняются во время работы. После аварии требуем
	// обычные читаемые файлы, но не равенство их старым байтам.
	_, err := fingerprint(state.Directory)
	return err == nil
}

func checkSessionData(data string, state install.ProfileState, proof *seal, store *notestore.Store) error {
	marker := filepath.Join(state.Directory, "dod-cef-probe.profile")
	if err := ordinary(marker, false); err == nil {
		proof.HadMarker = true
	} else if !os.IsNotExist(err) || proof.HadMarker {
		return errProfileProof
	}
	if _, err := install.ReadMonitor(filepath.Join(state.Directory, "monitor-preference.json")); err != nil {
		return err
	}
	dir := filepath.Join(data, "Tasks")
	var held pins
	defer held.close()
	if err := held.directory(dir); err != nil && !os.IsNotExist(err) {
		return err
	}
	if store == nil {
		var err error
		store, err = notestore.OpenExpected(dir, proof.HadNotes)
		if err != nil {
			return err
		}
		defer store.Close()
	}
	if err := store.CheckExtendedTransition(state.EditorScope); err != nil {
		return err
	}
	if _, err := os.Lstat(filepath.Join(dir, "notes.json")); err == nil {
		proof.HadNotes = true
	} else if !os.IsNotExist(err) || proof.HadNotes {
		return notestore.ErrRead
	}
	return nil
}

// Владелец удерживает блокировку установки и общего профиля до закрытия CEF.
func BeginProfile(data, root string, out *install.ProfileState) (func() error, error) {
	return openSession(data, root, out, false, "")
}

// В пробном запуске обновления и при перепривязке частичный успех запрещён.
func OpenSession(data, root string, out *install.ProfileState, challenge string) (func() error, error) {
	trial, _, _ := strings.Cut(challenge, ".")
	if challenge != "" {
		if err := preserveTrialManifest(data, root, trial, production); err != nil {
			return nil, err
		}
	}
	return openSession(data, root, out, challenge == "", trial)
}

func openSession(data, root string, out *install.ProfileState, allowOffline bool, trial string) (func() error, error) {
	var r install.Record
	if err := readState(filepath.Join(root, "install.json"), &r); err != nil {
		return nil, err
	}
	if r.ID == "" {
		return nil, install.ErrSavedProfile
	}
	var m struct{ CEF string }
	if err := readVerifiedState(filepath.Join(root, "payload.json"), &m, r.PayloadHash); err != nil || m.CEF == "" {
		return nil, install.ErrSavedProfile
	}
	state, err := expectedProfile(data, m.CEF)
	if err != nil {
		return nil, err
	}
	var held pins
	defer held.close()
	if err = held.directory(state.Directory); err != nil {
		return nil, err
	}
	path := filepath.Join(data, profileProof)
	var proof seal
	err = readState(path, &proof)
	if os.IsNotExist(err) {
		entries, e := os.ReadDir(state.Directory)
		if e != nil || len(entries) != 0 {
			return nil, errProfileProof
		}
		proof = seal{ID: r.ID, State: state}
		proof.Fingerprint, err = fingerprint(state.Directory)
		if err != nil {
			return nil, err
		}
	} else {
		if err != nil {
			return nil, err
		}
		if proof.State.CEF != state.CEF {
			return nil, errProfileCEF
		}
		if proof.ID != r.ID || !proof.recognized(state) {
			return nil, install.ErrSavedProfile
		}
	}
	err = checkSessionData(data, state, &proof, nil)
	if err != nil && !(allowOffline && !r.ProfilePending && errors.Is(err, notestore.ErrCorrupt)) {
		return nil, err
	}
	offline := err != nil
	proof.Session = rand.Text()
	proof.Trial = trial
	proof.State.Clean = false
	if err = writeState(data, profileProof, proof); err != nil {
		return nil, err
	}
	*out = state
	if offline {
		out.Clean = false
		return func() error { return notestore.ErrCorrupt }, nil
	}
	return func() error {
		var opened seal
		if e := readState(path, &opened); e != nil || opened != proof {
			return install.ErrSavedProfile
		}
		if e := checkSessionData(data, state, &opened, nil); e != nil {
			return e
		}
		hash, e := fingerprint(state.Directory)
		if e != nil {
			return e
		}
		opened.State = state
		opened.Session, opened.Trial = "", ""
		opened.Fingerprint = hash
		return writeState(data, profileProof, opened)
	}, nil
}
func (s Selection) dataCheck(data string, a install.Record, phase string, store *notestore.Store, trial string) error {
	profile, e := profileForTransition(data, a.ID, s.release.CEF, trial, store)
	if e != nil {
		return e
	}
	if phase == "confirmed" {
		// После ready возврата к A уже нет. B могла сохранить полный список
		// с новой цифрой ревизии до повторного запуска помощника.
		return s.reader().CheckProfile(profile, store)
	}
	return s.compatible(a, phase != "", store, profile)
}
func (s Selection) compatible(a install.Record, reverse bool, store *notestore.Store, profile install.ProfileState) error {
	old := install.DataContract{PreservesExtensions: a.Version != "0.0.1-dev.1", RevisionRoom: revisionRoom(a.Version), DataSchema: 1, CEF: s.release.CEF, Protocol: a.Protocol, InstallSchema: a.Schema}
	if _, e := hex.Decode(old.PayloadHash[:], []byte(a.PayloadHash)); e != nil {
		return e
	}
	next := s.reader()
	if _, e := hex.Decode(next.PayloadHash[:], []byte(s.target.PayloadSHA256)); e != nil {
		return e
	}
	if reverse {
		return install.CheckDataTransition(next, old, old.PayloadHash, profile, store)
	}
	return s.CheckTransition(old, next.PayloadHash, profile, store)
}
