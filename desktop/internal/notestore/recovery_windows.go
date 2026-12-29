package notestore

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"time"
)

const backupFile = "notes.backup.json"

// Старые файлы форматировались с двумя пробелами на уровень, в том числе
// массивы внутри extensions глубиной до 24. Лимит самого документа прежний.
const diskLimit = 32 * MaxBytes

// Recovery относится только к показанным пользователю файлам и только к этому каталогу.
type Recovery struct {
	Available, Missing     bool
	ReplaceOriginal        bool
	Count, Trashed         int
	Modified               time.Time
	dir                    string
	main, backup           [32]byte
	priorMain, priorBackup [32]byte
}

const conflictFile = "notes.conflict.json"

// Оба пути работают под блокировкой хранилища. Перед обычным Save основной
// файл уже прочитан, а отставший резерв заменит сама запись.
func (s *Store) reconcile(current document, raw []byte) (bool, error) {
	backup, _, err := readFile(filepath.Join(s.dir, backupFile))
	if err != nil && !os.IsNotExist(err) {
		return false, err
	}
	if raw != nil && bytes.Equal(raw, backup) {
		return false, nil
	}
	other, err := parseNotes(backup, true)
	if err != nil && unknownDocument(backup) {
		return false, ErrInvalidDocument
	}
	different := err == nil && other.revision >= current.revision && !slices.EqualFunc(current.notes, other.notes, jsonValue.equal)
	if err != nil || other.revision <= current.revision && !different {
		if raw == nil {
			return false, nil
		}
		return false, s.replaceCopy(backupFile, raw)
	}

	return s.resolveCopies(current, other, backup, different)
}

func (s *Store) resolveCopies(current, other document, backup []byte, different bool) (bool, error) {
	// Не применяем решение к файлам, изменённым извне после первого чтения.
	main, _, err := readFile(filepath.Join(s.dir, "notes.json"))
	if err != nil {
		return false, err
	}
	doc, err := parseNotes(main, true)
	if err != nil || doc.json != current.json {
		return false, ErrConflict
	}
	again, _, err := readFile(filepath.Join(s.dir, backupFile))
	if err != nil || !bytes.Equal(again, backup) {
		return false, ErrConflict
	}
	expected := other.json
	if other.revision == current.revision {
		// Основной файл записывается первым. Новая ревизия защищает от
		// сохранения черновика, открытого на второй версии того же номера.
		if current.revision == maxRevision {
			return false, ErrExhausted
		}
		body, err := current.next(current)
		if err != nil {
			return false, err
		}
		if err = s.replaceCopy(conflictFile, backup); err != nil {
			return false, err
		}
		if err = s.commit(body); err != nil {
			return false, errors.Join(ErrWrite, err)
		}
		expected = body
	} else {
		if different {
			if err = s.replaceCopy(conflictFile, main); err != nil {
				return false, err
			}
		}
		if err = s.replaceCopy("notes.json", backup); err != nil {
			return false, err
		}
	}
	actual, err := s.read(true)
	if err != nil || actual.json != expected {
		return false, ErrWrite
	}
	stored, _, err := readFile(filepath.Join(s.dir, backupFile))
	if err != nil {
		return false, ErrWrite
	}
	copyDoc, err := parseNotes(stored, true)
	if err != nil || copyDoc.json != expected {
		return false, ErrWrite
	}
	log.Printf("Заметки синхронизированы, ревизия %d, сохранён другой вариант %t", actual.revision, different)
	return true, nil
}

func (s *Store) replaceCopy(name string, data []byte) error {
	path := filepath.Join(s.dir, name)
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return ErrWrite
		}
	} else if !os.IsNotExist(err) {
		return ErrWrite
	}
	tmp, err := stageBytes(s.dir, data)
	if err != nil {
		return errors.Join(ErrWrite, err)
	}
	defer os.Remove(tmp)
	if err = replaceNotes(tmp, path); err != nil {
		return errors.Join(ErrWrite, err)
	}
	got, _, err := readFile(path)
	if err != nil || !bytes.Equal(got, data) {
		return ErrWrite
	}
	return nil
}

// RefreshBackup ничего не создаёт на первом запуске без задач.
func (s *Store) RefreshBackup() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	dir, err := canonicalDirectory(s.dir)
	if err != nil || dir != s.dir {
		return ErrRead
	}
	raw, _, err := readFile(filepath.Join(s.dir, "notes.json"))
	if os.IsNotExist(err) {
		_, err = s.read(true)
		return err
	}
	if err != nil {
		return err
	}
	cur, err := parseNotes(raw, true)
	if err != nil {
		if unknownDocument(raw) {
			return ErrInvalidDocument
		}
		return ErrCorrupt
	}
	_, err = s.reconcile(cur, raw)
	return err
}

func readFile(path string) ([]byte, time.Time, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, time.Time{}, err
	}
	if !info.Mode().IsRegular() {
		return nil, time.Time{}, ErrRead
	}
	if info.Size() > diskLimit {
		return nil, time.Time{}, ErrTooLarge
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, time.Time{}, ErrRead
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, diskLimit+1))
	if err != nil {
		return nil, time.Time{}, ErrRead
	}
	if len(data) > diskLimit {
		return nil, time.Time{}, ErrTooLarge
	}
	if len(data) > MaxBytes {
		var compact bytes.Buffer
		if err := json.Compact(&compact, data); err == nil && compact.Len() > MaxBytes {
			var header struct{ Revision int64 }
			if compact.Len() > MaxWireBytes || json.Unmarshal(data, &header) != nil || header.Revision < 0 || header.Revision > maxRevision || compact.Len() > documentLimit(header.Revision) {
				return nil, time.Time{}, ErrTooLarge
			}
		}
	}
	return data, info.ModTime(), nil
}

