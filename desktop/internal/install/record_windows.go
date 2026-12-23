package install

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"day-on-display/desktop/internal/productversion"
	"golang.org/x/sys/windows"
)

const Uninstall = "Uninstall.exe"
const Exe = "DayOnDisplay.exe"
const CEFExe = "DayOnDisplay.CEF.exe"
const CEFDLL = "DayOnDisplay.CEF.dll"

type Protocol struct {
	Launcher  int `json:"launcherProtocol"`
	Inventory int `json:"inventorySchema"`
}

func (p Protocol) Supported() bool { return p == (Protocol{2, 1}) }

type Record struct {
	Protocol
	Schema         int    `json:"schema"`
	ID             string `json:"id"`
	SID            string `json:"sid"`
	Root           string `json:"root"`
	Architecture   string `json:"architecture"`
	Version        string `json:"version"`
	Channel        string `json:"channel"`
	PayloadHash    string `json:"payloadSha256"`
	LauncherHash   string `json:"launcherSha256"`
	LauncherBytes  int64  `json:"launcherBytes"`
	OriginalHash   string `json:"originalSha256,omitempty"`
	ProfilePending bool   `json:"profilePending,omitempty"`
	AutoCheck      bool   `json:"autoCheck"`
	AutoInstall    bool   `json:"autoInstall"`
}

type entryFile struct {
	Path, SHA256 string
	Size         int64
}
type inventory struct {
	Entries                                             []entryFile
	Schema                                              int
	Architecture, Version, Channel, CEF, WindowsVersion string
	Files                                               []struct {
		Path, SHA256 string
		Size         int64
	}
}

func installationVersion(raw, channel string) (string, bool) {
	if raw == productversion.Local {
		return "0.0.0.0", channel == "local"
	}
	v, err := productversion.Parse(raw)
	return v.Windows, err == nil && v.Channel == channel
}

func (m inventory) validVersion() bool {
	words, ok := installationVersion(m.Version, m.Channel)
	return ok && m.WindowsVersion == words
}

func regular(path string, dir bool) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	a, err := windows.GetFileAttributes(name)
	if err != nil {
		return err
	}
	if a&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (a&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != dir {
		return fmt.Errorf("неверный тип или перенаправление пути %q", path)
	}
	return nil
}

