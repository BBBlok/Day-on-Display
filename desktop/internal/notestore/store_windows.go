package notestore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"golang.org/x/sys/windows"
)

// Snapshot — последнее подтверждённое чтение или запись. Missing отличает
// отсутствие файла от существующего пустого документа той же ревизии.
type Snapshot struct {
	JSON     string
	Revision int64
	Missing  bool
}

type State struct {
	Snapshot    Snapshot
	HasSnapshot bool
	Error       string
}

// Store удерживает право владения каталогом от Open до Close.
type Store struct {
	expected bool
	mu       sync.Mutex
	dir      string
	owner    directoryOwner
	closed   bool
	state    State
	watches  map[chan State]struct{}
}

func Open(directory string) (*Store, error) { return OpenExpected(directory, false) }

// OpenExpected отличает потерю обоих документов от первой установки по записи прошлого сеанса.
func OpenExpected(directory string, expected bool) (*Store, error) {
	if directory == "" {
		return nil, errors.New("каталог заметок должен быть указан явно")
	}
	canonical, err := canonicalDirectory(directory)
	if err != nil {
		return nil, err
	}
	owner, err := acquireDirectory(canonical)
	if err != nil {
		return nil, err
	}
	return &Store{expected: expected, dir: canonical, owner: owner, watches: make(map[chan State]struct{})}, nil
}

func (store *Store) Close() error {
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.closed {
		return nil
	}
	store.closed = true
	for watch := range store.watches {
		close(watch)
	}
	clear(store.watches)
	return store.owner.close()
}

// Subscribe передаёт текущее и последнее изменившееся состояние. Потребитель
// может читать медленно: запись на диск не зависит от скорости подписчика.
func (store *Store) Subscribe() (<-chan State, func()) {
	store.mu.Lock()
	defer store.mu.Unlock()
	watch := make(chan State, 1)
	if store.closed {
		close(watch)
	} else {
		watch <- store.state
		store.watches[watch] = struct{}{}
	}
	return watch, func() {
		store.mu.Lock()
		defer store.mu.Unlock()
		if _, ok := store.watches[watch]; ok {
			delete(store.watches, watch)
			close(watch)
		}
	}
}

func (store *Store) publish(state State) {
	if state == store.state {
		return
	}
	store.state = state
	for watch := range store.watches {
		select {
		case <-watch:
		default:
		}
		watch <- state
	}
}

func (store *Store) Read() (Snapshot, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if _, err := store.read(false); err != nil {
		return Snapshot{}, err
	}
	return store.state.Snapshot, nil
}

// CheckTransition сверяет область черновика и проверяет ключи до нормализации JSON.
func (store *Store) CheckTransition(editorScope string) error {
	return store.CheckRelease(editorScope, false, false)
}

// CheckExtendedTransition допустим только для сборок, сохраняющих extensions.
func (store *Store) CheckExtendedTransition(editorScope string) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	return store.checkTransition(editorScope, true)
}

func (store *Store) checkTransition(editorScope string, extended bool) error {
	key, err := ProfileKey(store.dir)
	if err != nil {
		return err
	}
	if key != editorScope {
		return errors.New("изменился путь к задачам и области черновика")
	}
	doc, err := store.read(true)
	if err != nil {
		return err
	}
	if !extended && len(doc.extensions) != 0 {
		return errors.New("целевая версия не сохраняет расширения задач")
	}
	return nil
}

// CheckRelease проверяет также резерв. readFile уже учитывает цифры ревизии.
// Для прежнего формата нужен ещё абсолютный предел компактного документа.
func (store *Store) CheckRelease(editorScope string, extended, revisionRoom bool) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := store.checkTransition(editorScope, extended); err != nil {
		return err
	}
	for _, name := range []string{"notes.json", backupFile} {
		raw, _, err := readFile(filepath.Join(store.dir, name))
		if errors.Is(err, os.ErrNotExist) && (name == backupFile || store.state.Snapshot.Missing) {
			continue
		}
		if err != nil {
			return err
		}
		if !revisionRoom && len(raw) > MaxBytes {
			var compact bytes.Buffer
			if err := json.Compact(&compact, raw); err != nil || compact.Len() > MaxBytes {
				return ErrTooLarge
			}
		}
	}
	return nil
}

