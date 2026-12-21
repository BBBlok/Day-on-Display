package notestore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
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
	mu      sync.Mutex
	dir     string
	owner   directoryOwner
	closed  bool
	state   State
	watches map[chan State]struct{}
}

func Open(directory string) (*Store, error) {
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
	return &Store{dir: canonical, owner: owner, watches: make(map[chan State]struct{})}, nil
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
	return store.read(false)
}

// CheckTransition сверяет область черновика и проверяет ключи до нормализации JSON.
func (store *Store) CheckTransition(editorScope string) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	key, err := ProfileKey(store.dir)
	if err != nil {
		return err
	}
	if key != editorScope {
		return errors.New("изменился путь к задачам и области черновика")
	}
	_, err = store.read(true)
	return err
}

func (store *Store) read(strict bool) (Snapshot, error) {
	if store.closed {
		return Snapshot{}, ErrClosed
	}
	data, err := os.ReadFile(filepath.Join(store.dir, "notes.json"))
	if errors.Is(err, os.ErrNotExist) {
		result := Snapshot{JSON: emptyDocument, Missing: true}
		store.publish(State{Snapshot: result, HasSnapshot: true})
		return result, nil
	}
	if err != nil {
		state := store.state
		state.Error = ErrRead.Code
		store.publish(state)
		return Snapshot{}, fmt.Errorf("%w: %v", ErrRead, err)
	}
	doc, err := parseNotes(data, strict)
	if err != nil {
		state := store.state
		state.Error = ErrCorrupt.Code
		store.publish(state)
		return Snapshot{}, ErrCorrupt
	}
	result := Snapshot{JSON: doc.json, Revision: doc.revision}
	store.publish(State{Snapshot: result, HasSnapshot: true})
	return result, nil
}

func (store *Store) Save(raw []byte) (Snapshot, error) {
	if len(raw) > MaxBytes {
		return Snapshot{}, ErrTooLarge
	}
	incoming, err := parseDocument(raw)
	if err != nil {
		return Snapshot{}, err
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	current, err := store.read(false)
	if err != nil {
		return Snapshot{}, err
	}
	if incoming.revision != current.Revision {
		return Snapshot{}, ErrConflict
	}
	if current.Revision == maxRevision {
		return Snapshot{}, ErrExhausted
	}
	body, err := incoming.next()
	if err != nil {
		return Snapshot{}, err
	}
	if err := store.commit(body); err != nil {
		state := store.state
		state.Error = ErrWrite.Code
		store.publish(state)
		return Snapshot{}, fmt.Errorf("%w: %v", ErrWrite, err)
	}
	result := Snapshot{JSON: body, Revision: current.Revision + 1}
	store.publish(State{Snapshot: result, HasSnapshot: true})
	return result, nil
}

func (store *Store) commit(body string) error {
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
	staged, err := stageNotes(store.dir, body)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	return replaceNotes(staged, filepath.Join(store.dir, "notes.json"))
}

func stageNotes(directory, body string) (string, error) {
	file, err := os.CreateTemp(directory, ".notes-*.tmp")
	if err != nil {
		return "", err
	}
	var pretty bytes.Buffer
	if err = json.Indent(&pretty, []byte(body), "", "  "); err == nil {
		pretty.WriteByte('\n')
		_, err = file.Write(pretty.Bytes())
	}
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		_ = os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}
