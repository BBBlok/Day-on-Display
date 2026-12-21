package channel

import (
	"bytes"
	"encoding/binary"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// Системный диалог не загружает CEF и работает даже при повреждённом app.
// Координаты в диалоговых единицах зависят от шрифта Windows.
func removalTemplate() []byte {
	var b bytes.Buffer
	put := func(v any) { binary.Write(&b, binary.LittleEndian, v) }
	str := func(s string) { put(windows.StringToUTF16(s)) }
	const button = "BUTTON"
	const label = "STATIC"
	put(uint32(0x80c808c0)) // Заголовок, системное меню, центрирование, рамка и шрифт диалога
	put(uint32(0))
	put([]uint16{9, 0, 0, 326, 124, 0, 0})
	str(local("Uninstall Day on Display", "Удаление Day on Display", "Desinstalar Day on Display"))
	put(uint16(9))
	str("Segoe UI")
	item := func(id uint16, class string, x, y, w, h uint16, style uint32, text string) {
		for b.Len()%4 != 0 {
			b.WriteByte(0)
		}
		put(uint32(0x50000000) | style)
		put(uint32(0))
		put([]uint16{x, y, w, h, id})
		str(class)
		str(text)
		put(uint16(0))
	}
	item(12, label, 14, 6, 266, 12, 0, local("Uninstall Day on Display", "Удаление Day on Display", "Desinstalar Day on Display"))
	item(10, label, 23, 18, 260, 28, 0, local("The application and its shortcuts will be removed. Your data will be kept for the next installation.", "Мастер удалит программу и её ярлыки. По умолчанию ваши данные сохранятся.", "Se eliminarán la aplicación y sus accesos directos. Por defecto se conservarán tus datos para la próxima instalación."))
	item(13, label, 292, 5, 28, 28, 3, "")
	item(11, button, 23, 47, 280, 16, 0x10003, local("Also delete all local data", "Также удалить все локальные данные", "Eliminar también todos los datos locales"))
	item(14, label, 34, 64, 268, 29, 0, local("Tasks, drafts, profiles from all sessions, settings, logs and cache.", "Задачи, черновики, профили всех сеансов, настройки, журналы и кеш.", "Tareas, borradores, perfiles de todas las sesiones, ajustes, registros y caché."))
	item(15, "msctls_progress32", 23, 54, 280, 10, 0x08, "")
	item(16, label, 0, 94, 326, 1, 0, "")
	item(2, button, 273, 101, 47, 15, 0x10000, local("Cancel", "Отмена", "Cancelar"))
	item(1, button, 218, 101, 52, 15, 0x10001, local("Uninstall", "Удалить", "Desinstalar"))
	return b.Bytes()
}

// В режиме высокой контрастности оставляем системную палитру.
func removalTheme() (dark, system bool) {
	var contrast struct {
		size, flags uint32
		scheme      uintptr
	}
	contrast.size = uint32(unsafe.Sizeof(contrast))
	ok, _, _ := windows.NewLazySystemDLL("user32.dll").NewProc("SystemParametersInfoW").Call(0x42, uintptr(contrast.size), uintptr(unsafe.Pointer(&contrast)), 0)
	if ok == 0 || contrast.flags&1 != 0 {
		return false, true
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`, registry.QUERY_VALUE)
	if err != nil {
		return false, true
	}
	defer key.Close()
	light, _, err := key.GetIntegerValue("AppsUseLightTheme")
	return err == nil && light == 0, false
}

func removalDialog(data string, remove func(bool) error) error {
	user := windows.NewLazySystemDLL("user32.dll")
	dialog := user.NewProc("DialogBoxIndirectParamW")
	end := user.NewProc("EndDialog")
	get := user.NewProc("GetDlgItem")
	show := user.NewProc("ShowWindow")
	set := user.NewProc("SetDlgItemTextW")
	post := user.NewProc("PostMessageW")
	check := user.NewProc("IsDlgButtonChecked")
	send := user.NewProc("SendMessageW")
	gdi := windows.NewLazySystemDLL("gdi32.dll")
	dark, system := removalTheme()
	fg, bg, divider := uintptr(0), uintptr(0xffffff), uintptr(0xdcdcdc)
	if dark {
		fg, bg, divider = 0xffffff, 0x2b2b2b, 0x555555
	}
	var brush, line, bold uintptr
	defer func() {
		for _, obj := range []uintptr{brush, line, bold} {
			if obj != 0 {
				gdi.NewProc("DeleteObject").Call(obj)
			}
		}
	}()
	result := make(chan error, 1)
	var busy, finished, purge bool
	var failure error
	const completed = 0x8001
	proc := windows.NewCallback(func(hwnd, msg, w, l uintptr) uintptr {
		visible := func(id, cmd uintptr) { child, _, _ := get.Call(hwnd, id); show.Call(child, cmd) }
		text := func(id uintptr, s string) { set.Call(hwnd, id, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s)))) }
		switch msg {
		case 0x110: // WM_INITDIALOG
			child := func(id uintptr) uintptr { v, _, _ := get.Call(hwnd, id); return v }
			visible(15, 0)
			// Берём значок из самого EXE. Папка app может быть уже удалена.
			module, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
			dpi := uintptr(96)
			if getDPI := user.NewProc("GetDpiForWindow"); getDPI.Find() == nil {
				dpi, _, _ = getDPI.Call(hwnd)
			}
			for _, size := range []uintptr{16, 44} {
				px := size * dpi / 96
				icon, _, _ := user.NewProc("LoadImageW").Call(module, 1, 1, px, px, 0x8000)
				if size == 16 {
					send.Call(hwnd, 0x80, 0, icon)
				} else {
					send.Call(child(13), 0x170, icon, 0)
				}
			}
			// Наследуем метрики шрифта диалога, меняем только насыщенность.
			font, _, _ := send.Call(child(12), 0x31, 0, 0)
			var lf struct {
				height, width, escapement, orientation, weight int32
				attrs                                          [8]byte
				face                                           [32]uint16
			}
			if n, _, _ := gdi.NewProc("GetObjectW").Call(font, unsafe.Sizeof(lf), uintptr(unsafe.Pointer(&lf))); n != 0 {
				lf.weight = 700
				bold, _, _ = gdi.NewProc("CreateFontIndirectW").Call(uintptr(unsafe.Pointer(&lf)))
				if bold != 0 {
					send.Call(child(12), 0x30, bold, 1)
				}
			}
			if !system {
				line, _, _ = gdi.NewProc("CreateSolidBrush").Call(divider)
				brush, _, _ = gdi.NewProc("CreateSolidBrush").Call(bg)
			}
			if dark {
				enabled := uint32(1)
				attr := windows.NewLazySystemDLL("dwmapi.dll").NewProc("DwmSetWindowAttribute")
				if hr, _, _ := attr.Call(hwnd, 20, uintptr(unsafe.Pointer(&enabled)), 4); int32(hr) < 0 {
					attr.Call(hwnd, 19, uintptr(unsafe.Pointer(&enabled)), 4)
				}
				theme := windows.NewLazySystemDLL("uxtheme.dll").NewProc("SetWindowTheme")
				// Тема Explorer рисует чёрный текст флажка поверх тёмного фона.
				empty := windows.StringToUTF16Ptr("")
				theme.Call(child(11), uintptr(unsafe.Pointer(empty)), uintptr(unsafe.Pointer(empty)))
				for _, id := range []uintptr{1, 2, 15} {
					theme.Call(child(id), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("DarkMode_Explorer"))), 0)
				}
			}
			return 1
		case 0x136, 0x138, 0x135: // Фон диалога, надписей и флажка
			if msg == 0x138 && line != 0 {
				if id, _, _ := user.NewProc("GetDlgCtrlID").Call(l); id == 16 {
					return line
				}
			}
			if brush != 0 {
				gdi.NewProc("SetTextColor").Call(w, fg)
				gdi.NewProc("SetBkColor").Call(w, bg)
				return brush
			}
		case 0x10, 0x111: // WM_CLOSE, WM_COMMAND
			if busy {
				return 1
			}
			if msg == 0x10 || uint16(w) == 2 || finished {
				end.Call(hwnd, 0)
				return 1
			}
			if uint16(w) != 1 {
				return 0
			}
			state, _, _ := check.Call(hwnd, 11)
			purge = state == 1
			if purge {
				warning := local("Permanently delete all data in this folder, including all old and new profiles, sessions, tasks and files? This cannot be undone.", "Безвозвратно удалить все данные в этой папке, включая все старые и новые профили, сеансы, задачи и файлы? Отменить это действие нельзя.", "¿Eliminar definitivamente todos los datos de esta carpeta, incluidos todos los perfiles antiguos y actuales, sesiones, tareas y archivos? Esta acción es irreversible.") + "\n\n" + data
				answer, _, _ := user.NewProc("MessageBoxW").Call(hwnd, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(warning))), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Day on Display"))), 0x134)
				if answer != 6 {
					return 1
				}
			}
			busy = true
			for _, id := range []uintptr{1, 2, 11, 14} {
				visible(id, 0)
			}
			visible(15, 5)
			bar, _, _ := get.Call(hwnd, 15)
			send.Call(bar, 0x40a, 1, 30)
			text(10, local("Uninstalling Day on Display…", "Удаляем Day on Display…", "Desinstalando Day on Display…"))
			go func(all bool) { result <- remove(all); post.Call(hwnd, completed, 0, 0) }(purge)
			return 1
		case completed:
			if !busy {
				return 0
			}
			select {
			case failure = <-result:
			default:
				return 0
			}
			busy = false
			finished = true
			note := local("Day on Display was uninstalled. Your data was kept.", "Программа удалена. Ваши данные сохранены.", "Day on Display se ha desinstalado. Se conservaron tus datos.")
			if purge {
				note = local("Day on Display and its local data were removed.", "Day on Display и локальные данные удалены.", "Se eliminaron Day on Display y sus datos locales.")
			}
			if failure != nil {
				note = local("Uninstall incomplete. Close the app and try again.", "Удаление не завершено. Закройте приложение и повторите попытку.", "Desinstalación incompleta. Cierra la aplicación e inténtalo de nuevo.")
			}
			visible(15, 0)
			heading := local("Uninstall complete", "Удаление завершено", "Desinstalación completada")
			if failure != nil {
				heading = local("Uninstall failed", "Ошибка удаления", "Error de desinstalación")
			}
			text(12, heading)
			text(10, note)
			text(2, local("Close", "Закрыть", "Cerrar"))
			visible(2, 5)
			child, _, _ := get.Call(hwnd, 2)
			user.NewProc("SetFocus").Call(child)
			return 1
		}
		return 0
	})
	// Регистрируем класс полосы хода до создания дочерних окон.
	init := [2]uint32{8, 0x20}
	windows.NewLazySystemDLL("comctl32.dll").NewProc("InitCommonControlsEx").Call(uintptr(unsafe.Pointer(&init)))
	template := removalTemplate()
	r, _, err := dialog.Call(0, uintptr(unsafe.Pointer(&template[0])), 0, proc, 0)
	runtime.KeepAlive(template)
	if r == ^uintptr(0) {
		message(local("Could not open the uninstaller.", "Не удалось открыть окно удаления.", "No se pudo abrir el desinstalador."), 16)
		return err
	}
	return failure
}
