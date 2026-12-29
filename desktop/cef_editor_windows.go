package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type cefEditorRequest struct {
	result chan error
}

type editorExitRequest struct {
	reply  chan bool
	update bool
}

type cefEditor struct {
	updating            atomic.Bool
	requests            chan cefEditorRequest
	exitRequests        chan editorExitRequest
	done                <-chan struct{}
	window              atomic.Uintptr
	dir, profile        string
	scope               string
	bridge              *cefTasksBridge
	fixture             bool
	fixtureResult       chan error
	fixtureCardDone     atomic.Bool
	fixtureCardReturned atomic.Bool
}

func (editor *cefEditor) prepareExit(ctx context.Context) bool {
	return editor.askExit(ctx, false)
}

func (editor *cefEditor) askExit(ctx context.Context, update bool) bool {
	answer := make(chan bool, 1)
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-editor.done:
		return true
	case editor.exitRequests <- editorExitRequest{answer, update}:
	case <-timer.C:
		log.Print("Выход отменён: оконный поток Task Manager не ответил")
		return false
	}
	select {
	case allowed := <-answer:
		return allowed
	case <-ctx.Done():
		return false
	case <-editor.done:
		return false
	}
}

func (editor *cefEditor) open(ctx context.Context) error {
	if editor.updating.Load() {
		return errors.New("применяется обновление")
	}
	request := cefEditorRequest{result: make(chan error, 1)}
	select {
	case <-editor.done:
		return errors.New("поток редактора завершился")
	case <-ctx.Done():
		return ctx.Err()
	case editor.requests <- request:
	default:
		return errors.New("очередь открытия редактора заполнена")
	}
	if hwnd := editor.window.Load(); hwnd != 0 {
		postMessage.Call(hwnd, wmPollRequested, 0, 0)
	}
	wait, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	select {
	case err := <-request.result:
		return err
	case <-editor.done:
		return errors.New("поток редактора завершился")
	case <-wait.Done():
		return wait.Err()
	}
}

type cefEditorWindow struct {
	*cefEditor
	handle       uintptr
	slot         uintptr
	request      []cefEditorRequest
	probe        *cefProbe
	bounds       rectangle
	child        uintptr
	renderer     uintptr
	generation   int
	appearance   cefEditorAppearance
	brushes      [2]uintptr
	caption      editorCaption
	started      time.Time
	closing      bool
	ready        bool
	hidden       bool
	stopping     bool
	starting     bool
	exitReply    chan bool
	exitApproved bool
	exitDeadline time.Time
	closeConfirm bool
	proof        map[string]bool
}

var cefEditorWindows sync.Map
var cefEditorFillRect = user32.NewProc("FillRect")
var cefEditorRedraw = user32.NewProc("RedrawWindow")

var cefEditorProc = syscall.NewCallback(func(hwnd, message, wParam, lParam uintptr) uintptr {
	if value, ok := cefEditorWindows.Load(hwnd); ok {
		editor := value.(*cefEditorWindow)
		if hwnd != editor.handle {
			if message == 0x0014 { // WM_ERASEBKGND
				editor.eraseBackground(hwnd, wParam, 0)
				return 1
			}
			result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
			return result
		}
		if result, handled := editor.captionMessage(message, wParam, lParam); handled {
			return result
		}
		switch message {
		case wmPollRequested:
			editor.tick()
			return 0
		case wmClose:
			editor.requestClose()
			return 0
		case 0x0014: // WM_ERASEBKGND
			editor.eraseBackground(hwnd, wParam, editor.captionLayout().bar.Bottom)
			return 1
		case wmSize:
			if wParam != 1 { // SIZE_MINIMIZED
				editor.resize()
			}
		case wmDPIChanged:
			bounds := (*rectangle)(unsafe.Pointer(lParam))
			setWindowPos.Call(hwnd, 0, uintptr(bounds.Left), uintptr(bounds.Top),
				uintptr(bounds.Right-bounds.Left), uintptr(bounds.Bottom-bounds.Top), 0x0014)
			editor.resize()
			editor.invalidateCaption()
			return 0
		case wmGetMinMaxInfo:
			dpi := controlDPI(hwnd)
			(*minMaxInfo)(unsafe.Pointer(lParam)).MinTrackSize = point{int32(scaleControl(440, dpi)), int32(scaleControl(480, dpi))}
			return 0
		case 0x0007: // WM_SETFOCUS
			editor.focus()
		}
	}
	result, _, _ := defWindowProc.Call(hwnd, message, wParam, lParam)
	return result
})