func digest(path string) (string, int64, error) {
	if err := regular(path, false); err != nil {
		return "", 0, err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, err
}

func readJSON(path string, out any) error {
	if err := regular(path, false); err != nil {
		return err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

func architecture() string {
	return map[string]string{"amd64": "x64", "386": "x86", "arm64": "arm64"}[runtime.GOARCH]
}

func (r Record) verify(dir string) error {
	return r.inspect(dir, nil)
}

// При удалении собираем только фактически проверенные файлы из описи.
func (r Record) inspect(dir string, owned *[]string) error {
	return r.inspectPayload(filepath.Join(r.Root, "payload.json"), dir, "", owned)
}

// VerifyPayload сверяет распакованный комплект с полями доверенной описи выпуска.
func (r Record) VerifyPayload(path, dir, cef string) error {
	if cef == "" || !r.Protocol.Supported() {
		return errors.New("неизвестная версия CEF или протокола")
	}
	return r.inspectPayload(path, dir, cef, nil)
}

func (r Record) inspectPayload(path, dir, cef string, owned *[]string) error {
	return r.inspectFiles(path, dir, cef, owned, false)
}
func (r Record) inspectFiles(path, dir, cef string, owned *[]string, partial bool) error {
	if err := regular(path, false); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	const maxInventory = 2 << 20
	body, err := io.ReadAll(io.LimitReader(f, maxInventory+1))
	if err != nil {
		return err
	}
	if len(body) > maxInventory {
		return errors.New("слишком большая опись установки")
	}
	sum := sha256.Sum256(body)
	if hex.EncodeToString(sum[:]) != r.PayloadHash {
		return errors.New("неверный хеш описи")
	}
	var m inventory
	if err = json.Unmarshal(body, &m); err != nil {
		return err
	}
	if !m.validVersion() || (cef != "" && cef != m.CEF) || m.Schema != r.Inventory || m.Architecture != r.Architecture || m.Version != r.Version || m.Channel != r.Channel {
		return errors.New("опись не соответствует подтверждённой установке")
	}
	if len(m.Entries) != 2 || m.Entries[0] != (entryFile{Exe, r.LauncherHash, r.LauncherBytes}) || m.Entries[1] != (entryFile{Uninstall, r.LauncherHash, r.LauncherBytes}) {
		return errors.New("опись входов не соответствует установке")
	}
	files := make(map[string]int, len(m.Files))
	for i, item := range m.Files {
		if !fs.ValidPath(item.Path) || strings.ContainsAny(item.Path, `\:`) {
			return errors.New("недопустимый путь в описи")
		}
		if _, ok := files[item.Path]; ok {
			return errors.New("повтор пути в описи")
		}
		files[item.Path] = i
	}
	for _, name := range []string{Exe, CEFExe, CEFDLL, "Autostart-DayOnDisplay.ps1"} {
		if _, ok := files[name]; !ok {
			return fmt.Errorf("в описи нет %s", name)
		}
	}
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return regular(path, true)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		key := filepath.ToSlash(rel)
		i, ok := files[key]
		if !ok {
			if owned != nil {
				return nil
			}
			return fmt.Errorf("посторонний файл %s", rel)
		}
		item := m.Files[i]
		hash, size, err := digest(path)
		if err != nil {
			return err
		}
		if size != item.Size || !strings.EqualFold(hash, item.SHA256) {
			return fmt.Errorf("файл не соответствует описи %s", rel)
		}
		if owned != nil {
			*owned = append(*owned, path)
		}
		delete(files, key)
		return nil
	})
	if err != nil {
		return err
	}
	if len(files) != 0 && !partial {
		return errors.New("отсутствуют файлы из описи")
	}
	return nil
}

func identity(root string) (Record, error) {
	sid, err := user()
	if err != nil {
		return Record{}, err
	}
	sum, n, err := digest(filepath.Join(root, Exe))
	return Record{Root: root, SID: sid.String(), Architecture: architecture(), LauncherHash: sum, LauncherBytes: n}, err
}

func ReadRecord(root string) (Record, error) {
	var r Record
	if err := readJSON(filepath.Join(root, "install.json"), &r); err != nil {
		return r, err
	}
	sid, err := user()
	if err != nil {
		return r, err
	}
	if _, ok := installationVersion(r.Version, r.Channel); !ok {
		return r, errors.New("версия не соответствует каналу установки")
	}
	if r.Schema != 1 || !r.Protocol.Supported() || r.ID == "" || r.SID != sid.String() || !strings.EqualFold(root, r.Root) || r.Architecture != architecture() || r.LauncherBytes <= 0 || len(r.LauncherHash) != 64 {
		return r, errors.New("чужая установка или несовместимая оболочка")
	}
	r.Root = root
	return r, nil
}

func (r Record) CheckEntry(path string) error {
	hash, n, e := digest(path)
	if e != nil {
		return e
	}
	if hash != r.LauncherHash || n != r.LauncherBytes {
		return errors.New("изменён вход установки")
	}
	return nil
}
func load(root string) (Record, error) {
	r, e := ReadRecord(root)
	if e != nil {
		return r, e
	}
	if e = r.CheckEntry(filepath.Join(root, Exe)); e != nil {
		return r, e
	}
	r.Root = root
	return r, nil
}

// UpdateRecord вызывается после первого кадра под владением установленного хоста.
func UpdateRecord(root, version string) (Record, error) {
	r, err := load(root)
	if err != nil {
		return Record{}, err
	}
	if r.Version != version || r.Channel == "local" {
		return Record{}, errors.New("версия хоста не соответствует установке")
	}
	sum, _, err := digest(filepath.Join(root, "payload.json"))
	if err != nil || sum != r.PayloadHash {
		return Record{}, errors.New("изменена опись установки")
	}
	return r, nil
}

func initialize(root string, check, automatic, fresh bool) error {
	path := filepath.Join(root, "install.json")
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return errors.New("установка уже существует либо недоступна")
	}
	r, err := identity(root)
	if err != nil {
		return err
	}
	var m inventory
	manifest := filepath.Join(root, "payload.json")
	if err = readJSON(manifest, &m); err != nil {
		return err
	}
	r.Schema, r.ID, r.Protocol = 1, rand.Text(), Protocol{2, m.Schema}
	r.Version, r.Channel = m.Version, m.Channel
	r.ProfilePending = fresh
	r.AutoCheck, r.AutoInstall = check, check && automatic
	if !r.Protocol.Supported() || !m.validVersion() {
		return errors.New("неподдерживаемая опись или версия")
	}
	r.PayloadHash, _, err = digest(manifest)
	if err != nil {
		return err
	}
	if err = r.verify(filepath.Join(root, "app")); err != nil {
		return err
	}
	key, _ := currentLogin()
	if _, err = r.consume(key, ticks(), true); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.Join(err, os.Remove(filepath.Join(root, "logon.json")))
	}
	if err = json.NewEncoder(f).Encode(r); err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return errors.Join(err, os.Remove(path), os.Remove(filepath.Join(root, "logon.json")))
	}
	return nil
}

// В протоколе 1 восстанавливаем только подтверждённую A между двумя
// переименованиями. Неизвестная фаза или чужой каталог остаются нетронутыми.
func (r Record) recover() error {
	journal := filepath.Join(r.Root, "transaction.json")
	var tx struct {
		Protocol
		ID, Phase, PayloadHash string
	}
	err := readJSON(journal, &tx)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !tx.Protocol.Supported() || tx.ID != r.ID || tx.Phase != "moving-old" || tx.PayloadHash != r.PayloadHash {
		return errors.New("неизвестная или несовместимая транзакция")
	}
	app, backup := filepath.Join(r.Root, "app"), filepath.Join(r.Root, "backup")
	if _, err = os.Lstat(app); errors.Is(err, os.ErrNotExist) {
		if err = r.verify(backup); err != nil {
			return err
		}
		if err = os.Rename(backup, app); err != nil {
			return err
		}
	} else {
		if err != nil {
			return err
		}
		if _, err = os.Lstat(backup); !errors.Is(err, os.ErrNotExist) {
			return errors.New("неоднозначное состояние резервной копии")
		}
		if err = r.verify(app); err != nil {
			return err
		}
	}
	return os.Remove(journal)
}
