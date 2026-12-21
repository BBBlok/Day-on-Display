package notestore

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

type directoryOwner windows.Handle

func (owner directoryOwner) close() error { return windows.CloseHandle(windows.Handle(owner)) }

// ProfileKey связывает профиль редактора с тем же каталогом, что и блокировку.
func ProfileKey(directory string) (string, error) {
	canonical, err := canonicalDirectory(directory)
	if err != nil {
		return "", err
	}
	name, err := pipeName(canonical)
	if err != nil {
		return "", err
	}
	return name[strings.LastIndexByte(name, '-')+1:], nil
}

func pipeName(canonical string) (string, error) {
	letters := []rune(canonical)
	// Unicode используемого Node может быть новее Unicode текущего Go.
	// Не берём потенциально несовместимую блокировку для незнакомых символов.
	for _, ch := range letters {
		if !unicode.In(ch, unicode.L, unicode.M, unicode.N, unicode.P, unicode.S, unicode.Z, unicode.Cf, unicode.Co) {
			return "", fmt.Errorf("не удалось подтвердить преобразование регистра U+%04X для общего имени блокировки", ch)
		}
	}
	var lower strings.Builder
	for i, ch := range letters {
		switch {
		case ch == '\u0130':
			lower.WriteString("i\u0307")
		case ch == 'Σ' && adjacentCased(letters, i, -1) && !adjacentCased(letters, i, 1):
			lower.WriteRune('ς')
		default:
			lower.WriteRune(unicode.ToLower(ch))
		}
	}
	return fmt.Sprintf(`\\.\pipe\dod-tasks-%x`, sha256.Sum256([]byte(lower.String()))), nil
}

// Контекст Final_Sigma учитывает Case_Ignorable и Cased из Unicode старого Node.
// U+1171E и U+0295 изменили свойства между таблицами Go 1.26 и Node 22.23.5.
func adjacentCased(letters []rune, index, step int) bool {
	for i := index + step; i >= 0 && i < len(letters); i += step {
		ch := letters[i]
		if unicode.In(ch, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk) {
			continue
		}
		switch ch {
		case '\'', '.', ':', '\u00b7', '\u0387', '\u055f', '\u05f4', '\u2018', '\u2019',
			'\u2024', '\u2027', '\ufe13', '\ufe52', '\ufe55', '\uff07', '\uff0e', '\uff1a', '\U0001171e':
			continue
		}
		return ch != '\u0295' && unicode.In(ch, unicode.Lu, unicode.Ll, unicode.Lt, unicode.Other_Lowercase, unicode.Other_Uppercase)
	}
	return false
}

func acquireDirectory(canonical string) (directoryOwner, error) {
	name, err := pipeName(canonical)
	if err != nil {
		return 0, err
	}
	path, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, err
	}
	// libuv тоже требует первый экземпляр при bind. Дескриптор без
	// ConnectNamedPipe нужен только для владения именем и не обслуживает клиентов.
	handle, err := windows.CreateNamedPipe(path, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_REJECT_REMOTE_CLIENTS, windows.PIPE_UNLIMITED_INSTANCES, 0, 0, 0, nil)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
		return 0, fmt.Errorf("%w: %v", ErrInUse, err)
	}
	return directoryOwner(handle), err
}

func canonicalDirectory(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	var suffix []string
	for {
		info, err := os.Stat(path)
		if err == nil {
			if !info.IsDir() {
				return "", errors.New("путь заметок ведёт к файлу")
			}
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(path)
		if parent == path {
			return "", err
		}
		suffix = append(suffix, filepath.Base(path))
		path = parent
	}
	canonical, err := finalDirectory(path)
	if err != nil {
		return "", err
	}
	for i := len(suffix) - 1; i >= 0; i-- {
		canonical = filepath.Join(canonical, suffix[i])
	}
	return canonical, nil
}

func finalDirectory(directory string) (string, error) {
	path, err := windows.UTF16PtrFromString(extendedPath(directory))
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(path, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	buf := make([]uint16, 256)
	n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
	if err != nil {
		return "", err
	}
	if int(n) >= len(buf) {
		buf = make([]uint16, n+1)
		n, err = windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil || int(n) >= len(buf) {
			return "", fmt.Errorf("не удалось получить канонический путь: %v", err)
		}
	}
	for i := 0; i < int(n); i++ {
		if !utf16.IsSurrogate(rune(buf[i])) {
			continue
		}
		if i+1 == int(n) || utf16.DecodeRune(rune(buf[i]), rune(buf[i+1])) == unicode.ReplacementChar {
			return "", errors.New("у канонического пути некорректный UTF-16")
		}
		i++
	}
	final := windows.UTF16ToString(buf[:n])
	if tail, ok := strings.CutPrefix(final, `\\?\UNC\`); ok {
		return `\\` + tail, nil
	}
	return strings.TrimPrefix(final, `\\?\`), nil
}

func extendedPath(path string) string {
	if strings.HasPrefix(path, `\\?\`) {
		return path
	}
	if tail, ok := strings.CutPrefix(path, `\\`); ok {
		return `\\?\UNC\` + tail
	}
	return `\\?\` + path
}

func replaceNotes(from, to string) error {
	source, err := windows.UTF16PtrFromString(extendedPath(from))
	if err != nil {
		return err
	}
	target, err := windows.UTF16PtrFromString(extendedPath(to))
	if err != nil {
		return err
	}
	return windows.MoveFileEx(source, target, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}
