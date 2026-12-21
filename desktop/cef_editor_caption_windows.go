package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	captionWindowStyle = 0x00C00000 // WS_CAPTION

	captionHTTitle    = 2
	captionHTMin      = 8
	captionHTMax      = 9
	captionHTTop      = 12
	captionHTTopLeft  = 13
	captionHTTopRight = 14
	captionHTClose    = 20

	captionSysCommand = 0x0112
	captionSCMove     = 0xF010
	captionSCMin      = 0xF020
	captionSCMax      = 0xF030
	captionSCClose    = 0xF060
	captionSCMenu     = 0xF100
	captionSCRestore  = 0xF120

	captionNCThemeCaption = 0x00AE // WM_NCUAHDRAWCAPTION
	captionNCThemeFrame   = 0x00AF // WM_NCUAHDRAWFRAME
)

var (
	captionBeginPaint = user32.NewProc("BeginPaint")
	captionEndPaint   = user32.NewProc("EndPaint")
	captionDrawText   = user32.NewProc("DrawTextW")
	captionInvalidate = user32.NewProc("InvalidateRect")
	captionCapture    = user32.NewProc("SetCapture")
	captionRelease    = user32.NewProc("ReleaseCapture")
	captionTrack      = user32.NewProc("TrackMouseEvent")
	captionSystemMenu = user32.NewProc("GetSystemMenu")
	captionEnableMenu = user32.NewProc("EnableMenuItem")
	captionIsZoomed   = user32.NewProc("IsZoomed")
	captionToScreen   = user32.NewProc("ClientToScreen")
	captionSetBkMode  = controlGDI.NewProc("SetBkMode")
	captionSelect     = controlGDI.NewProc("SelectObject")
	captionStock      = controlGDI.NewProc("GetStockObject")
	captionRoundRect  = controlGDI.NewProc("RoundRect")
	captionCreateFont = controlGDI.NewProc("CreateFontW")
	captionCreatePen  = controlGDI.NewProc("CreatePen")
	captionMove       = controlGDI.NewProc("MoveToEx")
	captionLine       = controlGDI.NewProc("LineTo")
	captionGetColor   = user32.NewProc("GetSysColor")
	captionSystemInfo = user32.NewProc("SystemParametersInfoW")
)

type editorCaption struct {
	title      *uint16
	font       uintptr
	fontDPI    uintptr
	slotBounds rectangle
	hover      uintptr
	pressed    uintptr
	topResize  int32
}

type editorCaptionLayout struct {
	client, bar, grip, controls rectangle
	buttons                     [3]rectangle
	dpi                         uintptr
}

func newEditorCaptionLayout(client rectangle, dpi uintptr) editorCaptionLayout {
	layout := editorCaptionLayout{client: client, dpi: dpi, bar: rectangle{
		Right: client.Right, Bottom: min(client.Bottom, int32(scaleControl(44, dpi))),
	}}
	inset, gap := layout.scale(8), layout.scale(6)
	button := min(layout.scale(42), max(0, (layout.bar.Right-2*inset)/4))
	end := layout.bar.Right - inset
	layout.controls = rectangle{end - 3*button, gap, end, layout.bar.Bottom - gap - 1}
	layout.grip = rectangle{inset, gap, layout.controls.Left - gap, layout.controls.Bottom}
	for i := range layout.buttons {
		left := layout.controls.Left + int32(i)*button
		layout.buttons[i] = rectangle{left, layout.controls.Top, left + button, layout.controls.Bottom}
	}
	return layout
}

func (layout editorCaptionLayout) scale(dip uintptr) int32 {
	return int32(scaleControl(dip, layout.dpi))
}

func (editor *cefEditorWindow) captionLayout() editorCaptionLayout {
	var client rectangle
	getClientRect.Call(editor.handle, uintptr(unsafe.Pointer(&client)))
	return newEditorCaptionLayout(client, controlDPI(editor.handle))
}

func captionContains(bounds rectangle, at point) bool {
	return at.X >= bounds.Left && at.X < bounds.Right && at.Y >= bounds.Top && at.Y < bounds.Bottom
}

func (layout editorCaptionLayout) hit(at point) uintptr {
	codes := [...]uintptr{captionHTMin, captionHTMax, captionHTClose}
	for index, bounds := range layout.buttons {
		if captionContains(bounds, at) {
			return codes[index]
		}
	}
	if captionContains(layout.grip, at) {
		return captionHTTitle
	}
	return 1 // HTCLIENT
}

