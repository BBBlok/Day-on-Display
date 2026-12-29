package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"
)

// Панель и сцена работают на разных UI-потоках. Команды меняют только состояние Go.
type cefDesktopSettings struct {
	mu             sync.Mutex
	displays       *desktopDisplays
	targets        []displayTarget
	revision       uint64
	monitorMessage string
	sceneWindow    uintptr
	manualPause    bool
	autoPause      bool
}

func (settings *cefDesktopSettings) target(targets []displayTarget) displayTarget {
	settings.mu.Lock()
	defer settings.mu.Unlock()
	if !slices.EqualFunc(settings.targets, targets, func(left, right displayTarget) bool {
		return left.Name == right.Name && left.Model == right.Model && left.Bounds == right.Bounds &&
			left.Primary == right.Primary && slices.Equal(left.Paths, right.Paths)
	}) {
		settings.revision++
	}
	settings.targets = targets
	index, _ := settings.displays.target(targets)
	return targets[index]
}

func (settings *cefDesktopSettings) panelState(state *controlState) {
	settings.mu.Lock()
	defer settings.mu.Unlock()
	state.Monitor, state.MonitorMessage = -1, settings.monitorMessage
	state.ManualPause, state.AutoPause = settings.manualPause, settings.autoPause
	state.MonitorRevision = settings.revision
	state.Monitors = make([]string, len(settings.targets))
	for i, target := range settings.targets {
		state.Monitors[i] = target.label()
	}
	if len(settings.targets) != 0 {
		index, temporary := settings.displays.target(settings.targets)
		if temporary {
			state.MonitorMessage = windowsText("Выбранный монитор недоступен. Обои на ", "Selected monitor unavailable. Wallpaper on ", "Monitor no disponible. Fondo en ") + settings.targets[index].label() + "."
		} else {
			state.Monitor = index
		}
	}
}

func (settings *cefDesktopSettings) setSceneWindow(handle uintptr) {
	settings.mu.Lock()
	defer settings.mu.Unlock()
	settings.sceneWindow = handle
}

func (settings *cefDesktopSettings) selectMonitor(index int, revision uint64) {
	settings.mu.Lock()
	defer settings.mu.Unlock()
	if revision != settings.revision || index < 0 || index >= len(settings.targets) {
		return
	}
	current, _ := settings.displays.target(settings.targets)
	message, err := settings.displays.selectTarget(settings.targets[index])
	if err != nil {
		message = windowsText("Выбор действует до выхода. Сохранить монитор не удалось.", "Could not save the monitor. Selection lasts until exit.", "No se pudo guardar el monitor. La selección dura hasta salir.")
		log.Print(err)
	}
	settings.monitorMessage = message
	if settings.sceneWindow != 0 && current != index {
		postMessage.Call(settings.sceneWindow, wmPollRequested, 0, 0)
	}
}

func (settings *cefDesktopSettings) pause(fullscreen bool) (manual, automatic bool) {
	settings.mu.Lock()
	defer settings.mu.Unlock()
	return settings.manualPause, settings.autoPause && fullscreen
}

type cefPanel struct {
	*desktopControls
	dir, profile  string
	settings      *cefDesktopSettings
	bridge        *cefTasksBridge
	probe         *cefProbe
	child         uintptr
	generation    int
	bounds        rectangle
	failure       error
	document      bool
	jsReady       bool
	fixture       bool
	offlineProof  bool
	resizeProof   bool
	closing       bool
	showProcesses bool
	processView   processView
}

func runCEFPanel(ctx context.Context, stop context.CancelFunc, app *desktopApp, dir, profile string,
	bridge *cefTasksBridge, settings *cefDesktopSettings, fixture, isolated bool) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	class := controlWindowClass
	if isolated {
		class = "DayOnDisplay.CEF.IsolatedPanel"
	}
	controls, err := createDesktopControlsClass(ctx, stop, app, class)
	if err != nil {
		return err
	}
	panel := &cefPanel{desktopControls: controls, dir: dir, profile: filepath.Join(profile, "editor"), bridge: bridge, settings: settings, fixture: fixture}
	controls.panel = panel
	app.session.attachPanel(controls.window)
	defer app.session.attachPanel(0)
	defer controls.close()
	if fixture {
		offscreen := int32(-32000)
		setWindowPos.Call(panel.window, 0, uintptr(offscreen), uintptr(offscreen), 0, 0, 0x0015)
		app.session.trayPresent.Store(true)
		panel.showPanel()
		return panel.verify()
	}
	pumpDesktopMessages(ctx, stop, time.Time{}, nil)
	return nil
}

