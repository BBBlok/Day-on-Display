package install

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"day-on-display/desktop/internal/notestore"
)

// DataContract описывает возможности сборки, независимо от номера выпуска.
// Версия 1 означает чтение И запись всего базового набора без миграций.
type DataContract struct {
	PreservesExtensions bool // Подтверждено для конкретной сборки, независимо от номера схемы.
	PayloadHash         [32]byte
	DataSchema          int
	CEF                 string
	InstallSchema       int
	Protocol
}

// ProfileState заполняет проверяющая сторона, а не манифест нового выпуска.
// Нулевое значение не даёт разрешения открыть профиль.
type ProfileState struct {
	Directory   string
	DataSchema  int
	CEF         string
	EditorScope string
	Clean       bool // Нет незавершённого импорта или миграции.
}

// CheckDataTransition применяется в обе стороны до старта CEF. Вызывающий
// удерживает блокировку установки и исключает писателей профиля.
// selected — SHA-256 точных байтов payload.json из подписанного канала.
// Подпись, архитектуру, хеш описи и файлы комплекта проверяют отдельно.
func CheckDataTransition(from, to DataContract, selected [32]byte, profile ProfileState, tasks *notestore.Store) error {
	if selected == [32]byte{} || to.PayloadHash != selected {
		return errors.New("комплект не совпадает с выбранным выпуском")
	}
	if from.InstallSchema != 1 || !from.Protocol.Supported() || to.InstallSchema != 1 || !to.Protocol.Supported() {
		return errors.New("несовместимый формат установки, запускателя или описи")
	}
	if from.DataSchema != 1 || to.DataSchema != 1 || profile.DataSchema != 1 || !profile.Clean {
		return errors.New("совместимость данных не доказана или перенос не завершён")
	}
	if strings.TrimSpace(from.CEF) == "" || from.CEF != to.CEF || profile.CEF != from.CEF {
		return errors.New("не подтверждена совместимость профиля CEF")
	}
	if !filepath.IsAbs(profile.Directory) {
		return errors.New("нет каталога профиля")
	}
	if err := regular(profile.Directory, true); err != nil {
		return err
	}
	for _, name := range []string{"controls", "editor"} {
		if err := regular(filepath.Join(profile.Directory, name), true); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if _, err := ReadMonitor(filepath.Join(profile.Directory, "monitor-preference.json")); err != nil {
		return err
	}
	if tasks == nil {
		return errors.New("нет владельца каталога задач")
	}
	if from.PreservesExtensions && to.PreservesExtensions {
		return tasks.CheckExtendedTransition(profile.EditorScope)
	}
	return tasks.CheckTransition(profile.EditorScope)
}

// ReadMonitor распознаёт единственный формат без номера версии. Проверка
// токенов исключает дубликаты, нечёткое совпадение имён и null.
func ReadMonitor(path string) (string, error) {
	body, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	d := json.NewDecoder(bytes.NewReader(body))
	start, _ := d.Token()
	key, _ := d.Token()
	value, _ := d.Token()
	end, _ := d.Token()
	device, ok := value.(string)
	if !utf8.Valid(body) || !json.Valid(body) || start != json.Delim('{') || key != "devicePath" || !ok || end != json.Delim('}') {
		return "", fmt.Errorf("неизвестный формат %s", filepath.Base(path))
	}
	return device, nil
}