func captionPoint(value uintptr) point {
	return point{int32(int16(value)), int32(int16(value >> 16))}
}

func captionIsButton(hit uintptr) bool {
	return hit == captionHTMin || hit == captionHTMax || hit == captionHTClose
}

func (editor *cefEditorWindow) captionHit(screenPoint uintptr) uintptr {
	at := captionPoint(screenPoint)
	screenToClient.Call(editor.handle, uintptr(unsafe.Pointer(&at)))
	return editor.captionLayout().hit(at)
}

func (editor *cefEditorWindow) invalidateCaption() {
	band := editor.captionLayout().bar
	captionInvalidate.Call(editor.handle, uintptr(unsafe.Pointer(&band)), 0)
}

func (editor *cefEditorWindow) setCaptionHover(hit uintptr) {
	if !captionIsButton(hit) {
		hit = 0
	}
	if editor.caption.hover == hit {
		return
	}
	editor.caption.hover = hit
	editor.invalidateCaption()
}

func (editor *cefEditorWindow) captionMessage(message, wParam, lParam uintptr) (uintptr, bool) {
	switch message {
	case 0x000F: // WM_PAINT
		editor.paintCaption()
		return 0, true
	case 0x0318: // WM_PRINTCLIENT
		layout := editor.captionLayout()
		editor.eraseBackground(editor.handle, wParam, layout.bar.Bottom)
		editor.drawCaption(wParam, layout)
		return 0, true
	case 0x0085, captionNCThemeCaption, captionNCThemeFrame: // WM_NCPAINT и отрисовка системной темы
		// При нажатии на шапку Windows может нарисовать рамку поверх нашего верхнего края.
		return 0, true
	case 0x0086: // WM_NCACTIVATE
		if minimized, _, _ := isIconic.Call(editor.handle); minimized == 0 {
			// Сохраняем активацию окна, запрещая DefWindowProc рисовать рамку.
			result, _, _ := defWindowProc.Call(editor.handle, message, wParam, ^uintptr(0))
			return result, true
		}
	case 0x0083: // WM_NCCALCSIZE
		// Стандартная рамка оставляла над шапкой видимый отступ.
		// Боковые границы и отступ максимизированного окна рассчитывает Windows.
		if lParam != 0 {
			client := (*rectangle)(unsafe.Pointer(lParam))
			top := client.Top
			result, _, _ := defWindowProc.Call(editor.handle, message, wParam, lParam)
			if zoomed, _, _ := captionIsZoomed.Call(editor.handle); zoomed == 0 {
				editor.caption.topResize = max(0, client.Top-top)
				client.Top = top
			} else {
				editor.caption.topResize = 0
			}
			return result, true
		}
	case 0x0084: // WM_NCHITTEST
		result, _, _ := defWindowProc.Call(editor.handle, message, wParam, lParam)
		if top := editor.caption.topResize; top > 0 {
			at := captionPoint(lParam)
			screenToClient.Call(editor.handle, uintptr(unsafe.Pointer(&at)))
			if at.Y >= 0 && at.Y < top {
				switch {
				case at.X < top:
					return captionHTTopLeft, true
				case at.X >= editor.captionLayout().client.Right-top:
					return captionHTTopRight, true
				default:
					return captionHTTop, true
				}
			}
		}
		if result != 1 { // Windows сохраняет приоритет зон изменения размера.
			return result, true
		}
		return editor.captionHit(lParam), true
	case 0x00A0: // WM_NCMOUSEMOVE
		editor.setCaptionHover(wParam)
		if captionIsButton(wParam) {
			event := struct {
				size, flags uint32
				window      uintptr
				timeout     uint32
			}{flags: 0x12, window: editor.handle} // TME_NONCLIENT | TME_LEAVE
			event.size = uint32(unsafe.Sizeof(event))
			captionTrack.Call(uintptr(unsafe.Pointer(&event)))
		}
	case 0x02A2: // WM_NCMOUSELEAVE
		editor.setCaptionHover(0)
	case 0x00A1, 0x00A3: // WM_NCLBUTTONDOWN, WM_NCLBUTTONDBLCLK
		if captionIsButton(wParam) {
			editor.caption.pressed = wParam
			editor.setCaptionHover(wParam)
			captionCapture.Call(editor.handle)
			editor.invalidateCaption()
			return 0, true
		}
		if wParam == captionHTTitle {
			if message == 0x00A3 {
				editor.captionCommand(captionHTMax)
				return 0, true
			}
			// Запускаем системное перетаскивание без отрисовки шапки из WM_NCLBUTTONDOWN.
			result, _, _ := defWindowProc.Call(editor.handle, captionSysCommand, captionSCMove|captionHTTitle, lParam)
			return result, true
		}
	case 0x0200: // WM_MOUSEMOVE во время захвата кнопкой
		if editor.caption.pressed != 0 {
			editor.setCaptionHover(editor.captionLayout().hit(captionPoint(lParam)))
		}
	case 0x0202, 0x00A2: // WM_LBUTTONUP, WM_NCLBUTTONUP
		if pressed := editor.caption.pressed; pressed != 0 {
			hit := editor.captionLayout().hit(captionPoint(lParam))
			if message == 0x00A2 {
				hit = editor.captionHit(lParam)
			}
			editor.caption.pressed = 0
			captionRelease.Call()
			editor.setCaptionHover(hit)
			editor.invalidateCaption()
			if pressed == hit {
				editor.captionCommand(hit)
			}
			return 0, true
		}
	case 0x0215: // WM_CAPTURECHANGED
		if editor.caption.pressed != 0 {
			editor.caption.pressed = 0
			editor.setCaptionHover(0)
			editor.invalidateCaption()
		}
	case 0x001F: // WM_CANCELMODE
		if editor.caption.pressed != 0 {
			editor.caption.pressed = 0
			captionRelease.Call()
			editor.setCaptionHover(0)
			editor.invalidateCaption()
		}
	case 0x00A5: // WM_NCRBUTTONUP
		if wParam == captionHTTitle {
			editor.showCaptionMenu(captionPoint(lParam))
			return 0, true
		}
	case captionSysCommand:
		if wParam&0xFFF0 == captionSCMenu && lParam == ' ' {
			at := point{X: editor.captionLayout().grip.Left, Y: editor.captionLayout().bar.Bottom}
			captionToScreen.Call(editor.handle, uintptr(unsafe.Pointer(&at)))
			editor.showCaptionMenu(at)
			return 0, true
		}
	case 0x0015, 0x001A: // Цвета и системные настройки.
		editor.invalidateCaption()
	}
	return 0, false
}