func (panel *cefPanel) activated() {
	if panel.closing {
		return
	}
	if panel.probe == nil {
		panel.start()
	} else if panel.ready {
		panel.probe.send("focus")
	}
}

func (panel *cefPanel) start() {
	panel.generation++
	panel.initDeadline = time.Now().Add(controlStartTimeout)
	if err := os.MkdirAll(panel.profile, 0700); err != nil {
		panel.failure = err
		return
	}
	fault := ""
	if panel.fixture {
		fault = "panel-fixture"
	}
	probe, err := panel.bridge.openWindow(panel.dir, panel.profile, fault, panel.window, cefPanelRole, panel.generation)
	if err != nil {
		panel.failure = err
		return
	}
	panel.probe = probe
}

func (panel *cefPanel) hidden() {
	panel.showProcesses = false
	panel.processView = processView{}
	if panel.probe != nil {
		panel.closing = true
		panel.probe.cancel()
	}
	panel.ready = false
}

func (panel *cefPanel) close() {
	if panel.probe == nil {
		return
	}
	probe := panel.probe
	panel.probe, panel.closing = nil, true
	defer func() { panel.closing = false }()
	probe.closeAndWait()
}

func (panel *cefPanel) post(body string) {
	if panel.probe != nil && !panel.probe.send("deliver "+body) {
		panel.failure = errors.New("очередь панели заполнена")
	}
}

func (panel *cefPanel) startupComplete() bool {
	return panel.child != 0 && panel.document && panel.jsReady
}

func (panel *cefPanel) poll() {
	probe := panel.probe
	if probe == nil {
		return
	}
	for range len(probe.events) {
		event := <-probe.events
		if panel.closing {
			continue
		}
		if failure := cefLoadFailure(event); failure != nil {
			panel.failure = failure
			return
		}
		switch {
		case strings.HasPrefix(event, "created "):
			if _, err := fmt.Sscanf(event, "created %d", &panel.child); err != nil || !probeChild(panel.child, panel.window, probe.pid) {
				panel.failure = errors.New("CEF панели вернул чужое окно")
			}
		case event == "loaded":
			panel.document = true
		case event == "control-fixture-offline" && panel.fixture:
			panel.offlineProof = true
		case event == "control-fixture-resized" && panel.fixture:
			panel.resizeProof = true
		case strings.HasPrefix(event, "control "):
			request, ok := parseControlRequest(strings.TrimPrefix(event, "control "))
			if !ok {
				continue
			}
			if request.Type == "ready" {
				panel.jsReady = true
			} else if panel.ready && panel.panelOpen && panel.failure == nil {
				panel.handleAction(request)
			}
		case event == "renderer-exit" || event == "startup-failed" || event == "initialization-failed":
			panel.failure = fmt.Errorf("CEF панели: %s", event)
		}
	}
	select {
	case <-probe.finished:
		panel.probe = nil
		panel.closing = false
		panel.ready = false
		panel.child, panel.bounds, panel.document, panel.jsReady = 0, rectangle{}, false, false
		if panel.panelOpen {
			panel.failure = errors.Join(panel.failure, probe.result)
			if panel.failure == nil {
				panel.start()
			}
		}
	default:
		if !panel.closing && panel.failure == nil && !panel.startupComplete() && time.Now().After(panel.initDeadline) {
			panel.failure = errors.New("панель CEF не подтвердила готовность")
		}
	}
}