// Проверка перед обновлением обратима. Только выход через трей
// переводит ещё не созданное окно в ожидание остановки приложения.
func (editor *cefEditor) waitForOpen(ctx context.Context) (cefEditorRequest, bool) {
	for {
		select {
		case <-ctx.Done():
			return cefEditorRequest{}, false
		case req := <-editor.exitRequests:
			if req.update {
				req.reply <- len(editor.requests) == 0
				continue
			}
			req.reply <- true
			<-ctx.Done()
			return cefEditorRequest{}, false
		case first := <-editor.requests:
			if !editor.updating.Load() {
				return first, true
			}
			first.result <- errors.New("применяется обновление")
		}
	}
}

func (editor *cefEditor) run(ctx context.Context) error {
	first, open := editor.waitForOpen(ctx)
	if !open {
		return nil
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	restoreDPI, err := useDPIContext(perMonitorV2)
	if err != nil {
		return err
	}
	defer restoreDPI()
	var instance windows.Handle
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance); err != nil {
		return err
	}
	name := windows.StringToUTF16Ptr("Day on Display Task Editor")
	title := windows.StringToUTF16Ptr("Day on Display — Task Manager")
	icon, _, _ := loadIcon.Call(0, 32512)                                                                                            // IDI_APPLICATION
	cursor, _, _ := loadCursor.Call(0, 32512)                                                                                        // IDC_ARROW
	class := windowClass{Style: 0x0008, WndProc: cefEditorProc, Instance: uintptr(instance), Name: name, Cursor: cursor, Icon: icon} // CS_DBLCLKS
	if ok, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); ok == 0 {
		return fmt.Errorf("зарегистрировать окно редактора: %w", err)
	}
	defer unregisterClass.Call(uintptr(unsafe.Pointer(name)), uintptr(instance))
	slotClass := windows.StringToUTF16Ptr("Day on Display Task Editor Content")
	childClass := windowClass{WndProc: cefEditorProc, Instance: uintptr(instance), Name: slotClass, Cursor: cursor}
	if ok, _, err := registerClass.Call(uintptr(unsafe.Pointer(&childClass))); ok == 0 {
		return fmt.Errorf("зарегистрировать контейнер редактора: %w", err)
	}
	defer unregisterClass.Call(uintptr(unsafe.Pointer(slotClass)), uintptr(instance))
	x, y := int32(-2147483648), int32(-2147483648) // CW_USEDEFAULT
	if editor.fixture {
		x, y = -32000, -32000
	}
	const editorStyle = 0x02CF0000
	hwnd, _, err := createWindowEx.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)),
		editorStyle, uintptr(x), uintptr(y), 960, 700, 0, 0, uintptr(instance), 0)
	if hwnd == 0 {
		return fmt.Errorf("создать окно редактора: %w", err)
	}
	// CreateWindowEx добавляет WS_CAPTION верхнеуровневому WS_OVERLAPPED.
	// Снимаем этот стиль на скрытом HWND, прежде чем Windows покажет окно.
	if _, _, err := setWindowStyle.Call(hwnd, ^uintptr(15), editorStyle&^captionWindowStyle); err != syscall.Errno(0) {
		style, _, _ := getWindowStyle.Call(hwnd, ^uintptr(15))
		if style&captionWindowStyle != 0 {
			destroyWindow.Call(hwnd)
			return fmt.Errorf("снять системную шапку редактора: %w", err)
		}
	}
	window := &cefEditorWindow{cefEditor: editor, handle: hwnd, hidden: true, proof: make(map[string]bool)}
	defer window.caption.close()
	window.brushes[0], _, _ = createSolidBrush.Call(0x1B1610)
	window.brushes[1], _, _ = createSolidBrush.Call(0xECEEE8)
	defer deleteGDIObject.Call(window.brushes[0])
	defer deleteGDIObject.Call(window.brushes[1])
	cefEditorWindows.Store(hwnd, window)
	editor.window.Store(hwnd)
	defer func() {
		editor.window.Store(0)
		cefEditorWindows.Delete(window.slot)
		cefEditorWindows.Delete(hwnd)
		destroyWindow.Call(hwnd)
	}()
	const editorSlotStyle = 0x56000000 // CHILD | VISIBLE | CLIPSIBLINGS | CLIPCHILDREN
	window.slot, _, err = createWindowEx.Call(0, uintptr(unsafe.Pointer(slotClass)), 0,
		editorSlotStyle, 0, 0, 1, 1, hwnd, 0, uintptr(instance), 0)
	if window.slot == 0 {
		return fmt.Errorf("создать контейнер редактора: %w", err)
	}
	cefEditorWindows.Store(window.slot, window)
	setWindowPos.Call(hwnd, 0, 0, 0, 0, 0, 0x0037) // FRAMECHANGED | NOACTIVATE | NOZORDER | NOMOVE | NOSIZE
	window.resize()
	defer func() {
		window.stopping = true
		if probe := window.probe; probe != nil {
			probe.closeAndWait()
		}
	}()
	window.request = append(window.request, first)
	if editor.fixture {
		return window.verify(ctx)
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	pumpDesktopMessages(ctx, stop, time.Time{}, func() bool { window.tick(); return false })
	return nil
}