func (editor *cefEditorWindow) captionCommand(hit uintptr) {
	var command uintptr
	switch hit {
	case captionHTMin:
		command = captionSCMin
	case captionHTMax:
		command = captionSCMax
		if maximized, _, _ := captionIsZoomed.Call(editor.handle); maximized != 0 {
			command = captionSCRestore
		}
	case captionHTClose:
		command = captionSCClose
	}
	if command != 0 {
		postMessage.Call(editor.handle, captionSysCommand, command, 0)
	}
}

func (editor *cefEditorWindow) showCaptionMenu(at point) {
	menu, _, _ := captionSystemMenu.Call(editor.handle, 0)
	if menu == 0 {
		return
	}
	maximized, _, _ := captionIsZoomed.Call(editor.handle)
	var normalOnly, restoreOnly uintptr = 0, 3
	if maximized != 0 {
		normalOnly, restoreOnly = 3, 0
	}
	captionEnableMenu.Call(menu, 0xF000, normalOnly) // SC_SIZE
	captionEnableMenu.Call(menu, captionSCMove, normalOnly)
	captionEnableMenu.Call(menu, captionSCMax, normalOnly)
	captionEnableMenu.Call(menu, captionSCRestore, restoreOnly)
	selected, _, _ := trackPopupMenu.Call(menu, 0x0102, uintptr(at.X), uintptr(at.Y), 0, editor.handle, 0)
	if selected != 0 {
		postMessage.Call(editor.handle, captionSysCommand, selected, 0)
	}
}

func packCaptionPoint(at point) uintptr {
	return uintptr(uint16(at.X)) | uintptr(uint16(at.Y))<<16
}

func (editor *cefEditorWindow) testCaptionButton(at point, want uintptr) bool {
	screen := at
	captionToScreen.Call(editor.handle, uintptr(unsafe.Pointer(&screen)))
	hit, _, _ := sendControlMessage.Call(editor.handle, 0x0084, 0, packCaptionPoint(screen)) // WM_NCHITTEST
	if hit != want {
		return false
	}
	sendControlMessage.Call(editor.handle, 0x00A1, hit, packCaptionPoint(screen)) // WM_NCLBUTTONDOWN
	sendControlMessage.Call(editor.handle, 0x0202, 0, packCaptionPoint(at))       // WM_LBUTTONUP
	return true
}

