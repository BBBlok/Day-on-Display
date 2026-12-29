package channel

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"golang.org/x/sys/windows"
)

// Запускатель не должен открывать второй диалог после отказа или уведомления.
var ErrNotesHandled = errors.New("проверка заметок остановлена")

// При отказе можно запустить уже знакомые обои без доступа к задачам.
var notesOffline = fmt.Errorf("%w: заметки отключены", ErrNotesHandled)

const notesYes = 6 // IDYES из Win32.

func (u updater) CheckNotes(r install.Record, interactive bool) error {
	if u.source.laboratory {
		return nil
	}
	base, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0)
	if err != nil || !strings.EqualFold(filepath.Join(base, "Day on Display"), u.data) {
		return install.ErrSavedProfile
	}
	err = checkNotes(filepath.Join(u.data, "Tasks"), interactive, message)
	if !r.ProfilePending && errors.Is(err, notesOffline) {
		return nil
	}
	return err
}

func notesAccessMessage() string {
	return local(
		"Cannot access the notes. Close other copies of Day on Display, check folder access and try again.",
		"Нет доступа к заметкам. Закройте другие копии Day on Display, проверьте доступ к папке и повторите запуск.",
		"No se puede acceder a las notas. Cierra las demás instancias de Day on Display, comprueba el acceso a la carpeta e inténtalo de nuevo.")
}

func notesFormatMessage() string {
	return local(
		"This version cannot read the notes format. Open the version that saved them. Your notes are unchanged.",
		"Эта версия не поддерживает формат заметок. Откройте версию, в которой их сохранили. Заметки не изменены.",
		"Esta versión no admite el formato de las notas. Abre la versión que las guardó. Las notas no se han modificado.")
}

func checkNotes(dir string, interactive bool, dialog func(string, uintptr) uintptr) error {
	stop := func(text string) error {
		dialog(text, windows.MB_ICONWARNING|windows.MB_OK)
		return ErrNotesHandled
	}
	unavailable := func() error {
		return stop(notesAccessMessage())
	}
	var previous seal
	_ = readState(filepath.Join(filepath.Dir(dir), profileProof), &previous)
	var held pins
	defer held.close()
	if err := held.directory(dir); err != nil {
		if !os.IsNotExist(err) {
			return unavailable()
		}
		if !previous.HadNotes {
			return nil
		}
	}
	store, err := notestore.OpenExpected(dir, previous.HadNotes)
	if err != nil {
		return unavailable()
	}
	defer store.Close()
	key, err := notestore.ProfileKey(dir)
	if err != nil {
		return unavailable()
	}
	err = store.CheckExtendedTransition(key)
	switch {
	case err == nil:
		// Даже при недоступности резерва исправный список остаётся доступен.
		_ = store.RefreshBackup()
		return nil
	case errors.Is(err, notestore.ErrTooLarge):
		return stop(profileMessage(err).Error())
	case errors.Is(err, notestore.ErrInvalidDocument):
		return stop(notesFormatMessage())
	case !errors.Is(err, notestore.ErrCorrupt):
		return unavailable()
	}
	if !interactive {
		stop(local(
			"Notes need attention. Open Day on Display manually to review recovery options.",
			"Нужно проверить заметки. Откройте Day on Display вручную, чтобы выбрать способ восстановления.",
			"Hay que revisar las notas. Abre Day on Display manualmente para ver las opciones de recuperación."))
		return notesOffline
	}
	plan, err := store.Recovery()
	if errors.Is(err, notestore.ErrTooLarge) {
		return stop(profileMessage(err).Error())
	}
	if errors.Is(err, notestore.ErrInvalidDocument) {
		return stop(local(
			"The notes backup uses an unsupported format. Keep both files and open the version that saved them.",
			"Формат резервной копии заметок не поддерживается. Сохраните оба файла и откройте версию, в которой их создали.",
			"El formato de la copia de las notas no es compatible. Conserva ambos archivos y abre la versión que los guardó."))
	}
	if err != nil {
		return unavailable()
	}
	// Даже при случайном нажатии Enter ничего не заменяем.
	if dialog(recoveryQuestion(plan), windows.MB_YESNO|windows.MB_DEFBUTTON2|windows.MB_ICONWARNING) != notesYes {
		return notesOffline
	}
	_, err = store.Restore(plan, !plan.Available)
	if errors.Is(err, notestore.ErrTooLarge) {
		return stop(profileMessage(err).Error())
	}
	if errors.Is(err, notestore.ErrConflict) {
		return stop(local(
			"The files changed. Restart Day on Display to review the latest data.",
			"Файлы изменились. Запустите Day on Display снова, чтобы проверить актуальные данные.",
			"Los archivos han cambiado. Vuelve a abrir Day on Display para revisar los datos actuales."))
	}
	if err != nil {
		return stop(local(
			"Could not restore the notes. Check free space and folder permissions, then try again.",
			"Не удалось восстановить заметки. Проверьте свободное место и права на папку, затем повторите запуск.",
			"No se pudieron recuperar las notas. Comprueba el espacio libre y los permisos de la carpeta e inténtalo de nuevo."))
	}
	return nil
}

func recoveryQuestion(plan notestore.Recovery) string {
	reason := local("The notes file is damaged.", "Файл заметок повреждён.", "El archivo de notas está dañado.")
	if plan.Missing {
		reason = local("The notes file is missing.", "Файл заметок отсутствует.", "Falta el archivo de notas.")
	}
	reason += "\n\n"
	if plan.ReplaceOriginal {
		reason += local(
			"This will replace the damaged file saved during an earlier recovery.",
			"При восстановлении прежняя копия повреждённого файла будет заменена.",
			"Se sustituirá la copia del archivo dañado guardada en una recuperación anterior.") + "\n\n"
	}
	if !plan.Available {
		return reason + local(
			"No usable backup was found. Keep the damaged files separately and start with an empty list?",
			"Исправной копии нет. Сохранить повреждённые файлы отдельно и начать с пустого списка?",
			"No se encontró una copia válida. ¿Quieres conservar los archivos dañados por separado y empezar con una lista vacía?")
	}
	return reason + fmt.Sprintf(local(
		"Backup dated %s. Total notes: %d, including %d in the trash. Later changes may be lost and deleted notes may reappear. Damaged files will be kept separately. Restore this copy?",
		"Копия от %s. Всего заметок %d, из них в корзине %d. Последние изменения могут потеряться, удалённые заметки могут вернуться. Повреждённые файлы сохранятся отдельно. Восстановить эту копию?",
		"Copia del %s. Total de notas: %d, incluidas %d en la papelera. Puedes perder cambios recientes y recuperar notas eliminadas. Los archivos dañados se conservarán por separado. ¿Quieres restaurar esta copia?"),
		plan.Modified.Local().Format("2006-01-02 15:04"), plan.Count, plan.Trashed)
}