func (editor *cefEditorWindow) start() error {
	if err := os.MkdirAll(editor.profile, 0700); err != nil {
		return err
	}
	editor.generation++
	editor.started = time.Now()
	editor.applyAppearance(editor.bridge.editorAppearance())
	editor.bounds = rectangle{}
	editor.child, editor.renderer = 0, 0
	editor.ready = false
	fault := ""
	if editor.fixture {
		fault = "editor-fixture"
	}
	editor.resize()
	probe, err := editor.bridge.openWindow(editor.dir, editor.profile, fault, editor.slot, cefEditorRole, editor.generation)
	editor.probe = probe
	editor.starting = err == nil
	return err
}

func (editor *cefEditorWindow) applyAppearance(appearance cefEditorAppearance) {
	if editor.ready {
		body, _ := json.Marshal(appearance)
		if !editor.probe.send("editor-appearance " + string(body)) {
			return
		}
	}
	title := "Task Manager"
	switch appearance.Language {
	case "ru":
		title = "Менеджер задач"
	case "es":
		title = "Gestor de tareas"
	}
	text := windows.StringToUTF16Ptr("Day on Display — " + title)
	setWindowText.Call(editor.handle, uintptr(unsafe.Pointer(text)))
	editor.caption.title = windows.StringToUTF16Ptr(title)
	dark := uint32(1)
	if appearance.Light {
		dark = 0
	}
	if hr, _, _ := dwmSetAttribute.Call(editor.handle, 20, uintptr(unsafe.Pointer(&dark)), 4); int32(hr) < 0 {
		dwmSetAttribute.Call(editor.handle, 19, uintptr(unsafe.Pointer(&dark)), 4)
	}
	editor.appearance = appearance
	editor.invalidateCaption()
	cefEditorRedraw.Call(editor.slot, 0, 0, 0x0005) // INVALIDATE | ERASE
}

func (editor *cefEditorWindow) focus() {
	if editor.ready && !editor.hidden {
		editor.probe.send("focus")
	}
}

func (editor *cefEditorWindow) show() {
	opening := editor.hidden
	editor.hidden = false
	if minimized, _, _ := isIconic.Call(editor.handle); minimized != 0 {
		showControlWindow.Call(editor.handle, 9) // SW_RESTORE
	} else {
		showControlWindow.Call(editor.handle, 5) // SW_SHOW
	}
	if !editor.fixture {
		setForegroundWindow.Call(editor.handle)
	}
	editor.resize()
	editor.focus()
	if opening {
		editor.probe.trace.mark("cef.editor.show", editor.appearance)
	}
}

func (editor *cefEditorWindow) resize() {
	if editor.slot == 0 {
		return
	}
	layout := editor.captionLayout()
	height := layout.client.Bottom - layout.bar.Bottom
	if layout.client.Right <= 0 || height <= 0 {
		return
	}
	bounds := rectangle{Right: layout.client.Right, Bottom: height}
	slot := rectangle{Top: layout.bar.Bottom, Right: bounds.Right, Bottom: layout.client.Bottom}
	if slot != editor.caption.slotBounds {
		setWindowPos.Call(editor.slot, 0, 0, uintptr(slot.Top), uintptr(slot.Right), uintptr(height), 0x0014)
		editor.caption.slotBounds = slot
		editor.invalidateCaption()
	}
	if editor.child != 0 && bounds != editor.bounds {
		editor.probe.resize(bounds)
		editor.bounds = bounds
	}
}