func captionCenter(bounds rectangle) point {
	return point{(bounds.Left + bounds.Right) / 2, (bounds.Top + bounds.Bottom) / 2}
}

func (editor *cefEditorWindow) verifyCaption(ctx context.Context) error {
	style, _, _ := getWindowStyle.Call(editor.handle, ^uintptr(15))
	if style&captionWindowStyle != 0 {
		return errors.New("Windows оставила системную шапку редактора")
	}
	for _, dpi := range []uintptr{96, 144, 192} {
		client := rectangle{Right: int32(scaleControl(440, dpi)), Bottom: int32(scaleControl(480, dpi))}
		layout := newEditorCaptionLayout(client, dpi)
		if layout.hit(captionCenter(layout.grip)) != captionHTTitle ||
			layout.hit(point{layout.grip.Left, layout.bar.Bottom}) != 1 {
			return fmt.Errorf("граница перетаскивания при DPI %d", dpi)
		}
		for i, hit := range [...]uintptr{captionHTMin, captionHTMax, captionHTClose} {
			if layout.hit(captionCenter(layout.buttons[i])) != hit {
				return fmt.Errorf("кнопка шапки %d при DPI %d", i, dpi)
			}
		}
	}
	layout := editor.captionLayout()
	if err := editor.verifyCaptionEdge(); err != nil {
		return err
	}
	origin := point{}
	captionToScreen.Call(editor.slot, uintptr(unsafe.Pointer(&origin)))
	screenToClient.Call(editor.handle, uintptr(unsafe.Pointer(&origin)))
	if origin.Y != layout.bar.Bottom || editor.bounds.Bottom != layout.client.Bottom-layout.bar.Bottom {
		return errors.New("CEF занимает область шапки или обрезан снизу")
	}
	var cloak uint32 = 1
	if hr, _, _ := dwmSetAttribute.Call(editor.handle, 13, uintptr(unsafe.Pointer(&cloak)), 4); int32(hr) < 0 {
		return errors.New("не удалось скрыть тестовое окно для проверки максимизации")
	}
	defer func() {
		cloak = 0
		dwmSetAttribute.Call(editor.handle, 13, uintptr(unsafe.Pointer(&cloak)), 4)
	}()
	for _, want := range []bool{true, false} {
		if !editor.testCaptionButton(captionCenter(editor.captionLayout().buttons[1]), captionHTMax) {
			return errors.New("не подтверждена кнопка разворачивания шапки")
		}
		changed := func() bool {
			zoomed, _, _ := captionIsZoomed.Call(editor.handle)
			return (zoomed != 0) == want
		}
		pumpDesktopMessages(ctx, func() {}, time.Now().Add(3*time.Second), changed)
		if !changed() {
			return errors.New("кнопка шапки не развернула или не восстановила окно")
		}
	}
	if err := editor.verifyCaptionEdge(); err != nil {
		return err
	}
	log.Print("Шапка редактора: геометрия при 96/144/192 DPI, контейнер CEF, разворачивание и восстановление подтверждены")
	return nil
}

func (editor *cefEditorWindow) verifyCaptionEdge() error {
	var outer rectangle
	var origin point
	getWindowRect.Call(editor.handle, uintptr(unsafe.Pointer(&outer)))
	captionToScreen.Call(editor.handle, uintptr(unsafe.Pointer(&origin)))
	if origin.Y != outer.Top || editor.caption.topResize <= 0 {
		return fmt.Errorf("верхний край окна: HWND=%d, клиент=%d, resize=%d", outer.Top, origin.Y, editor.caption.topResize)
	}
	width := editor.captionLayout().client.Right
	for _, item := range []struct {
		x    int32
		want uintptr
	}{{1, captionHTTopLeft}, {width / 2, captionHTTop}, {width - 2, captionHTTopRight}} {
		where := packCaptionPoint(point{origin.X + item.x, origin.Y + 1})
		hit, _, _ := sendControlMessage.Call(editor.handle, 0x0084, 0, where)
		if hit != item.want {
			return fmt.Errorf("изменение размера по верхнему краю: x=%d, hit=%d", item.x, hit)
		}
	}
	log.Print("Верхняя кромка редактора без отступа, верхний resize и оба угла подтверждены")
	return nil
}