func (panel *cefPanel) verify() error {
	wait := func(phase string, condition func() bool) error {
		pumpDesktopMessages(panel.ctx, panel.stop, time.Now().Add(20*time.Second), condition)
		if !condition() {
			return fmt.Errorf("панель не подтвердила %s", phase)
		}
		return nil
	}
	if err := wait("готовность без сцены и задач", func() bool {
		if panel.ready && !panel.offlineProof {
			panel.probe.send("fixture-offline")
		}
		return panel.offlineProof
	}); err != nil {
		return err
	}
	// Исключаем резервный опрос: изменение размера должно прийти через WM_SIZE.
	killTimer.Call(panel.window, controlTimerID)
	setWindowPos.Call(panel.window, 0, 0, 0, 580, 660, 0x0016) // NOACTIVATE | NOZORDER | NOMOVE
	var wanted rectangle
	getClientRect.Call(panel.window, uintptr(unsafe.Pointer(&wanted)))
	if err := wait("фактический размер DOM после WM_SIZE", func() bool {
		panel.poll()
		if panel.ready && !panel.resizeProof {
			panel.probe.send(fmt.Sprintf("fixture-size %d %d 0", wanted.Right, wanted.Bottom))
		}
		return panel.resizeProof
	}); err != nil {
		return err
	}
	panel.app.session.setWallpaper(wallpaperStatus{state: "active", attempt: 1})
	panel.tick()
	if err := wait("ручную и автоматическую паузу без таймера панели", func() bool {
		manual, automatic := panel.settings.pause(true)
		if panel.ready && panel.state.SceneReady && !manual {
			panel.probe.send("fixture-pause")
		}
		return manual && automatic
	}); err != nil {
		return err
	}
	setTimer.Call(panel.window, controlTimerID, 200, 0)
	postWindowClose(panel.window)
	if err := wait("закрытие только панели", func() bool {
		return !panel.panelOpen
	}); err != nil {
		return err
	}
	if panel.app.session.wallpaperStatus().state != "active" {
		return errors.New("закрытие панели изменило состояние сцены")
	}
	panel.showPanel()
	panel.tick()
	if panel.ready && panel.generation == 1 {
		return errors.New("повторно показана закрывающаяся панель")
	}
	if err := wait("открытие нового поколения", func() bool {
		return panel.ready && panel.generation == 2
	}); err != nil {
		return err
	}
	if !panel.state.ManualPause || !panel.state.AutoPause {
		return errors.New("переоткрытие панели сбросило настройки паузы")
	}
	if !panel.probe.send("fault") {
		return errors.New("не отправлена проверка сбоя renderer панели")
	}
	if err := wait("завершение поколения после отказа renderer", func() bool {
		return !panel.ready && panel.probe == nil
	}); err != nil {
		return err
	}
	postMessage.Call(panel.window, showPanelMessage, 0, 0)
	if err := wait("открытие после отказа", func() bool {
		return panel.ready && panel.generation == 3
	}); err != nil {
		return err
	}
	log.Print("Проверка CEF панели: недоступное API, отказ чужой команде, WM_SIZE без таймера, пауза, закрытие, повторное открытие и смена поколения после отказа подтверждены")
	return nil
}

func (panel *cefPanel) resize() {
	if panel.probe == nil || panel.child == 0 || !panel.panelOpen {
		return
	}
	var bounds rectangle
	if ok, _, _ := getClientRect.Call(panel.window, uintptr(unsafe.Pointer(&bounds))); ok != 0 &&
		bounds.Right > 0 && bounds.Bottom > 0 && bounds != panel.bounds {
		panel.probe.resize(bounds)
		panel.bounds = bounds
	}
}

func (panel *cefPanel) tick() {
	panel.poll()
	if panel.failure != nil {
		log.Printf("Ошибка панели CEF: %v", panel.failure)
		panel.setDiagnosticStatus(windowsText(
			"Панель CEF недоступна. Нажмите значок в трее, чтобы повторить.",
			"CEF panel unavailable. Click the tray icon to retry.",
			"Panel CEF no disponible. Pulsa el icono de la bandeja para reintentar.",
		))
		panel.failure = nil
		panel.ready = false
		panel.showDiagnostics(true)
		panel.close()
		panel.child, panel.bounds, panel.document, panel.jsReady = 0, rectangle{}, false, false
		return
	}
	if panel.closing || !panel.panelOpen || panel.probe == nil || !panel.startupComplete() {
		return
	}
	panel.resize()
	panel.settings.panelState(&panel.state)
	status := panel.app.session.wallpaperStatus()
	panel.state.Wallpaper, panel.state.WallpaperDetail = status.state, status.detail
	panel.state.SceneReady = status.state == "active" || status.state == "paused" || status.state == "automatic"
	panel.state.API = desktopAPIStatus(panel.bridge.state.Load())
	panel.pollAutostart()
	if !panel.ready {
		panel.ready, panel.lastState, panel.sequence = true, "", 0
		panel.showProcesses = false
		panel.processView = processView{}
		panel.showDiagnostics(false)
		panel.probe.send("focus")
		panel.probe.trace.mark("cef.panel.ready", nil)
		panel.renderJournal(true)
	}
	panel.renderState()
	if panel.showProcesses && panel.processView.refresh(panel.window, time.Now()) {
		panel.send(map[string]any{"type": "processes", "text": panel.processView.text})
	}
	panel.renderJournal(false)
}