func (editor *cefEditorWindow) hide() {
	editor.hidden, editor.ready, editor.closing = true, false, false
	editor.starting = false
	editor.closeConfirm = false
	showControlWindow.Call(editor.handle, 0)
	if editor.probe != nil {
		editor.probe.cancel()
	}
}

func (editor *cefEditorWindow) finishExit(allowed bool) {
	if editor.exitReply != nil {
		editor.exitApproved = allowed
		editor.exitReply <- allowed
		editor.exitReply = nil
	}
}

func (editor *cefEditorWindow) prepareWindowExit(req editorExitRequest) {
	reply := req.reply
	if req.update {
		reply <- editor.hidden && !editor.starting && !editor.closing && !editor.exitApproved && editor.exitReply == nil && len(editor.request) == 0 && len(editor.requests) == 0
		return
	}
	editor.exitReply = reply
	editor.exitDeadline = time.Now().Add(30 * time.Second)
	if editor.hidden {
		// У ещё не показанного окна нет нового пользовательского ввода.
		editor.hide()
		editor.finishExit(true)
		return
	}
	editor.show()
	editor.requestClose()
	if !editor.closing {
		log.Print("Выход отменён: запрос закрытия Task Manager не отправлен")
		editor.finishExit(false)
	}
}

func (editor *cefEditorWindow) requestClose() {
	if !editor.ready {
		editor.answer(errors.New("окно редактора закрыто до готовности"))
		editor.hide()
	} else if !editor.closing && editor.probe.send("editor-close") {
		editor.closing = true
	}
}

func (editor *cefEditorWindow) answer(err error) {
	for _, request := range editor.request {
		request.result <- err
	}
	editor.request = editor.request[:0]
}

func (editor *cefEditorWindow) tick() {
	if editor.stopping {
		return
	}
	for range len(editor.requests) {
		editor.request = append(editor.request, <-editor.requests)
	}
	if probe := editor.probe; probe != nil {
		for range len(probe.events) {
			event := <-probe.events
			if failure := cefLoadFailure(event); failure != nil {
				editor.finishExit(false)
				editor.answer(failure)
				editor.hide()
				break
			}
			switch {
			case strings.HasPrefix(event, "created "):
				hwnd, _ := strconv.ParseUint(strings.TrimPrefix(event, "created "), 10, 64)
				if !probeChild(uintptr(hwnd), editor.slot, probe.pid) {
					editor.answer(errors.New("CEF редактора вернул чужое окно"))
					editor.hide()
					continue
				}
				editor.child = uintptr(hwnd)
			case strings.HasPrefix(event, "renderer "):
				pid, _ := strconv.ParseUint(strings.TrimPrefix(event, "renderer "), 10, 32)
				editor.renderer = uintptr(pid)
			case event == "editor-ready" && editor.child != 0 && editor.starting:
				if visible, _, _ := isWindowVisible.Call(editor.handle); visible != 0 {
					editor.answer(errors.New("окно редактора показано до готовности"))
					editor.hide()
					continue
				}
				editor.starting = false
				editor.ready = true
			case event == "editor-close" && editor.closing:
				editor.hide()
				editor.finishExit(true)
			case event == "editor-stay" && editor.closing:
				editor.closing = false
				editor.closeConfirm = false
				editor.finishExit(false)
			case event == "editor-close-confirm" && editor.closing:
				editor.closeConfirm = true
			case event == "renderer-exit" || event == "startup-failed" || event == "initialization-failed" || event == "editor-frame-failed":
				editor.finishExit(false)
				editor.answer(errors.New("CEF редактора: " + event))
				editor.hide()
			default:
				if editor.fixture && strings.HasPrefix(event, "editor-") {
					editor.proof[event] = true
				}
			}
		}
		select {
		case <-probe.finished:
			editor.finishExit(false)
			if !editor.hidden || editor.starting {
				log.Printf("CEF: редактор завершился: %v", probe.result)
				editor.answer(errors.New("семейство CEF редактора завершилось"))
				editor.hide()
			}
			editor.probe, editor.child = nil, 0
		default:
			if editor.starting && time.Since(editor.started) > controlStartTimeout {
				editor.answer(errors.New("редактор CEF не подтвердил готовность"))
				editor.hide()
			}
		}
	}
	select {
	case reply := <-editor.exitRequests:
		editor.prepareWindowExit(reply)
	default:
	}
	if editor.exitReply != nil && !editor.closeConfirm && time.Now().After(editor.exitDeadline) {
		log.Print("Выход отменён: Task Manager не подтвердил сохранение")
		editor.closing = false
		editor.finishExit(false)
	}
	if editor.exitReply != nil || editor.exitApproved || editor.updating.Load() {
		editor.answer(errors.New("выполняется выход из Day on Display"))
		return
	}
	if editor.ready {
		if appearance := editor.bridge.editorAppearance(); appearance != editor.appearance {
			editor.applyAppearance(appearance)
		}
	}
	if len(editor.request) == 0 {
		return
	}
	if editor.probe == nil {
		if err := editor.start(); err != nil {
			editor.answer(err)
			return
		}
	} else if editor.ready {
		editor.show()
		editor.answer(nil)
	}
}