func (editor *cefEditorWindow) eraseBackground(hwnd, dc uintptr, top int32) {
	var bounds rectangle
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&bounds)))
	bounds.Top = min(top, bounds.Bottom)
	brush := editor.brushes[0]
	if editor.appearance.Light {
		brush = editor.brushes[1]
	}
	cefEditorFillRect.Call(dc, uintptr(unsafe.Pointer(&bounds)), brush)
}

func (caption *editorCaption) close() {
	if caption.font != 0 {
		deleteGDIObject.Call(caption.font)
	}
}

func (caption *editorCaption) fontFor(layout editorCaptionLayout) uintptr {
	if caption.fontDPI != layout.dpi {
		caption.close()
		name := windows.StringToUTF16Ptr("Segoe UI")
		caption.font, _, _ = captionCreateFont.Call(uintptr(-layout.scale(13)), 0, 0, 0, 600, 0, 0, 0,
			1, 0, 0, 5, 0, uintptr(unsafe.Pointer(name)))
		caption.fontDPI = layout.dpi
	}
	return caption.font
}

func captionRGB(rgb uintptr) uintptr {
	return rgb&0x00ff00 | (rgb&0xff)<<16 | (rgb>>16)&0xff
}

type editorCaptionPalette struct {
	background, grip, controls, line, text, marks, hover, down, close, closeDown, closeText uintptr
}

func captionColors(light bool) editorCaptionPalette {
	palette := editorCaptionPalette{0x10161B, 0x26383E, 0x1D272F, 0x405556, 0xE9EFEF, 0xA9B8BF, 0x30444A, 0x435E60, 0xAD3C47, 0x8D2B35, 0xFFFFFF}
	if light {
		palette = editorCaptionPalette{0xE8EEEC, 0xDBEAE4, 0xF5F8F6, 0xBACBC3, 0x253B40, 0x5C7176, 0xD5E4DF, 0xBFD4CA, 0xAD3C47, 0x8D2B35, 0xFFFFFF}
	}
	hc := struct {
		size, flags uint32
		scheme      *uint16
	}{}
	hc.size = uint32(unsafe.Sizeof(hc))
	if ok, _, _ := captionSystemInfo.Call(0x0042, uintptr(hc.size), uintptr(unsafe.Pointer(&hc)), 0); ok != 0 && hc.flags&1 != 0 {
		window, _, _ := captionGetColor.Call(5)
		text, _, _ := captionGetColor.Call(8)
		button, _, _ := captionGetColor.Call(15)
		highlight, _, _ := captionGetColor.Call(13)
		highlightText, _, _ := captionGetColor.Call(14)
		return editorCaptionPalette{window, button, button, text, text, text, highlight, highlight, highlight, highlight, highlightText}
	}
	return editorCaptionPalette{
		captionRGB(palette.background), captionRGB(palette.grip), captionRGB(palette.controls), captionRGB(palette.line),
		captionRGB(palette.text), captionRGB(palette.marks), captionRGB(palette.hover), captionRGB(palette.down),
		captionRGB(palette.close), captionRGB(palette.closeDown), captionRGB(palette.closeText),
	}
}

func captionFill(dc uintptr, bounds rectangle, color uintptr) {
	brush, _, _ := createSolidBrush.Call(color)
	cefEditorFillRect.Call(dc, uintptr(unsafe.Pointer(&bounds)), brush)
	deleteGDIObject.Call(brush)
}

func captionRounded(dc uintptr, bounds rectangle, radius int32, color uintptr) {
	brush, _, _ := createSolidBrush.Call(color)
	nullPen, _, _ := captionStock.Call(8) // NULL_PEN
	oldBrush, _, _ := captionSelect.Call(dc, brush)
	oldPen, _, _ := captionSelect.Call(dc, nullPen)
	captionRoundRect.Call(dc, uintptr(bounds.Left), uintptr(bounds.Top), uintptr(bounds.Right), uintptr(bounds.Bottom), uintptr(radius), uintptr(radius))
	captionSelect.Call(dc, oldPen)
	captionSelect.Call(dc, oldBrush)
	deleteGDIObject.Call(brush)
}