func (store *Store) read(strict bool) (document, error) {
	if store.closed {
		return document{}, ErrClosed
	}
	data, _, err := readFile(filepath.Join(store.dir, "notes.json"))
	if errors.Is(err, os.ErrNotExist) {
		_, err = os.Lstat(filepath.Join(store.dir, backupFile))
		if os.IsNotExist(err) {
			if !store.expected && (!store.state.HasSnapshot || store.state.Snapshot.Missing) {
				result := Snapshot{JSON: emptyDocument, Missing: true}
				store.publish(State{Snapshot: result, HasSnapshot: true})
				return document{json: emptyDocument}, nil
			}
			err = nil
		}
	}
	if err != nil {
		state := store.state
		if errors.Is(err, ErrTooLarge) {
			state.Error = ErrTooLarge.Code
			store.publish(state)
			return document{}, ErrTooLarge
		}
		state.Error = ErrRead.Code
		store.publish(state)
		return document{}, fmt.Errorf("%w: %v", ErrRead, err)
	}
	doc, err := parseNotes(data, strict)
	if err != nil {
		failure := ErrCorrupt
		if unknownDocument(data) {
			failure = ErrInvalidDocument
		}
		state := store.state
		state.Error = failure.Code
		store.publish(state)
		return document{}, failure
	}
	result := Snapshot{JSON: doc.json, Revision: doc.revision}
	store.publish(State{Snapshot: result, HasSnapshot: true})
	return doc, nil
}

func (store *Store) Save(raw []byte) (Snapshot, error) {
	if len(raw) > MaxWireBytes {
		return Snapshot{}, ErrTooLarge
	}
	incoming, err := parseDocument(raw)
	if len(raw) > documentLimit(incoming.revision) {
		return Snapshot{}, ErrTooLarge
	}
	if err != nil {
		return Snapshot{}, err
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	current, err := store.read(true)
	if err != nil {
		return Snapshot{}, err
	}
	if incoming.revision != current.revision {
		return Snapshot{}, ErrConflict
	}
	if current.revision == maxRevision {
		return Snapshot{}, ErrExhausted
	}
	body, err := incoming.next(current)
	if err != nil {
		return Snapshot{}, err
	}
	if changed, err := store.reconcile(current, nil); err != nil {
		return Snapshot{}, err
	} else if changed {
		return Snapshot{}, ErrConflict
	}
	if err := store.commit(body); err != nil {
		return Snapshot{}, fmt.Errorf("%w: %v", ErrWrite, err)
	}
	result := Snapshot{JSON: body, Revision: current.revision + 1}
	store.publish(State{Snapshot: result, HasSnapshot: true})
	return result, nil
}

func (store *Store) commit(body string) error {
	return store.commitWith(body, stageNotes)
}

func (store *Store) commitWith(body string, stage func(string, string) (string, error)) (failure error) {
	defer func() {
		if failure == nil {
			return
		}
		// Ошибка могла произойти после фиксации основной редакции.
		// Подписчикам нужна фактическая ревизия вместе с ошибкой сохранения.
		_, _ = store.read(true)
		state := store.state
		state.Error = ErrWrite.Code
		store.publish(state)
	}()
	if err := os.MkdirAll(store.dir, 0700); err != nil {
		return err
	}
	current, err := canonicalDirectory(store.dir)
	if err != nil {
		return err
	}
	if current != store.dir {
		return errors.New("изменился канонический путь каталога заметок")
	}
	staged, err := stage(store.dir, body)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	copyPath, err := stage(store.dir, body)
	if err != nil {
		return err
	}
	defer os.Remove(copyPath)
	target := filepath.Join(store.dir, backupFile)
	// Проверяем возможность замены занятой копии до изменения основного файла.
	name, err := windows.UTF16PtrFromString(extendedPath(target))
	if err != nil {
		return err
	}
	hold, err := windows.CreateFile(name, windows.DELETE, windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err == nil {
		if err = windows.CloseHandle(hold); err != nil {
			return err
		}
	} else if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return err
	}
	// Если процесс прервётся между заменами, актуальный документ останется
	// в notes.json. RefreshBackup догонит его при следующем запуске.
	if err := replaceNotes(staged, filepath.Join(store.dir, "notes.json")); err != nil {
		return err
	}
	return replaceNotes(copyPath, target)
}

func stageNotes(directory, body string) (string, error) {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, []byte(body), "", "  "); err != nil {
		return "", err
	}
	pretty.WriteByte('\n')
	if pretty.Len() > 2*MaxBytes {
		return stageBytes(directory, []byte(body))
	}
	return stageBytes(directory, pretty.Bytes())
}

func stageBytes(directory string, data []byte) (string, error) {
	file, err := os.CreateTemp(directory, ".notes-*.tmp")
	if err != nil {
		return "", err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		_ = os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}