// У двух окон один Job и один браузерный процесс. В pipe поколение 1
// принадлежит самому процессу, остальные номера не переиспользуются в сеансе.
type cefWindowGroup struct {
	lifecycle sync.Mutex
	mu        sync.Mutex
	owner     *cefProbe
	input     *os.File
	next      int
	windows   map[int]*cefWindow
}

type cefWindow struct {
	*cefProbe
	ctx context.Context
}

func (bridge *cefTasksBridge) openWindow(dir, profile, fault string, hwnd uintptr, role cefRole, attempt int) (*cefProbe, error) {
	if role != cefPanelRole && role != cefEditorRole {
		return nil, errors.New("неверная роль окна")
	}
	g := &bridge.windows
	g.lifecycle.Lock()
	defer g.lifecycle.Unlock()
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.owner == nil {
		owner, err := startCEFProbe(context.Background(), dir, profile, "", hwnd, 1, cefWindowsRole, bridge)
		if err != nil {
			return nil, err
		}
		g.owner = owner
		g.windows = make(map[int]*cefWindow)
		g.next = 1
	}
	g.next++
	owner := g.owner
	ctx, fail := context.WithCancelCause(context.Background())
	// Адрес в pipe действует до выхода общего процесса. Номер открытия
	// для диагностики считает сама панель или редактор за весь сеанс.
	p := &cefProbe{pid: owner.pid, job: owner.job, window: hwnd, generation: g.next, trace: sceneTrace{attempt: attempt}, role: role, bridge: bridge,
		cancel: func() { fail(nil) }, fail: fail, commands: make(chan string, 32), sizes: make(chan rectangle, 1),
		events: make(chan string, 64), finished: make(chan struct{}), readDone: make(chan struct{}), requests: make(chan struct{}, 4)}
	w := &cefWindow{p, ctx}
	g.windows[g.next] = w
	p.logLifecycle("start")
	light := 0
	if role == cefEditorRole {
		if bridge.editorAppearance().Light {
			light = 1
		}
		if bridge.nativeData != "" {
			p.tasksChanged = make(chan struct{}, 1)
			go p.watchTasks(ctx)
		}
	}
	// Каждая команда целиком отправляется одним Write. Все окна используют
	// один os.File, сериализующий записи, в том числе крупные ответы редактору.
	input := g.input
	go func() {
		if _, err := fmt.Fprintf(input, "1 %d open %s %d %d %s\n", p.generation, role, hwnd, light, fault); err != nil {
			owner.fail(err)
			return
		}
		p.write(ctx, input)
	}()
	go g.wait(w, owner)
	return p, nil
}

func (g *cefWindowGroup) route(frame string) bool {
	body, ok := strings.CutPrefix(frame, "1 ")
	number, event, split := strings.Cut(body, " ")
	id, err := strconv.Atoi(number)
	if !ok || !split || err != nil || id < 2 {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	w := g.windows[id]
	if w == nil {
		return id <= g.next
	}
	select {
	case <-w.readDone:
		return true
	default:
	}
	w.deliver(w.ctx, event, true)
	if event == "closed" {
		close(w.readDone)
	}
	return true
}

func (g *cefWindowGroup) wait(w *cefWindow, owner *cefProbe) {
	defer close(w.finished)
	select {
	case <-w.ctx.Done():
		select {
		case <-w.readDone:
		case <-owner.finished:
		case <-time.After(5 * time.Second):
			owner.fail(errors.New("окно CEF не подтвердило закрытие"))
			<-owner.finished
		}
	case <-w.readDone:
	case <-owner.finished:
	}
	if cause := context.Cause(w.ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		w.result = cause
	}
	w.cancel()
	// Пока старый процесс освобождает профиль, запрещаем новое открытие.
	// Чтение последних сообщений из pipe должно продолжаться до самого EOF.
	g.lifecycle.Lock()
	defer g.lifecycle.Unlock()
	g.mu.Lock()
	delete(g.windows, w.generation)
	close(w.events)
	last := len(g.windows) == 0
	if last {
		g.owner = nil
		g.input = nil
	}
	g.mu.Unlock()
	if last {
		owner.cancel()
		<-owner.finished
	}
	select {
	case <-owner.finished:
		w.result = errors.Join(w.result, owner.result)
	default:
	}
}