func (editor *cefEditorWindow) verify(ctx context.Context) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	until := func(activity string, done func() bool) error {
		pumpDesktopMessages(ctx, stop, time.Now().Add(18*time.Second), func() bool {
			editor.tick()
			return done()
		})
		if !done() {
			return fmt.Errorf("стенд редактора не подтвердил %s", activity)
		}
		return nil
	}
	open := func(generation int) error {
		result := make(chan error, 1)
		tray := desktopTray{ctx: ctx, openEditor: func() {
			go func() { result <- editor.open(ctx) }()
		}}
		tray.command(trayEditorCommand)
		var opened bool
		if err := until("открытие окна", func() bool {
			select {
			case err := <-result:
				opened = err == nil
			default:
			}
			return opened && editor.ready && editor.generation == generation
		}); err != nil {
			return err
		}
		if !probeSandbox(editor.probe, editor.renderer) {
			return errors.New("редактор CEF вне ожидаемого sandbox Job")
		}
		return nil
	}
	newTrayExit := func() (*desktopTray, <-chan struct{}) {
		exit := make(chan struct{})
		tray := &desktopTray{ctx: ctx, session: &desktopSession{
			stop: func() { close(exit) }, allowTrayExit: func() bool { return editor.prepareExit(ctx) },
		}}
		return tray, exit
	}
	closedByTray := func(exit <-chan struct{}) bool {
		select {
		case <-exit:
			return editor.hidden && editor.probe == nil
		default:
			return false
		}
	}
	if err := until("первое открытие из сцены", func() bool { return editor.ready && editor.generation == 1 }); err != nil {
		return err
	}
	if !probeSandbox(editor.probe, editor.renderer) {
		return errors.New("первое окно редактора CEF вне ожидаемого sandbox Job")
	}
	if err := editor.verifyCaption(ctx); err != nil {
		return err
	}
	for _, theme := range []string{"light", "dark"} {
		editor.bridge.setEditorAppearance(cefEditorAppearance{Language: "ru", Light: theme == "light"})
		editor.probe.send("fixture-editor " + theme)
		if err := until("тему "+theme, func() bool { return editor.proof["editor-"+theme] }); err != nil {
			return err
		}
	}
	process := editor.probe.pid
	if !editor.testCaptionButton(captionCenter(editor.captionLayout().buttons[0]), captionHTMin) {
		return errors.New("не подтверждена кнопка сворачивания шапки")
	}
	if err := until("сворачивание кнопкой шапки", func() bool {
		minimized, _, _ := isIconic.Call(editor.handle)
		return minimized != 0
	}); err != nil {
		return err
	}
	if err := open(1); err != nil {
		return err
	}
	if iconic, _, _ := isIconic.Call(editor.handle); iconic != 0 || editor.probe.pid != process {
		return errors.New("повторное открытие не восстановило исходное окно CEF")
	}
	if !editor.probe.send("fixture-editor draft") {
		return errors.New("не отправлена проверка черновика")
	}
	if err := until("черновик и отказ чужим ролям", func() bool { return editor.proof["editor-proof"] }); err != nil {
		return err
	}
	editor.bridge.setEditorAppearance(cefEditorAppearance{Language: "es"})
	editor.probe.send("fixture-editor locale")
	if err := until("общий язык без потери каретки", func() bool { return editor.proof["editor-locale"] }); err != nil {
		return err
	}
	if !editor.probe.send("fixture-editor abort") {
		return errors.New("не отправлена проверка аварийного выхода")
	}
	if err := until("завершение Job редактора", func() bool { return editor.probe == nil }); err != nil {
		return err
	}
	store := editor.bridge.store.Load()
	if store == nil {
		return errors.New("Go-хранилище не запустилось")
	}
	if snapshot, err := store.Read(); err != nil || snapshot.Revision != 1 || strings.Contains(snapshot.JSON, "unsaved CEF ") {
		return errors.New("черновик изменил файл заметок")
	}
	if err := open(2); err != nil {
		return err
	}
	editor.probe.send("fixture-editor restore")
	if err := until("восстановление текста, выбора, срока и языка", func() bool { return editor.proof["editor-restored"] }); err != nil {
		return err
	}
	editor.probe.send("fixture-editor save")
	if err := until("запись заметки и очистку черновика", func() bool { return editor.proof["editor-saved"] }); err != nil {
		return err
	}
	saved, err := store.Read()
	if err != nil || saved.Revision != 2 || !strings.Contains(saved.JSON, "unsaved CEF ") {
		return errors.New("автосохранение редактора не записало ревизию 2")
	}
	editor.fixtureCardDone.Store(true)
	editor.probe.send("fixture-editor synced")
	if err := until("изменение статуса в обе стороны", func() bool {
		return editor.proof["editor-synced"] && editor.fixtureCardReturned.Load()
	}); err != nil {
		return err
	}
	afterStatus, err := store.Read()
	if err != nil || afterStatus.Revision != 4 || !strings.Contains(afterStatus.JSON, "unsaved CEF ") {
		return errors.New("синхронизация галочки изменила сохранённый текст на диске")
	}
	editor.probe.send("fixture-editor edit-again")
	if err := until("второй черновик", func() bool { return editor.proof["editor-edited"] }); err != nil {
		return err
	}
	external := strings.Replace(afterStatus.JSON, "unsaved CEF ", "external change ", 1)
	if _, err := store.Save([]byte(external)); err != nil {
		return fmt.Errorf("внешнее сохранение: %w", err)
	}
	editor.probe.send("fixture-editor conflict")
	if err := until("конфликт ревизии, отмену и подтверждённую загрузку", func() bool { return editor.proof["editor-conflict"] }); err != nil {
		return err
	}
	editor.probe.send("fixture-editor edit-close")
	if err := until("ввод после отправки записи", func() bool { return editor.proof["editor-flush"] }); err != nil {
		return err
	}
	if !editor.testCaptionButton(captionCenter(editor.captionLayout().buttons[2]), captionHTClose) {
		return errors.New("не подтверждена кнопка закрытия шапки")
	}
	flushTray, flushExit := newTrayExit()
	flushTray.command(trayCloseCommand)
	if err := until("выход из трея во время записи задачи", func() bool { return closedByTray(flushExit) }); err != nil {
		return err
	}
	editor.exitApproved = false
	// После согласия на обновление пакет сменился. Окно должно открыться
	// снова и принять следующую правку, как после обычного скрытия.
	editor.updating.Store(true)
	reply := make(chan bool, 1)
	editor.prepareWindowExit(editorExitRequest{reply: reply, update: true})
	editor.updating.Store(false)
	if !<-reply || editor.exitApproved {
		return errors.New("отмена обновления заблокировала редактор")
	}
	final, err := store.Read()
	if err != nil || final.Revision != 7 || !strings.Contains(final.JSON, "latest text while awaiting ACK") {
		return errors.New("закрытие редактора не сохранило последнюю правку после ACK")
	}
	editor.bridge.setEditorAppearance(cefEditorAppearance{Language: "es", Light: true})
	delete(editor.proof, "editor-frame-light")
	if err := open(3); err != nil {
		return err
	}
	if !editor.proof["editor-frame-light"] {
		return errors.New("не подтверждён первый кадр светлого редактора до показа")
	}
	// Допускаем чтение файла, но занятая цель блокирует атомарную замену.
	path, err := windows.UTF16PtrFromString(filepath.Join(editor.bridge.nativeData, "notes.json"))
	if err != nil {
		return err
	}
	held, err := windows.CreateFile(path, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return fmt.Errorf("занять тестовый notes.json: %w", err)
	}
	defer func() {
		if held != 0 {
			windows.CloseHandle(held)
		}
	}()
	editor.probe.send("fixture-editor reject-save")
	if err := until("отказ записи и подтверждённый локальный черновик", func() bool { return editor.proof["editor-write-failed"] }); err != nil {
		return err
	}
	tray, exit := newTrayExit()
	tray.command(trayCloseCommand)
	if err := until("диалог при отказе записи и выходе из трея", func() bool { return editor.closeConfirm }); err != nil {
		return err
	}
	editor.probe.send("fixture-editor stay")
	if err := until("отмену выхода с сохранением окна", func() bool {
		tray.session.mu.Lock()
		defer tray.session.mu.Unlock()
		return !tray.session.exitPending && !tray.session.exiting && editor.ready && !editor.closing
	}); err != nil {
		return err
	}
	postWindowClose(editor.handle)
	editor.probe.send("fixture-editor close-with-draft")
	if err := until("закрытие с локальным черновиком", func() bool { return editor.hidden && editor.probe == nil }); err != nil {
		return err
	}
	if kept, err := store.Read(); err != nil || kept != final {
		return errors.New("отказ записи изменил файл заметок")
	}
	windows.CloseHandle(held)
	held = 0
	editor.bridge.setEditorAppearance(cefEditorAppearance{Language: "es"})
	delete(editor.proof, "editor-frame-dark")
	if err := open(4); err != nil {
		return err
	}
	if !editor.proof["editor-frame-dark"] {
		return errors.New("не подтверждён первый кадр тёмного редактора до показа")
	}
	log.Print("Первый кадр редактора: светлая и тёмная страницы отрисованы до показа HWND")
	if err := until("автосохранение восстановленного черновика после отказа", func() bool {
		snapshot, err := store.Read()
		return err == nil && snapshot.Revision == 8 && strings.Contains(snapshot.JSON, "draft retained after write failure")
	}); err != nil {
		return err
	}
	editor.probe.send("fixture-editor trash")
	if err := until("автосохранение переноса, восстановления и окончательного удаления", func() bool {
		return editor.proof["editor-trash"]
	}); err != nil {
		return err
	}
	if snapshot, err := store.Read(); err != nil || snapshot.Revision != 15 || strings.Contains(snapshot.JSON, "CEF draft") {
		return errors.New("окончательное удаление не обновило файл заметок")
	}
	log.Print("Корзина CEF: активная и выполненная задачи, восстановление, подтверждение и окончательное удаление проверены")
	delete(editor.proof, "editor-proof")
	editor.probe.send("fixture-editor tray-draft")
	if err := until("задержанное подтверждение транзакции черновика", func() bool { return editor.proof["editor-proof"] }); err != nil {
		return err
	}
	tray.command(trayCloseCommand)
	tray.command(trayCloseCommand)
	if err := until("запрос закрытия из трея до подтверждения IndexedDB", func() bool {
		return editor.exitReply != nil && editor.closing
	}); err != nil {
		return err
	}
	pumpDesktopMessages(ctx, stop, time.Now().Add(300*time.Millisecond), func() bool { editor.tick(); return false })
	if editor.exitReply == nil || editor.probe == nil {
		return errors.New("выход не дождался подтверждения IndexedDB")
	}
	editor.probe.send("fixture-editor draft-ack")
	editor.probe.send("fixture-editor close-with-draft")
	if err := until("общий выход после подтверждения IndexedDB", func() bool { return closedByTray(exit) }); err != nil {
		return err
	}
	if snapshot, err := store.Read(); err != nil || snapshot.Revision != 15 {
		return errors.New("черновик без заголовка изменил ревизию заметок")
	}
	// Стенд заменяет остановку хоста сигналом, чтобы открыть тот же профиль ещё раз.
	editor.exitApproved = false
	if err := open(5); err != nil {
		return err
	}
	delete(editor.proof, "editor-restored")
	editor.probe.send("fixture-editor tray-restored")
	if err := until("восстановленный после выхода из трея черновик", func() bool { return editor.proof["editor-restored"] }); err != nil {
		return err
	}
	if snapshot, err := store.Read(); err != nil || snapshot.Revision != 16 ||
		!strings.Contains(snapshot.JSON, "Recovered on tray exit") || !strings.Contains(snapshot.JSON, "unfinished draft on tray exit") {
		return errors.New("повтор очистки черновика изменил запись Go")
	}
	log.Print("Выход из трея: черновик восстановлен, заголовок сохранён, очистка IndexedDB повторена без лишней ревизии")
	log.Print("Проверка редактора CEF: обе темы, изоляция ролей, свёрнутое окно, черновик после гибели Job, автосохранение, конфликт и штатное закрытие подтверждены")
	return nil
}