func (editor *cefEditorWindow) paintCaption() {
	paint := struct {
		dc                 uintptr
		erase              int32
		rect               rectangle
		restore, increment int32
		reserved           [32]byte
	}{}
	dc, _, _ := captionBeginPaint.Call(editor.handle, uintptr(unsafe.Pointer(&paint)))
	defer captionEndPaint.Call(editor.handle, uintptr(unsafe.Pointer(&paint)))
	layout := editor.captionLayout()
	if dc != 0 && paint.rect.Top < layout.bar.Bottom {
		editor.drawCaption(dc, layout)
	}
}

func (editor *cefEditorWindow) drawCaption(dc uintptr, layout editorCaptionLayout) {
	if layout.grip.Right <= layout.grip.Left {
		return
	}
	colors := captionColors(editor.appearance.Light)
	captionFill(dc, layout.bar, colors.background)
	captionRounded(dc, layout.grip, layout.scale(16), colors.grip)
	captionRounded(dc, layout.controls, layout.scale(16), colors.controls)
	line := layout.bar
	line.Top = line.Bottom - 1
	captionFill(dc, line, colors.line)
	x, y := (layout.grip.Left+layout.grip.Right)/2, (layout.grip.Top+layout.grip.Bottom)/2
	half, gap, stroke := layout.scale(6), layout.scale(2), layout.scale(1)
	captionFill(dc, rectangle{x - half, y - gap, x + half, y - gap + stroke}, colors.marks)
	captionFill(dc, rectangle{x - half, y + gap, x + half, y + gap + stroke}, colors.marks)
	if editor.caption.title != nil {
		titleBox := rectangle{layout.grip.Left + layout.scale(12), layout.grip.Top, x - half - layout.scale(10), layout.grip.Bottom}
		if titleBox.Right > titleBox.Left {
			oldFont, _, _ := captionSelect.Call(dc, editor.caption.fontFor(layout))
			captionSetBkMode.Call(dc, 1) // TRANSPARENT
			setTextColor.Call(dc, colors.text)
			captionDrawText.Call(dc, uintptr(unsafe.Pointer(editor.caption.title)), ^uintptr(0),
				uintptr(unsafe.Pointer(&titleBox)), 0x8824) // END_ELLIPSIS | NOPREFIX | SINGLELINE | VCENTER
			captionSelect.Call(dc, oldFont)
		}
	}
	codes := [...]uintptr{captionHTMin, captionHTMax, captionHTClose}
	for i, button := range layout.buttons {
		code, foreground := codes[i], colors.text
		if editor.caption.hover == code {
			hover := colors.hover
			if code == captionHTClose {
				hover, foreground = colors.close, colors.closeText
			}
			if editor.caption.pressed == code {
				hover = colors.down
				if code == captionHTClose {
					hover = colors.closeDown
				}
			}
			captionRounded(dc, button, layout.scale(12), hover)
		}
		editor.paintCaptionGlyph(dc, layout, code, button, foreground)
	}
}

func (editor *cefEditorWindow) paintCaptionGlyph(dc uintptr, layout editorCaptionLayout, code uintptr, box rectangle, color uintptr) {
	x, y := (box.Left+box.Right)/2, (box.Top+box.Bottom)/2
	half, stroke := layout.scale(5), layout.scale(1)
	path := func(points ...point) {
		captionMove.Call(dc, uintptr(points[0].X), uintptr(points[0].Y), 0)
		for _, at := range points[1:] {
			captionLine.Call(dc, uintptr(at.X), uintptr(at.Y))
		}
	}
	pen, _, _ := captionCreatePen.Call(0, uintptr(stroke), color)
	previous, _, _ := captionSelect.Call(dc, pen)
	defer func() {
		captionSelect.Call(dc, previous)
		deleteGDIObject.Call(pen)
	}()
	switch code {
	case captionHTMin:
		path(point{x - half, y + half}, point{x + half, y + half})
	case captionHTMax:
		left, top, right, bottom := x-half, y-half, x+half, y+half
		if maximized, _, _ := captionIsZoomed.Call(editor.handle); maximized != 0 {
			offset := layout.scale(3)
			path(point{left + offset, top + offset}, point{left + offset, top},
				point{right, top}, point{right, bottom - offset}, point{right - offset, bottom - offset})
			top += offset
			right -= offset
		}
		path(point{left, top}, point{right, top}, point{right, bottom}, point{left, bottom}, point{left, top})
	case captionHTClose:
		path(point{x - half, y - half}, point{x + half + 1, y + half + 1})
		path(point{x + half, y - half}, point{x - half - 1, y + half + 1})
	}
}