// Не предлагаем заменить документ, который принадлежит другой версии,
// или читается обычным клиентом, но содержит дополнительные поля.
func unknownDocument(raw []byte) bool {
	var header struct{ Version json.RawMessage }
	if json.Unmarshal(raw, &header) != nil {
		return false
	}
	if len(header.Version) > 0 && string(header.Version) != "1" {
		return true
	}
	_, err := parseDocument(raw)
	return err == nil
}

func (s *Store) Recovery() (Recovery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	plan, _, _, _, err := s.inspectRecovery()
	return plan, err
}

func (s *Store) inspectRecovery() (Recovery, document, []byte, []byte, error) {
	var doc document
	p := Recovery{dir: s.dir}
	if s.closed {
		return p, doc, nil, nil, ErrClosed
	}
	dir, err := canonicalDirectory(s.dir)
	if err != nil || dir != s.dir {
		return p, doc, nil, nil, ErrRead
	}
	main, _, err := readFile(filepath.Join(s.dir, "notes.json"))
	p.Missing = os.IsNotExist(err)
	if err != nil && !p.Missing {
		if errors.Is(err, ErrTooLarge) {
			return p, doc, nil, nil, err
		}
		return p, doc, nil, nil, ErrRead
	}
	if !p.Missing {
		if _, err := parseDocument(main); err == nil {
			return p, doc, nil, nil, ErrConflict
		}
		if unknownDocument(main) {
			return p, doc, nil, nil, ErrInvalidDocument
		}
		p.main = sha256.Sum256(main)
		p.priorMain, err = s.previousOriginal("notes", p.main)
		if err != nil {
			return p, doc, nil, nil, err
		}
		p.ReplaceOriginal = p.priorMain != [32]byte{}
	}
	backup, stamp, err := readFile(filepath.Join(s.dir, backupFile))
	if os.IsNotExist(err) {
		if p.Missing && !s.expected && (!s.state.HasSnapshot || s.state.Snapshot.Missing) {
			return p, doc, nil, nil, ErrConflict
		}
		return p, doc, main, nil, nil
	}
	if err != nil {
		if errors.Is(err, ErrTooLarge) {
			return p, doc, nil, nil, err
		}
		return p, doc, nil, nil, ErrRead
	}
	p.backup = sha256.Sum256(backup)
	p.Modified = stamp
	doc, err = parseNotes(backup, true)
	if err != nil {
		if unknownDocument(backup) {
			return p, doc, nil, nil, ErrInvalidDocument
		}
		p.priorBackup, err = s.previousOriginal("notes.backup", p.backup)
		if err != nil {
			return p, doc, nil, nil, err
		}
		p.ReplaceOriginal = p.ReplaceOriginal || p.priorBackup != [32]byte{}
		return p, doc, main, backup, nil
	}
	p.Available = true
	p.Count = len(doc.notes)
	for _, note := range doc.notes {
		if note.field("trashed").atom == "true" {
			p.Trashed++
		}
	}
	return p, doc, main, backup, nil
}

// Если после сбоя на месте уже тот же оригинал, повторное согласие не требуется.
func (s *Store) previousOriginal(name string, sum [32]byte) ([32]byte, error) {
	old, _, err := readFile(filepath.Join(s.dir, name+".corrupt.json"))
	if os.IsNotExist(err) {
		return [32]byte{}, nil
	}
	if err != nil {
		return [32]byte{}, err
	}
	hash := sha256.Sum256(old)
	if hash == sum {
		return [32]byte{}, nil
	}
	return hash, nil
}

// Restore никогда не вызывается автоматически. Обычная запись не может
// затереть повреждённый файл, а согласие на пустой список не заменяет резерв.
func (s *Store) Restore(plan Recovery, empty bool) (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, doc, main, backup, err := s.inspectRecovery()
	if err != nil {
		return Snapshot{}, err
	}
	if p != plan || p.Available == empty {
		return Snapshot{}, ErrConflict
	}
	// Последняя потерянная запись могла быть на одну редакцию новее резерва.
	// Не даём старому редактору записать поверх восстановленных данных.
	base := max(doc.revision+1, s.state.Snapshot.Revision, time.Now().UnixMilli())
	if base >= maxRevision {
		return Snapshot{}, ErrExhausted
	}
	doc.revision = base
	body, err := doc.next(doc)
	if err != nil {
		return Snapshot{}, err
	}
	if !p.Missing {
		if err = s.replaceCopy("notes.corrupt.json", main); err != nil {
			return Snapshot{}, errors.Join(ErrWrite, err)
		}
	}
	if empty && !p.Modified.IsZero() {
		if err = s.replaceCopy("notes.backup.corrupt.json", backup); err != nil {
			return Snapshot{}, errors.Join(ErrWrite, err)
		}
	}
	if err = s.commit(body); err != nil {
		return Snapshot{}, errors.Join(ErrWrite, err)
	}
	result := Snapshot{JSON: body, Revision: base + 1}
	s.publish(State{Snapshot: result, HasSnapshot: true})
	return result, nil
}
