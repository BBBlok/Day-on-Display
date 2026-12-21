package main

import (
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	wmKeyDown         = 0x0100
	wmSetFont         = 0x0030
	emGetSel          = 0x00B0
	emSetSel          = 0x00B1
	emLineScroll      = 0x00B6
	emGetLineCount    = 0x00BA
	emGetFirstVisible = 0x00CE
)

var (
	sendControlMessage = user32.NewProc("SendMessageW")
	focusControl       = user32.NewProc("SetFocus")
	dialogMessage      = user32.NewProc("IsDialogMessageW")
	controlScrollInfo  = user32.NewProc("GetScrollInfo")
	stockControlFont   = controlGDI.NewProc("GetStockObject")
)

type controlDiagnostics struct {
	status, title, journal, copyButton uintptr
	first, last                        uint64
}

func emptyJournalText() string {
	return windowsText("Записей пока нет", "No entries yet", "Aún no hay entradas")
}

func (controls *desktopControls) createDiagnostics() error {
	diagnostics := &controls.diagnostics
	font, _, _ := stockControlFont.Call(17) // DEFAULT_GUI_FONT
	for _, child := range []struct {
		handle         *uintptr
		class, title   string
		exStyle, style uintptr
	}{
		{&diagnostics.status, "STATIC", windowsText("Открываю панель управления…", "Opening control panel…", "Abriendo el panel de control…"), 0, 0},
		{&diagnostics.title, "STATIC", windowsText("Журнал событий", "Event log", "Registro"), 0, 0},
		// Многострочное поле только для чтения, с выделением и вертикальной прокруткой.
		{&diagnostics.journal, "EDIT", emptyJournalText(), 0x0200, 0x00210844},
		{&diagnostics.copyButton, "BUTTON", windowsText("Копировать журнал", "Copy log", "Copiar registro"), 0, 0x00010000},
	} {
		class, title := windows.StringToUTF16Ptr(child.class), windows.StringToUTF16Ptr(child.title)
		handle, _, err := createWindowEx.Call(child.exStyle, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)),
			0x50000000|child.style, 0, 0, 0, 0, controls.window, 0, uintptr(controls.instance), 0)
		if handle == 0 {
			return fmt.Errorf("создать элемент диагностики панели %s: %w", child.class, err)
		}
		*child.handle = handle
		sendControlMessage.Call(handle, wmSetFont, font, 0)
	}
	controls.layoutDiagnostics()
	return nil
}

func (controls *desktopControls) layoutDiagnostics() {
	diagnostics := &controls.diagnostics
	if diagnostics.journal == 0 || controls.ready {
		return
	}
	var bounds rectangle
	getClientRect.Call(controls.window, uintptr(unsafe.Pointer(&bounds)))
	dpi := controlDPI(controls.window)
	scaled := func(size uintptr) uintptr { return scaleControl(size, dpi) }
	margin := scaled(16)
	width := uintptr(max(int(bounds.Right)-2*int(margin), 0))
	buttonWidth := min(scaled(146), width)
	journalTop := scaled(88)
	journalHeight := uintptr(max(int(bounds.Bottom)-int(journalTop+margin), 0))
	const move = 0x0014 // SWP_NOZORDER | SWP_NOACTIVATE
	setWindowPos.Call(diagnostics.status, 0, margin, margin, width, scaled(36), move)
	setWindowPos.Call(diagnostics.title, 0, margin, scaled(65), width-buttonWidth, scaled(20), move)
	setWindowPos.Call(diagnostics.copyButton, 0, margin+width-buttonWidth, scaled(58), buttonWidth, scaled(26), move)
	setWindowPos.Call(diagnostics.journal, 0, margin, journalTop, width, journalHeight, move)
}

func (controls *desktopControls) setDiagnosticStatus(status string) {
	setWindowText.Call(controls.diagnostics.status, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(status))))
}

func (controls *desktopControls) showDiagnostics(visible bool) {
	diagnostics := &controls.diagnostics
	display := uintptr(0) // SW_HIDE
	if visible {
		controls.layoutDiagnostics()
		display = 4 // SW_SHOWNOACTIVATE
	}
	for _, child := range []uintptr{diagnostics.status, diagnostics.title, diagnostics.journal, diagnostics.copyButton} {
		showControlWindow.Call(child, display)
	}
}

func (controls *desktopControls) renderDiagnostics() {
	diagnostics := &controls.diagnostics
	first, pending := sessionJournal.read(diagnostics.last, 1)
	if first == diagnostics.first && len(pending) == 0 {
		return
	}
	first, records := sessionJournal.read(0, journalCapacity)
	text := formatJournal(records, ^uint64(0))
	if text == "" {
		text = emptyJournalText()
	}
	field := diagnostics.journal
	top, _, _ := sendControlMessage.Call(field, emGetFirstVisible, 0, 0)
	var start, end uint32
	sendControlMessage.Call(field, emGetSel, uintptr(unsafe.Pointer(&start)), uintptr(unsafe.Pointer(&end)))
	scroll := struct {
		size, mask              uint32
		minimum, maximum        int32
		page                    uint32
		position, trackPosition int32
	}{size: 28, mask: 7} // SIF_RANGE | SIF_PAGE | SIF_POS
	controlScrollInfo.Call(field, 1, uintptr(unsafe.Pointer(&scroll))) // SB_VERT
	follow := start == end && scroll.position+int32(scroll.page) >= scroll.maximum
	text = strings.ReplaceAll(text, "\x00", "�")
	setWindowText.Call(field, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))))
	if follow {
		top, _, _ = sendControlMessage.Call(field, emGetLineCount, 0, 0)
	} else if first == diagnostics.first {
		sendControlMessage.Call(field, emSetSel, uintptr(start), uintptr(end))
	}
	current, _, _ := sendControlMessage.Call(field, emGetFirstVisible, 0, 0)
	sendControlMessage.Call(field, emLineScroll, 0, top-current)
	diagnostics.first = first
	if len(records) != 0 {
		diagnostics.last = records[len(records)-1].Sequence
	}
}

func (controls *desktopControls) copyDiagnostics() {
	text := sessionJournal.text(^uint64(0))
	if text == "" {
		return
	}
	label := windowsText("Журнал скопирован", "Log copied", "Registro copiado")
	if !copyJournal(controls.window, text) {
		label = windowsText("Не удалось скопировать", "Copy failed", "Error al copiar")
	}
	setWindowText.Call(controls.diagnostics.copyButton, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(label))))
}

func dispatchDesktopMessage(message *windowMessage) {
	address := uintptr(unsafe.Pointer(message))
	if message.Message == wmKeyDown && (message.WParam == 9 || message.WParam == 13) {
		parent, _, _ := getParent.Call(message.Window)
		if value, ok := controlWindows.Load(parent); ok {
			controls := value.(*desktopControls)
			if !controls.ready && (message.Window == controls.diagnostics.journal || message.Window == controls.diagnostics.copyButton) {
				if handled, _, _ := dialogMessage.Call(parent, address); handled != 0 {
					return
				}
			}
		}
	}
	translateMessage.Call(address)
	dispatchMessage.Call(address)
}
