package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"day-on-display/desktop/internal/channel"
	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"day-on-display/desktop/internal/productversion"
	"day-on-display/desktop/internal/support"
	"golang.org/x/sys/windows"
)

type cefProbe struct {
	generation   int
	trace        sceneTrace
	process      windows.Handle
	job          windows.Handle
	pid          uint32
	commands     chan string
	sizes        chan rectangle
	events       chan string
	window       uintptr
	finished     chan struct{}
	cancel       context.CancelFunc
	fail         context.CancelCauseFunc
	readDone     chan struct{}
	shutdown     bool // Записывает читатель pipe, проверяем только после readDone.
	forced       bool
	result       error
	bridge       *cefTasksBridge
	role         cefRole
	requests     chan struct{}
	tasksChanged chan struct{}
}

type cefRole string

const (
	cefPrototypeRole cefRole = "scene"
	cefSceneRole     cefRole = "wallpaper"
	cefWindowsRole   cefRole = "windows"
	cefPanelRole     cefRole = "controls"
	cefEditorRole    cefRole = "editor"
)

var (
	errCEFRendererLost   = errors.New("renderer CEF завершился")
	errCEFMonitorChanged = errors.New("выбран другой монитор для CEF")
	errCEFStartupTimeout = errors.New("CEF не подтвердил готовность")
)

// На экран передаём только подготовленный текст. Обёртки ошибок и пути
// остаются в диагностике, даже если CEF вернул сразу несколько ошибок.
type hostNotice struct{ error }

func (n hostNotice) Unwrap() error { return n.error }

func hostErrorText(err error, wallpaper bool) string {
	var notice hostNotice
	var code syscall.Errno
	switch {
	case errors.As(err, &notice):
		return notice.Error()
	case errors.Is(err, errCEFStartupTimeout):
		return windowsText("Истекло время запуска обоев", "Wallpaper startup timed out", "Se agotó el tiempo de inicio del fondo")
	case errors.Is(err, errCEFRendererLost):
		return windowsText("Процесс отрисовки CEF завершился", "The CEF renderer stopped", "El proceso de renderizado de CEF se detuvo")
	case errors.Is(err, errSurfaceLost):
		return windowsText("Слой обоев Windows недоступен", "The Windows wallpaper layer is unavailable", "La capa del fondo de Windows no está disponible")
	case errors.Is(err, errDesktopNotReady):
		return windowsText("Рабочий стол Windows ещё не готов", "The Windows desktop is not ready yet", "El escritorio de Windows aún no está listo")
	}
	text := windowsText("Не удалось запустить Day on Display", "Day on Display could not start", "No se pudo iniciar Day on Display")
	if wallpaper {
		text = windowsText("Ошибка показа обоев", "Could not display the wallpaper", "No se pudo mostrar el fondo")
	}
	if errors.As(err, &code) && code != 0 {
		text += fmt.Sprintf(windowsText(" (код Windows %d)", " (Windows code %d)", " (código de Windows %d)"), code)
	}
	return text
}

func cefProbePipe(inheritRead bool) (read, write *os.File, err error) {
	var r, w windows.Handle
	security := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), InheritHandle: 1}
	if err = windows.CreatePipe(&r, &w, &security, 0); err != nil {
		return
	}
	notInherited := r
	if inheritRead {
		notInherited = w
	}
	if err = windows.SetHandleInformation(notInherited, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		windows.CloseHandle(r)
		windows.CloseHandle(w)
		return
	}
	return os.NewFile(uintptr(r), "cef-pipe-read"), os.NewFile(uintptr(w), "cef-pipe-write"), nil
}

func startCEFProbe(ctx context.Context, dir, profile, fault string, window uintptr, generation int, role cefRole, bridge *cefTasksBridge) (_ *cefProbe, err error) {
	in, command, err := cefProbePipe(true)
	if err != nil {
		return nil, err
	}
	defer in.Close()
	events, out, err := cefProbePipe(false)
	if err != nil {
		command.Close()
		return nil, err
	}
	defer out.Close()
	defer func() {
		if err != nil {
			command.Close()
			events.Close()
		}
	}()
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			windows.CloseHandle(job)
		}
	}()
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return nil, err
	}
	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, err
	}
	defer attributes.Delete()
	const jobListAttribute = 0x0002000D // PROC_THREAD_ATTRIBUTE_JOB_LIST
	if err := attributes.Update(jobListAttribute, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return nil, err
	}
	handles := [2]windows.Handle{windows.Handle(in.Fd()), windows.Handle(out.Fd())}
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)); err != nil {
		return nil, err
	}
	startup := windows.StartupInfoEx{
		StartupInfo:             windows.StartupInfo{Cb: uint32(unsafe.Sizeof(windows.StartupInfoEx{}))},
		ProcThreadAttributeList: attributes.List(),
	}
	executable := filepath.Join(dir, install.CEFExe)
	assets := filepath.Join(dir, string(role))
	if role == cefWindowsRole {
		assets = dir
	}
	args := []string{executable, fmt.Sprintf("--dod-parent=%d", window), fmt.Sprintf("--dod-input=%d", in.Fd()),
		fmt.Sprintf("--dod-output=%d", out.Fd()), fmt.Sprintf("--dod-generation=%d", generation),
		"--dod-profile=" + profile, "--dod-assets=" + assets, "--dod-role=" + string(role)}
	if cefIsolated {
		args = append(args, "--dod-no-log")
	}

	if fault != "" {
		args = append(args, "--dod-test-fault="+fault)
	}
	var process windows.ProcessInformation
	flags := uint32(windows.EXTENDED_STARTUPINFO_PRESENT)
	if cefCandidate {
		flags |= windows.NORMAL_PRIORITY_CLASS
	}
	if err := windows.CreateProcess(windows.StringToUTF16Ptr(executable), windows.StringToUTF16Ptr(windows.ComposeCommandLine(args)),
		nil, nil, true, flags, nil, windows.StringToUTF16Ptr(dir), &startup.StartupInfo, &process); err != nil {
		return nil, fmt.Errorf("запуск CEF с Job и наследуемыми pipe: %w", err)
	}
	windows.CloseHandle(process.Thread)
	processMark := "cef.process"
	if role == cefWindowsRole {
		processMark = "cef.windows.process"
	}
	sceneTrace{attempt: generation}.mark(processMark, process.ProcessId)
	ctx, fail := context.WithCancelCause(ctx)
	probe := &cefProbe{generation: generation, trace: sceneTrace{attempt: generation}, process: process.Process, job: job, pid: process.ProcessId,
		commands: make(chan string, 32), sizes: make(chan rectangle, 1), events: make(chan string, 64), finished: make(chan struct{}), cancel: func() { fail(nil) }, fail: fail, readDone: make(chan struct{}),
		bridge: bridge, role: role, window: window, requests: make(chan struct{}, 4)}
	if role == cefWindowsRole {
		bridge.windows.input = command
	}
	probe.logLifecycle("start")
	go probe.read(ctx, events)
	if bridge != nil && bridge.nativeData != "" && (role == cefSceneRole || role == cefEditorRole) {
		probe.tasksChanged = make(chan struct{}, 1)
		go probe.watchTasks(ctx)
	}
	go func() { defer command.Close(); probe.write(ctx, command) }()
	cefTree.add(probe)
	liveJobs.Add(1)
	go probe.supervise(ctx)
	return probe, nil
}

func (probe *cefProbe) watchTasks(ctx context.Context) {
	select {
	case <-ctx.Done():
		return
	case <-probe.bridge.storeReady:
	}
	store := probe.bridge.store.Load()
	if store == nil {
		return
	}
	states, unsubscribe := store.Subscribe()
	defer unsubscribe()
	for {
		select {
		case <-ctx.Done():
			return
		case _, open := <-states:
			if !open {
				return
			}
			select {
			case probe.tasksChanged <- struct{}{}:
			default: // Одного ожидающего уведомления достаточно для нового чтения.
			}
		}
	}
}

func (probe *cefProbe) write(ctx context.Context, file *os.File) {
	for {
		var command string
		select {
		case <-ctx.Done():
		case command = <-probe.commands:
		case <-probe.tasksChanged:
			command = "tasks-changed"
		case bounds := <-probe.sizes:
			command = fmt.Sprintf("size %d %d 0", bounds.Right, bounds.Bottom)
		}
		// Закрытие не занимает места в очереди и вытесняет ещё не отправленный кадр.
		if ctx.Err() != nil {
			command = "close"
		}
		if _, err := fmt.Fprintf(file, "1 %d %s\n", probe.generation, command); err != nil {
			probe.fail(fmt.Errorf("записать команду CEF: %w", err))
			return
		}
		if command == "close" {
			// EOF тоже инициирует закрытие в адаптере. Не посылаем его дважды.
			<-probe.finished
			return
		}
	}
}

// Размеры подаёт только UI-поток панели. Предыдущий непрочитанный размер уже устарел.
func (probe *cefProbe) resize(bounds rectangle) {
	select {
	case <-probe.sizes:
	default:
	}
	probe.sizes <- bounds
}

func (probe *cefProbe) read(ctx context.Context, file *os.File) {
	defer file.Close()
	defer close(probe.readDone)
	defer close(probe.events)
	prefix := fmt.Sprintf("1 %d ", probe.generation)
	reader := bufio.NewScanner(file)
	reader.Buffer(make([]byte, 256), 3*1024*1024)
	for reader.Scan() {
		event, valid := strings.CutPrefix(reader.Text(), prefix)
		if valid && event == "shutdown" {
			probe.shutdown = true
		}
		if probe.role == cefWindowsRole {
			if valid {
				switch event {
				case "close-accepted", "shutdown":
					probe.logLifecycle(event)
				case "initialization-failed":
					probe.fail(errors.New("не удалось запустить CEF окон"))
				}
			} else if !probe.bridge.windows.route(reader.Text()) {
				probe.fail(errors.New("неверный адрес окна CEF"))
				return
			}
			continue
		}
		probe.deliver(ctx, event, valid)
	}
	if err := reader.Err(); err != nil {
		probe.fail(fmt.Errorf("читать события CEF: %w", err))
	}
}

func (probe *cefProbe) deliver(ctx context.Context, event string, valid bool) {
	if valid && (probe.role == cefSceneRole || probe.role == cefEditorRole) {
		if payload, ok := strings.CutPrefix(event, "task "); ok {
			probe.request(ctx, payload)
			return
		}
		if raw, ok := strings.CutPrefix(event, "signal "); ok && probe.role == cefSceneRole {
			event = cefSceneSignal(raw)
			if event == "" {
				return
			}
			valid = true
		} else {
			valid = validCEFEvent(probe.role, event)
		}
	} else if valid && probe.role == cefPanelRole && strings.HasPrefix(event, "control ") {
		_, valid = parseControlRequest(strings.TrimPrefix(event, "control "))
		if !valid {
			return
		}
	} else {
		valid = valid && validCEFEvent(probe.role, event)
	}
	if !valid {
		probe.fail(errors.New("неизвестное сообщение CEF"))
		return
	}
	name, _, _ := strings.Cut(event, " ")
	prefix := "cef."
	if probe.role == cefPanelRole {
		prefix += "panel."
	} else if probe.role == cefEditorRole {
		prefix += "editor."
	}
	probe.trace.mark(prefix+name, nil)
	switch name {
	case "close-accepted", "closed", "shutdown":
		probe.logLifecycle(name)
	}
	select {
	case probe.events <- event:
		if probe.window != 0 && probe.wakesWindow(name) {
			postMessage.Call(probe.window, wmPollRequested, 0, 0)
		}
	default:
		probe.fail(errors.New("очередь событий CEF переполнена"))
		return
	}
}

func (probe *cefProbe) wakesWindow(name string) bool {
	switch name {
	case "control", "renderer-exit", "load-error", "startup-failed", "initialization-failed":
		return true
	case "scene-ready", "profile-recovery", "host-applied", "loaded", "font", "dom", "sandbox-bootstrap":
		return probe.role != cefPanelRole
	}
	return probe.role == cefEditorRole
}

func (probe *cefProbe) logLifecycle(event string) {
	log.Printf("CEF [%s/%d PID %d] %s", probe.role, probe.generation, probe.pid, event)
}

func (probe *cefProbe) request(ctx context.Context, payload string) {
	id, body, ok := strings.Cut(payload, " ")
	if value, err := strconv.ParseInt(id, 10, 64); !ok || err != nil || value <= 0 {
		return
	}
	select {
	case probe.requests <- struct{}{}:
		probe.bridge.inflight.Add(1)
		go func() {
			defer func() { <-probe.requests; probe.bridge.inflight.Add(-1) }()
			code, value := probe.bridge.reply(ctx, probe.role, body)
			if ctx.Err() == nil {
				probe.send(fmt.Sprintf("reply %s %d %s", id, code, value))
			}
		}()
	default:
		probe.send("reply " + id + " 1 busy")
	}
}

func cefSceneSignal(raw string) string {
	var message string
	if json.Unmarshal([]byte(raw), &message) != nil {
		return ""
	}
	switch message {
	case "dod-profile-writing":
		profileSettled.Store(false)
		return "profile-writing"
	case "dod-profile-settled":
		return "profile-settled"
	case "dod-scene-starting":
		return "scene-starting"
	case "dod-scene-ready":
		return "scene-ready"
	case "dod-profile-recovery-ready":
		return "profile-recovery"
	case "dod-scene-render-failed":
		return "scene-render-failed"
	case "dod-scene-render-2d":
		return "scene-render-2d"
	case "dod-scene-render-webgl":
		return "scene-render-webgl"
	case "dod-cef-frame":
		return "frame"
	case "dod-cef-click":
		return "click"
	}
	var data struct {
		Type        string `json:"type"`
		Status      string `json:"status"`
		ID          string `json:"id"`
		HasSnapshot bool   `json:"hasSnapshot"`
		Revision    *int64 `json:"revision"`
		X           uint16 `json:"x"`
		Y           uint16 `json:"y"`
	}
	if json.Unmarshal([]byte(message), &data) != nil {
		return ""
	}
	switch data.Type {
	case "dod-support-visible":
		var view struct {
			Visible *bool
			Show    uint64
		}
		if json.Unmarshal([]byte(message), &view) == nil && view.Visible != nil && view.Show > 0 && view.Show <= 1<<53-1 {
			return fmt.Sprintf("support %t %d", *view.Visible, view.Show)
		}
	case "dod-release-read":
		if len(data.ID) == 32 && strings.Trim(data.ID, "0123456789abcdef") == "" {
			return "release-read " + data.ID
		}
	case "dod-cef-button":
		button := fmt.Sprintf("button %d %d", data.X, data.Y)
		if validCEFButton(uint64(data.X), uint64(data.Y)) {
			return button
		}
	case "dod-host-media-command":
		var command mediaCommand
		if json.Unmarshal([]byte(message), &command) == nil && len(command.Token) <= 256 &&
			(command.Action == "prev" || command.Action == "playpause" || command.Action == "next") {
			body, _ := json.Marshal(command)
			return "media " + string(body)
		}
	case "dod-host-input-geometry":
		var report struct {
			Geometry   uint64  `json:"geometry"`
			PixelRatio float64 `json:"pixelRatio"`
		}
		if json.Unmarshal([]byte(message), &report) == nil && report.Geometry > 0 && report.PixelRatio > 0 && report.PixelRatio <= 8 {
			return fmt.Sprintf("geometry %d %.6g", report.Geometry, report.PixelRatio)
		}
	case "dod-host-applied":
		return "host-applied"
	case "dod-cef-font":
		if (data.Status == "system" || data.Status == "loaded" || data.Status == "fallback") &&
			len(data.ID) > 0 && len(data.ID) <= 16 && strings.Trim(data.ID, "abcdefghijklmnopqrstuvwxyz") == "" {
			return "font " + data.ID + " " + data.Status
		}
	case "dod-cef-tasks-state":
		switch data.Status {
		case "loading":
			return "tasks-loading"
		case "ready":
			if data.HasSnapshot && data.Revision != nil && *data.Revision >= 0 {
				return "tasks-revision " + strconv.FormatInt(*data.Revision, 10)
			}
		case "offline", "error":
			if data.HasSnapshot {
				return "tasks-stale"
			}
			return "tasks-unavailable"
		}
	}
	return ""
}

func cefLoadFailure(event string) error {
	if raw, ok := strings.CutPrefix(event, "load-error "); ok {
		if code, err := strconv.ParseInt(raw, 10, 32); err == nil && code < 0 && code != -3 { // ERR_ABORTED
			return hostNotice{fmt.Errorf(windowsText("Не загрузился главный документ CEF, код %d", "The main CEF document failed to load, code %d", "No se pudo cargar el documento principal de CEF, código %d"), code)}
		}
	}
	return nil
}

func validCEFButton(x, y uint64) bool {
	return x > 0 && y > 0 && x < 32768 && y < 32768
}

// Проверяем роль и вариант сборки до помещения события в очередь окна.
func validCEFEvent(role cefRole, event string) bool {
	switch event {
	case "guide":
		return role == cefSceneRole
	case "editor-ready", "editor-frame-failed", "editor-close", "editor-stay", "editor-close-confirm":
		return role == cefEditorRole
	case "editor-frame-light", "editor-frame-dark", "editor-proof", "editor-restored", "editor-saved",
		"editor-edited", "editor-conflict", "editor-light", "editor-dark", "editor-locale", "editor-synced",
		"editor-flush", "editor-write-failed", "editor-trash":
		return !cefCandidate && role == cefEditorRole
	case "control-fixture-offline", "control-fixture-resized":
		return !cefCandidate && role == cefPanelRole
	case "fixture-profile-pass", "fixture-profile-fail":
		return !cefCandidate && role == cefSceneRole
	case "dom", "frame", "click", "wheel", "origin", "origin-failed", "profile-new", "profile-retained", "profile-failed":
		return !cefCandidate && role == cefPrototypeRole
	case "sandbox-bootstrap", "init-returned", "context", "browser-requested", "render-view-ready", "navigation-started",
		"loaded", "close-accepted", "closed", "shutdown", "renderer-exit", "startup-failed", "initialization-failed", "browser-ui-hung":
		return true
	}
	name, args, ok := strings.Cut(event, " ")
	if !ok {
		return false
	}
	switch name {
	case "created", "renderer", "fixture-profile-fail":
		if name == "fixture-profile-fail" && (cefCandidate || role != cefSceneRole) {
			return false
		}
		value, err := strconv.ParseUint(args, 10, 64)
		return err == nil && value != 0
	case "load-error":
		return cefLoadFailure(event) != nil
	case "startup-time":
		if !cefCandidate || role != cefSceneRole {
			return false
		}
		phase, value, _ := strings.Cut(args, " ")
		switch phase {
		case "before-entry", "execute-begin", "execute-end", "pipe-ready", "initialize-begin", "context", "initialize-end":
			_, err := strconv.ParseUint(value, 10, 64)
			return err == nil
		}
	case "button":
		if cefCandidate || role != cefPrototypeRole {
			return false
		}
		x, y, ok := strings.Cut(args, " ")
		left, errX := strconv.ParseUint(x, 10, 15)
		top, errY := strconv.ParseUint(y, 10, 15)
		return ok && errX == nil && errY == nil && validCEFButton(left, top)
	}
	return false
}

func (probe *cefProbe) send(command string) bool {
	select {
	case <-probe.finished:
		return false
	case probe.commands <- command:
		return true
	default:
		return false
	}
}

// Пока дочерний HWND завершает работу, родитель должен принимать синхронные сообщения Windows.
func (probe *cefProbe) closeAndWait() {
	probe.cancel()
	cleanup, stop := context.WithCancel(context.Background())
	defer stop()
	pumpDesktopMessages(cleanup, stop, time.Time{}, func() bool {
		select {
		case <-probe.finished:
			return true
		default:
			return false
		}
	})
	<-probe.finished
}

// Пустой Job означает только отсутствие процессов. Сброс профиля
// подтверждает сам браузер после возврата из CefShutdown.
func (probe *cefProbe) cleanShutdown(empty bool) bool {
	return empty && !probe.forced && probe.result == nil && probe.shutdown
}

func (probe *cefProbe) supervise(ctx context.Context) {
	defer close(probe.finished)
	empty := false
	defer func() {
		<-probe.readDone
		if !probe.cleanShutdown(empty) {
			unsafeExit.Store(true)
		}
		liveJobs.Add(-1)
		if probe.result != nil {
			probe.logLifecycle(fmt.Sprintf("error=%v", probe.result))
		}
	}()
	defer probe.cancel()
	defer windows.CloseHandle(probe.process)
	defer windows.CloseHandle(probe.job)
	defer cefTree.remove(probe)
	exited := make(chan struct{})
	go func() {
		windows.WaitForSingleObject(probe.process, windows.INFINITE)
		close(exited)
	}()
	select {
	case <-ctx.Done():
		if cause := context.Cause(ctx); !errors.Is(cause, context.Canceled) {
			probe.result = cause
		}
		select {
		case <-exited:
		case <-time.After(5 * time.Second): // Общий предел для параллельного закрытия окон, включая сброс профилей CEF.
			probe.forced = true
			probe.logLifecycle("terminate-job 90: истёк срок штатного завершения")
			if err := windows.TerminateJobObject(probe.job, 90); err != nil {
				probe.result = errors.Join(probe.result, fmt.Errorf("завершить семейство CEF: %w", err))
				return
			}
			<-exited
		}
	case <-exited:
		probe.result = errors.New("процесс CEF завершился без запроса хоста")
	}
	var code uint32
	if err := windows.GetExitCodeProcess(probe.process, &code); err != nil {
		probe.result = errors.Join(probe.result, err)
	} else {
		probe.logLifecycle(fmt.Sprintf("exit=%d", code))
		if code != 0 && !(probe.forced && code == 90) {
			probe.result = errors.Join(probe.result, hostNotice{fmt.Errorf(windowsText("CEF завершился с кодом %d", "CEF exited with code %d", "CEF terminó con el código %d"), code)})
		}
	}
	deadline := time.Now().Add(time.Second)
	terminated := false
	for {
		pids, err := cefJobProcesses(probe.job)
		if err != nil {
			probe.result = errors.Join(probe.result, err)
			return
		}
		if len(pids) == 0 {
			empty = true
			probe.logLifecycle("job-empty")
			return
		}
		if time.Now().After(deadline) {
			if terminated {
				probe.result = errors.Join(probe.result, fmt.Errorf("Job не подтвердил завершение: %v", pids))
				return
			}
			probe.forced = true
			probe.logLifecycle("terminate-job 91: остались дочерние процессы")
			if err := windows.TerminateJobObject(probe.job, 91); err != nil {
				probe.result = errors.Join(probe.result, err)
				return
			}
			terminated = true
			deadline = time.Now().Add(time.Second)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func probeChild(window, parent uintptr, pid uint32) bool {
	var actual uint32
	getWindowThreadPID.Call(window, uintptr(unsafe.Pointer(&actual)))
	realParent, _, _ := getParent.Call(window)
	return actual == pid && realParent == parent
}

func probeTokenIntegrity(pid uintptr) (uint32, error) {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(process)
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return 0, err
	}
	defer token.Close()
	var size uint32
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, nil, 0, &size); !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size == 0 {
		return 0, fmt.Errorf("размер TokenIntegrityLevel: %w", err)
	}
	buf := make([]byte, size)
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, &buf[0], size, &size); err != nil {
		return 0, err
	}
	sid := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&buf[0])).Label.Sid
	return sid.SubAuthority(uint32(sid.SubAuthorityCount()) - 1), nil
}

func probeSandbox(probe *cefProbe, renderer uintptr) bool {
	pids, err := cefJobProcesses(probe.job)
	if err != nil {
		log.Print(err)
		return false
	}
	restricted := false
	for _, pid := range pids {
		level, err := probeTokenIntegrity(pid)
		if err == nil {
			log.Printf("CEF %d: Job PID %d, уровень целостности %#x", probe.generation, pid, level)
			restricted = restricted || pid == renderer && pid != uintptr(probe.pid) && level <= 0x1000
		}
	}
	return restricted
}

// В оконном режиме Chromium получает ввод обычным путём. Только WorkerW
// фильтрует ввод по окнам Explorer.
func probeDesktopInput(host *hostWindow, probe *cefProbe, inputGeometry *cefInputGeometry) error {
	var explorer uint32
	getWindowThreadPID.Call(host.parent, uintptr(unsafe.Pointer(&explorer)))
	if explorer == 0 {
		return errSurfaceLost
	}
	if err := setDesktopRawDevice(0x100, host.handle); err != nil {
		return err
	}
	input := &desktopHitTest{host: host, explorer: explorer}
	var pressed bool
	var lastMove time.Time
	inputGeometry.cancel = func() {
		if pressed {
			probe.send("up -1 -1 0")
			pressed = false
		}
		probe.send("move -1 -1 0")
	}
	host.onDestroy = func() {
		inputGeometry.cancel()
		_ = setDesktopRawDevice(1, 0)
	}
	host.onInput = func(raw uintptr) {
		var mouse desktopRawMouse
		size := uint32(unsafe.Sizeof(mouse))
		count, _, _ := getRawInputData.Call(raw, 0x10000003, uintptr(unsafe.Pointer(&mouse)), uintptr(unsafe.Pointer(&size)), unsafe.Sizeof(mouse.Header))
		if uint32(count) != uint32(unsafe.Sizeof(mouse)) || mouse.Header.Kind != 0 {
			return
		}
		if inputGeometry.paused || inputGeometry.requested != inputGeometry.applied {
			return
		}
		var cursor point
		if ok, _, _ := desktopCursorPhysical.Call(uintptr(unsafe.Pointer(&cursor))); ok == 0 {
			return
		}
		icons, desktop := input.desktopAt(cursor)
		local := cursor
		dpi := float64(controlDPI(host.handle)) / baseWindowsDPI
		if inputGeometry.scale > 0 {
			dpi = inputGeometry.scale
		}
		converted, _, _ := desktopPhysicalToScreen.Call(host.handle, uintptr(unsafe.Pointer(&local)))
		client, _, _ := screenToClient.Call(host.handle, uintptr(unsafe.Pointer(&local)))
		var bounds rectangle
		bounded, _, _ := getClientRect.Call(host.handle, uintptr(unsafe.Pointer(&bounds)))
		inside := desktop && converted != 0 && client != 0 && bounded != 0 && local.X >= 0 && local.Y >= 0 && local.X < bounds.Right && local.Y < bounds.Bottom
		x, y := int(math.Floor(float64(local.X)/dpi)), int(math.Floor(float64(local.Y)/dpi))
		send := func(kind string, value int) bool { return probe.send(fmt.Sprintf("%s %d %d %d", kind, x, y, value)) }
		if !inside {
			if pressed {
				probe.send("up -1 -1 0")
				pressed = false
			}
			return
		}
		if mouse.ButtonFlags&rawMouseLeftDown != 0 && !pressed && desktopBlankAt(icons, cursor) {
			pressed = send("down", 1)
			if pressed {
				log.Printf("CEF %d: Raw Input передал нажатие", probe.generation)
			}
		}
		if mouse.ButtonFlags&rawMouseLeftUp != 0 && pressed {
			send("up", 0)
			pressed = false
		}
		const rawWheel = 0x0400
		if mouse.ButtonFlags&rawWheel != 0 && desktopBlankAt(icons, cursor) {
			wheel := int16((*[2]uint16)(unsafe.Pointer(&mouse.ButtonFlags))[1])
			send("wheel", int(wheel))
		}
		if mouse.ButtonFlags == 0 && time.Since(lastMove) >= 16*time.Millisecond {
			lastMove = time.Now()
			buttons := 0
			if pressed {
				buttons = 1
			}
			send("move", buttons)
		}
	}
	return nil
}

type cefInputGeometry struct {
	requested, applied uint64
	scale              float64
	paused             bool
	cancel             func()
	sent               time.Time
}

func (geometry *cefInputGeometry) refresh(probe *cefProbe) {
	if geometry.cancel == nil {
		return
	}
	geometry.cancel()
	next := geometry.requested + 1
	if probe.send(fmt.Sprintf(`deliver {"type":"dod-host-input-geometry","geometry":%d}`, next)) {
		geometry.requested = next
		geometry.sent = time.Now()
	}
}

func cefPrimaryMonitor() (monitor, error) {
	monitors, err := listMonitors()
	if err != nil {
		return monitor{}, err
	}
	for _, display := range monitors {
		if display.Primary {
			return display, nil
		}
	}
	return monitors[0], nil
}

func cefTargetMonitor(settings *cefDesktopSettings) (monitor, error) {
	if settings == nil {
		return cefPrimaryMonitor()
	}
	targets, err := desktopDisplayTargets()
	if err != nil {
		return monitor{}, err
	}
	return settings.target(targets).monitor, nil
}

var (
	cefRedrawDesktop    = user32.NewProc("RedrawWindow")
	cefSystemParameters = user32.NewProc("SystemParametersInfoW")
)

func cefRefreshWindowsWallpaper() error {
	restore, err := useDPIContext(^uintptr(0)) // DPI_AWARENESS_CONTEXT_UNAWARE
	if err != nil {
		return err
	}
	defer restore()
	const setDesktopWallpaper, sendChange = 0x0014, 0x0002
	// NULL повторно применяет настроенный фон. Путь и запись в профиль не требуются.
	if ok, _, err := cefSystemParameters.Call(setDesktopWallpaper, 0, 0, sendChange); ok == 0 {
		return fmt.Errorf("обновить настроенный фон Windows: %w", err)
	}
	return nil
}

func cefHideDesktopHost(host *hostWindow) error {
	const flags = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0080 // NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | HIDEWINDOW
	if ok, _, err := setWindowPos.Call(host.handle, 0, 0, 0, 0, 0, flags); ok == 0 {
		return fmt.Errorf("скрыть контейнер CEF: %w", err)
	}
	return nil
}

// Команды сцены не являются этапами запуска. Даже отклонённая команда не попадает в seen.
func (session *desktopSession) handleSceneCommand(ctx context.Context, event, dir string, shown, smoke, ready bool, supporters *supportView, av *desktopAV) bool {
	if event == "guide" {
		if shown && !smoke && !cefOpenDefault(filepath.Join(dir, "README.md")) {
			log.Print("Не удалось открыть инструкцию комплекта CEF")
		}
		return true
	}
	if args, ok := strings.CutPrefix(event, "support "); ok {
		if session != nil && shown && ready {
			supporters.visibility(ctx, session.support, args)
		}
		return true
	}
	if operation, ok := strings.CutPrefix(event, "release-read "); ok {
		if session != nil && shown {
			session.readRelease(operation)
		}
		return true
	}
	if value, ok := strings.CutPrefix(event, "media "); ok {
		if av != nil && shown {
			var command mediaCommand
			if json.Unmarshal([]byte(value), &command) == nil {
				av.command(command)
			}
		}
		return true
	}
	return false
}

func runCEFWindow(ctx context.Context, session *desktopSession, dir, profile, mode string, generation int, trayWindow uintptr,
	full bool, bridge *cefTasksBridge, expectTasks, verifyRecovery bool, properties hostState, settings *cefDesktopSettings, av *desktopAV,
	profileFixture string, readyAt *time.Time) (err error) {
	smoke := !cefCandidate && strings.HasPrefix(mode, "smoke")
	var expectedProfile struct {
		Values struct {
			Language string `json:"dod.locale.v1"`
			Settings struct {
				Theme string `json:"theme"`
			} `json:"dod.settings.v2"`
		} `json:"values"`
	}
	if mode == "smoke-profile" {
		if err := json.Unmarshal([]byte(profileFixture), &expectedProfile); err != nil {
			return fmt.Errorf("прочитать оформление тестового профиля: %w", err)
		}
		theme := expectedProfile.Values.Settings.Theme
		if theme != "paper" && theme != "ink" {
			return errors.New("стенд импорта ожидает тестовую тему paper или ink")
		}
	}
	fault := ""
	if smoke && generation == 1 {
		_, fault, _ = strings.Cut(mode, "-")
	}
	if mode == "smoke-2d" || mode == "smoke-go-write" || mode == "smoke-editor" || mode == "smoke-profile" {
		fault = ""
	}
	var placement desktopPlacement
	var mountedDisplay string
	var monitorBackgroundReloaded bool
	bounds := rectangle{Left: 80, Top: 80, Right: 980, Bottom: 700}
	if smoke {
		bounds = rectangle{Left: -32000, Top: -32000, Right: -31100, Bottom: -31380}
	}
	if mode == "desktop" {
		placement, err = desktopLayer()
		if err != nil {
			return err
		}
		dpi, _, _ := getWindowDPIContext.Call(placement.parent)
		restore, err := useDPIContext(dpi)
		if err != nil {
			return err
		}
		defer restore()
		monitor, err := cefTargetMonitor(settings)
		if err != nil {
			return err
		}
		mountedDisplay = monitor.Name
		bounds, err = clientBounds(placement.parent, monitor.Bounds)
		if err != nil {
			return err
		}
	}
	host, err := createHostWindow(placement, bounds, mode != "desktop")
	if err != nil {
		return err
	}
	defer func() {
		desktopShown := placement.parent != 0 && host.shown && host.desktopPlacementIntact()
		host.close()
		if desktopShown && validWindow(placement.parent) {
			if placement.icons == 0 && !monitorBackgroundReloaded {
				// На классическом WorkerW одной перерисовки после потери сцены недостаточно.
				refreshErr := cefRefreshWindowsWallpaper()
				sceneTrace{attempt: generation}.mark("cef.desktop.wallpaper.reload", refreshErr == nil)
				if refreshErr == nil {
					return
				}
				log.Print(refreshErr)
			}
			const flags = 0x0001 | 0x0004 | 0x0080 // INVALIDATE | ERASE | ALLCHILDREN
			ok, _, _ := cefRedrawDesktop.Call(placement.parent, uintptr(unsafe.Pointer(&bounds)), 0, flags)
			sceneTrace{attempt: generation}.mark("cef.desktop.redraw", ok != 0)
		}
	}()
	cefFixture := fault
	if mode == "smoke-2d" {
		cefFixture = "2d"
	} else if mode == "smoke-go-write" {
		cefFixture = "go-write"
	} else if mode == "smoke-editor" {
		cefFixture = "editor-scene-fixture"
	} else if mode == "smoke-profile" {
		cefFixture = "profile-fixture"
	} else if verifyRecovery {
		cefFixture = "tasks-recovery"
	}
	probeContext := ctx
	if placement.parent != 0 {
		// Сначала UI-поток Go скрывает контейнер, затем надзор закрывает дочерний CEF.
		probeContext = context.WithoutCancel(ctx)
	}
	role := cefPrototypeRole
	if full {
		role = cefSceneRole
	}
	probe, err := startCEFProbe(probeContext, dir, profile, cefFixture, host.handle, generation, role, bridge)
	if err != nil {
		return err
	}
	if !smoke {
		host.onClose = session.requestTrayExit
	}
	seen := make(map[string]bool)
	var earlyExit bool
	defer func() {
		if placement.parent != 0 && host.shown && validWindow(host.handle) {
			hideErr := cefHideDesktopHost(host)
			sceneTrace{attempt: generation}.mark("cef.hwnd.hide", hideErr == nil)
			if hideErr != nil {
				log.Print(hideErr)
			}
		}
		probe.closeAndWait()
		if smoke && probe.forced != (fault == "hang") {
			err = errors.Join(err, errors.New("неожиданный способ завершения Job CEF"))
		}
		err = errors.Join(err, probe.result)
		for event := range probe.events {
			log.Printf("CEF %d: %s", generation, event)
			if failure := cefLoadFailure(event); failure != nil && ctx.Err() == nil {
				err = failure
			}
			seen[event] = true
		}
		if fault == "hang" && !seen["browser-ui-hung"] {
			err = errors.Join(err, errors.New("проба не подтвердила зависание browser UI"))
		}
		if fault == "cancel" && (!earlyExit || ctx.Err() == nil) {
			err = errors.Join(err, errors.New("не подтверждён выход из трея до создания CEF HWND"))
		}
		if smoke && fault != "hang" && fault != "cancel" && !seen["shutdown"] {
			err = errors.Join(err, errors.New("CEF не подтвердил штатный CefShutdown"))
		}
	}()
	log.Printf("CEF %d: EXE PID %d", generation, probe.pid)
	var hiddenChild uintptr
	var renderer uintptr
	var clickAt string
	var clickSent bool
	var clickedAt time.Time
	var shown bool
	var sentRelease *releaseView
	var supporters supportView
	defer supporters.close()
	var sentProperties, fontApplied, tasksReady bool
	var fullscreen fullscreenDetector
	var pauseState pauseReasons
	var inputGeometry cefInputGeometry
	if settings != nil {
		pauseState.manual, _ = settings.pause(false)
		properties.Paused, inputGeometry.paused = pauseState.manual, pauseState.manual
	}
	var childDPI uintptr
	var faultSent bool
	var writeSent bool
	var editorSent, editorVerified, fixtureCardSent bool
	var prior rectangle
	var pumpError error
	startupLimit := 24 * time.Second
	if verifyRecovery || mode == "smoke-editor" {
		startupLimit = 65 * time.Second
	} else if cefCandidate && mode == "desktop" {
		startupLimit = 45 * time.Second
	}
	startupDeadline := time.Now().Add(startupLimit)
	startupTimeout := time.AfterFunc(time.Until(startupDeadline), probe.cancel)
	defer startupTimeout.Stop()
	closeWindow := func(cause error) {
		pumpError = cause
		host.closing = true
	}
	if av != nil {
		defer av.detach(host)
	}
	if err := host.startPoll(func() {
		if ctx.Err() != nil {
			closeWindow(nil)
			return
		}
		select {
		case <-probe.finished:
			if (smoke || !shown) && !time.Now().Before(startupDeadline) {
				closeWindow(fmt.Errorf("%w за %s", errCEFStartupTimeout, startupLimit))
			} else if shown && probe.result != nil {
				closeWindow(errCEFRendererLost)
			} else {
				closeWindow(nil) // Причина завершения добавляется после closeAndWait.
			}
			return
		default:
		}
		if !validWindow(host.handle) || !host.desktopPlacementIntact() {
			closeWindow(errSurfaceLost)
			return
		}
		for range len(probe.events) {
			event := <-probe.events
			if failure := cefLoadFailure(event); failure != nil {
				closeWindow(failure)
				return
			}
			if session.handleSceneCommand(ctx, event, dir, shown, smoke, seen["scene-ready"], &supporters, av) {
				continue
			}
			if value, ok := strings.CutPrefix(event, "geometry "); ok {
				var revision uint64
				var scale float64
				if _, err := fmt.Sscanf(value, "%d %f", &revision, &scale); err == nil &&
					revision == inputGeometry.requested && hiddenChild != 0 &&
					math.Abs(scale-float64(controlDPI(hiddenChild))/baseWindowsDPI) < .01 {
					inputGeometry.applied, inputGeometry.scale = revision, scale
				}
				continue
			}
			log.Printf("CEF %d: %s", generation, event)
			if strings.HasPrefix(event, "fixture-profile-fail ") {
				closeWindow(fmt.Errorf("стенд импорта CEF: %s", event))
				return
			}
			if event == "scene-starting" {
				supporters.close()
				supporters = supportView{}
				// Импорт перезагружает страницу в том же HWND и процессе CEF.
				if host.onAV != nil {
					av.detach(host)
				}
				sentProperties = false
				sentRelease = nil
				fontApplied, tasksReady = false, false
				profileSettled.Store(false)
				for key := range seen {
					if key == "frame" || key == "dom" || key == "loaded" || key == "profile-settled" || strings.HasPrefix(key, "font ") || strings.HasPrefix(key, "tasks-") {
						delete(seen, key)
					}
				}
				delete(seen, "scene-ready")
				delete(seen, "profile-recovery")
				delete(seen, "host-applied")
				inputGeometry.applied = 0
			}
			seen[event] = true
			if number, ok := strings.CutPrefix(event, "created "); ok {
				parsed, _ := strconv.ParseUint(number, 10, 64)
				hiddenChild = uintptr(parsed)
				if !probeChild(hiddenChild, host.handle, probe.pid) {
					closeWindow(errors.New("CEF вернул чужой HWND или неверного родителя"))
					return
				}
			} else if number, ok := strings.CutPrefix(event, "renderer "); ok {
				parsed, _ := strconv.ParseUint(number, 10, 64)
				renderer = uintptr(parsed)
			} else if coordinates, ok := strings.CutPrefix(event, "button "); ok {
				clickAt = coordinates
			} else if event == "click" && clickedAt.IsZero() {
				clickedAt = time.Now()
			} else if event == "tasks-loading" || event == "tasks-stale" || event == "tasks-unavailable" {
				tasksReady = false
			} else if event == "profile-writing" {
				delete(seen, "profile-settled")
			} else if event == "profile-settled" {
				profileSettled.Store(true)
			} else if strings.HasPrefix(event, "tasks-revision ") {
				tasksReady = true
			} else if strings.HasPrefix(event, "font ") {
				fontApplied = true
			}
		}
		if fault == "cancel" && seen["sandbox-bootstrap"] && !earlyExit && !seen["dom"] && hiddenChild == 0 {
			posted, _, _ := postMessage.Call(trayWindow, wmCommand, trayCloseCommand, 0)
			earlyExit = posted != 0
			if earlyExit {
				sceneTrace{attempt: generation}.mark("cef.fixture.exit.request", nil)
			}
			return
		}
		if faultSent && fault == "renderer" && seen["renderer-exit"] {
			session.requestRetry()
			closeWindow(nil)
			return
		}
		if seen["renderer-exit"] {
			closeWindow(errCEFRendererLost)
			return
		}
		if seen["startup-failed"] || seen["initialization-failed"] || seen["origin-failed"] || seen["profile-failed"] || seen["scene-render-failed"] {
			closeWindow(errors.New("CEF сообщил об ошибке процесса, раздачи или профиля"))
			return
		}
		if full && !sentProperties && (seen["scene-ready"] || seen["profile-recovery"]) {
			body, _ := json.Marshal(properties)
			sentProperties = probe.send("deliver " + string(body))
		}
		ready := seen["dom"] || full && seen["host-applied"] && (seen["scene-ready"] && fontApplied || seen["profile-recovery"])
		if hiddenChild != 0 && ready && seen["loaded"] && !shown {
			if !smoke && !startupTimeout.Stop() {
				closeWindow(fmt.Errorf("%w за %s", errCEFStartupTimeout, startupLimit))
				return
			}
			if err := host.show(); err != nil {
				closeWindow(err)
				return
			}
			shown = true
			log.Printf("CEF %d: контейнер показан", generation)
			sceneTrace{attempt: generation}.mark("cef.hwnd.show", nil)
			if mode == "desktop" {
				if err := probeDesktopInput(host, probe, &inputGeometry); err != nil {
					closeWindow(err)
					return
				}
			}
			phase := wallpaperStatus{state: "active", attempt: generation}
			if seen["profile-recovery"] {
				phase = wallpaperStatus{state: "profile", detail: windowsText("Экран восстановления профиля", "Profile recovery screen", "Pantalla de recuperación del perfil"), attempt: generation}
			} else if pauseState.manual {
				phase = wallpaperStatus{state: "paused", attempt: generation}
			}
			session.setWallpaper(phase)
		}
		if shown {
			geometryChanged := false
			if seen["frame"] {
				if readyAt.IsZero() {
					*readyAt = time.Now()
				}
				av.allowMedia("первый кадр")
				if full && renderer != 0 && fontApplied && tasksReady && seen["loaded"] && seen["scene-ready"] && seen["host-applied"] && seen["profile-settled"] && !seen["profile-recovery"] && challenge != "" {
					channel.Report(challenge, productVersion, "ready", generation)
					challenge = ""
				}
				if session.onSceneReady != nil && seen["scene-ready"] && seen["host-applied"] && !seen["profile-recovery"] {
					session.onSceneReady()
					session.onSceneReady = nil
				}
			}
			if av != nil && host.onAV == nil && seen["scene-ready"] && seen["host-applied"] {
				// Новый документ получает свежий снимок, в том числе обложку текущего трека.
				av.attachTransport(host, func(message any) bool {
					body, err := json.Marshal(message)
					return err == nil && probe.send("deliver "+string(body))
				})
			}
			if host.onAV != nil {
				host.onAV()
			}
			if mode == "desktop" {
				monitor, monitorErr := cefTargetMonitor(settings)
				if monitorErr != nil {
					closeWindow(errors.Join(errSurfaceLost, monitorErr))
					return
				}
				geometryChanged = monitor.Name != mountedDisplay
				switching := placement.icons == 0 && geometryChanged
				if switching {
					sceneTrace{attempt: generation}.mark("cef.desktop.monitor.change", [2]string{mountedDisplay, monitor.Name})
					inputGeometry.cancel()
					if err := cefHideDesktopHost(host); err != nil {
						closeWindow(errors.Join(errCEFMonitorChanged, err))
						return
					}
					refreshErr := cefRefreshWindowsWallpaper()
					monitorBackgroundReloaded = refreshErr == nil
					sceneTrace{attempt: generation}.mark("cef.desktop.wallpaper.reload", monitorBackgroundReloaded)
					// Explorer может заменить WorkerW во время обновления фона. Тогда сцена открывается заново.
					if refreshErr != nil || !host.desktopPlacementIntact() ||
						!probeChild(hiddenChild, host.handle, probe.pid) {
						closeWindow(errors.Join(errCEFMonitorChanged, refreshErr))
						return
					}
				}
				wanted, boundsErr := clientBounds(placement.parent, monitor.Bounds)
				if boundsErr != nil {
					closeWindow(errors.Join(errSurfaceLost, boundsErr))
					return
				}
				if wanted != bounds {
					if err := host.move(wanted); err != nil {
						closeWindow(errors.Join(errSurfaceLost, err))
						return
					}
					bounds = wanted
				}
				if switching {
					if err := host.show(); err != nil {
						closeWindow(errors.Join(errCEFMonitorChanged, err))
						return
					}
					monitorBackgroundReloaded = false
					sceneTrace{attempt: generation}.mark("cef.desktop.monitor.retained", monitor.Name)
				}
				mountedDisplay = monitor.Name
				if settings != nil && seen["scene-ready"] {
					manual, automatic := settings.pause(fullscreen.on(monitor.Handle, placement.parent))
					next := pauseReasons{manual: manual, fullscreen: automatic}
					if next != pauseState {
						pauseState = next
						phase := "active"
						if manual {
							phase = "paused"
						} else if automatic {
							phase = "automatic"
						}
						session.setWallpaper(wallpaperStatus{state: phase, attempt: generation})
					}
				}
			}
			if mode != "desktop" && settings != nil && seen["scene-ready"] {
				manual, _ := settings.pause(false)
				if manual != pauseState.manual {
					pauseState.manual = manual
					phase := "active"
					if manual {
						phase = "paused"
					}
					session.setWallpaper(wallpaperStatus{state: phase, attempt: generation})
				}
			}
			if session != nil && sentProperties && seen["scene-ready"] {
				supporters.deliver(probe.send)
				if release := session.release.Load(); release != nil && release != sentRelease {
					body, _ := json.Marshal(map[string]any{"type": "dod-host-release", "release": release})
					if probe.send("deliver " + string(body)) {
						sentRelease = release
					}
				}
			}
			if paused := pauseState.manual || pauseState.fullscreen; paused != properties.Paused {
				next := properties
				next.Paused = paused
				body, _ := json.Marshal(next)
				if probe.send("deliver " + string(body)) {
					properties = next
					inputGeometry.paused = paused
					if paused && inputGeometry.cancel != nil {
						inputGeometry.cancel()
					}
				}
			}
			var bounds rectangle
			if ok, _, _ := getClientRect.Call(host.handle, uintptr(unsafe.Pointer(&bounds))); ok != 0 && prior != bounds {

				if probe.send(fmt.Sprintf("size %d %d 0", bounds.Right, bounds.Bottom)) {
					prior = bounds
					geometryChanged = true
				}
			}
			if mode == "desktop" {
				dpi := controlDPI(hiddenChild)
				geometryChanged = geometryChanged || dpi != childDPI
				childDPI = dpi
			}
			if geometryChanged || inputGeometry.requested != inputGeometry.applied && time.Since(inputGeometry.sent) >= time.Second {
				inputGeometry.refresh(probe)
			}
		}
		if smoke && shown && clickAt != "" && !clickSent {
			clickSent = probe.send("down "+clickAt+" 1") && probe.send("up "+clickAt+" 0")
			if clickSent {
				sceneTrace{attempt: generation}.mark("cef.fixture.click.sent", nil)
			}
		}
		fullReady := full && fontApplied && seen["scene-ready"] &&
			seen["click"] && (expectTasks && tasksReady || !expectTasks && seen["tasks-unavailable"])
		if mode == "smoke-2d" {
			fullReady = fullReady && seen["scene-render-2d"]
		}
		if verifyRecovery {
			fullReady = fullReady && seen["tasks-unavailable"] && seen["tasks-revision 1"] &&
				seen["tasks-stale"] && seen["tasks-revision 2"]
		}
		if mode == "smoke-go-write" {
			if fullReady && seen["tasks-revision 1"] && !writeSent {
				writeSent = probe.send("fixture-task-save")
			}
			fullReady = fullReady && seen["tasks-revision 2"]
		}
		if mode == "smoke-editor" {
			if fullReady && seen["tasks-revision 1"] && !editorSent {
				editorSent = probe.send("fixture-editor-open")
			}
			if bridge.editor.fixtureCardDone.Load() && !fixtureCardSent && seen["tasks-revision 2"] {
				fixtureCardSent = probe.send("fixture-card-done")
			}
			if seen["tasks-revision 4"] {
				bridge.editor.fixtureCardReturned.Store(true)
			}
			if !editorVerified {
				select {
				case err := <-bridge.editor.fixtureResult:
					if err != nil {
						closeWindow(err)
						return
					}
					editorVerified = true
				default:
				}
			}
			fullReady = fullReady && editorVerified && seen["tasks-revision 16"]
		}
		if mode == "smoke-profile" {
			if seen["fixture-profile-fail"] {
				closeWindow(errors.New("стенд импорта CEF не подтвердил перенос содержимого или свойств хоста"))
				return
			}
			if fullReady && profileFixture != "" && probe.send("fixture-profile "+profileFixture) {
				profileFixture = ""
			}
			fullReady = fullReady && seen["fixture-profile-pass"]
			if fullReady {
				appearance := bridge.editorAppearance()
				if appearance.Language != expectedProfile.Values.Language || appearance.Light != (expectedProfile.Values.Settings.Theme == "paper") {
					closeWindow(fmt.Errorf("стенд импорта CEF: редактор получил язык %s, светлая тема %t", appearance.Language, appearance.Light))
					return
				}
				log.Printf("Стенд импорта: редактор получил язык %s, светлая тема %t", appearance.Language, appearance.Light)
			}
		}
		prototypeReady := !full && seen["origin"] && seen["click"] &&
			(generation == 1 && seen["profile-new"] || generation > 1 && seen["profile-retained"])
		if smoke && !faultSent && shown && seen["frame"] && seen["sandbox-bootstrap"] && renderer != 0 && (fullReady || prototypeReady) {
			if fault == "hang" && time.Since(clickedAt) < 7*time.Second {
				return // Даём Chromium записать данные профиля до аварийного завершения.
			}
			if !probeSandbox(probe, renderer) {
				closeWindow(errors.New("Job не подтвердил низкий уровень целостности процесса renderer"))
				return
			}
			if fault != "" {
				faultSent = probe.send("fault")
				if fault == "hang" && faultSent {
					// Команда поступает на независимый HWND даже при блокировке очереди сцены.
					time.AfterFunc(250*time.Millisecond, func() {
						postMessage.Call(trayWindow, wmCommand, trayRetryCommand, 0)
						postMessage.Call(trayWindow, wmCommand, trayRetryCommand, 0)
					})
				}
			} else {
				closeWindow(nil)
			}
		}
	}); err != nil {
		return err
	}
	if mode == "desktop" && settings != nil {
		settings.setSceneWindow(host.handle)
		defer settings.setSceneWindow(0)
	}
	if err := host.messageLoop(); err != nil {
		return err
	}
	if host.destroyed && mode == "desktop" && ctx.Err() == nil && pumpError == nil {
		return errSurfaceLost
	}
	return pumpError
}

// Стендовые EXE могут подставить режим и относительный профиль при линковке.
var cefDefaultMode = "window"
var cefIsolated bool
var cefDefaultProfile string
var cefDeferStartupMedia string
var cefDefaultTasks string

func isLogonLaunch(args []string) bool {
	return install.Background(args)
}

const maxCEFRecoveries = 12

type cefRecovery struct {
	attempts       int
	startupRetried bool
}

// Таймаут до показа и потеря уже созданной поверхности имеют разные лимиты.
func (r *cefRecovery) retry(err error, desktopCandidate, integrated bool, readyAt time.Time) bool {
	if !readyAt.IsZero() && time.Since(readyAt) >= 30*time.Second {
		*r = cefRecovery{}
	}
	if errors.Is(err, errCEFStartupTimeout) {
		if !desktopCandidate || r.startupRetried {
			return false
		}
		r.startupRetried = true
		return true
	}
	temporary := errors.Is(err, errSurfaceLost) || errors.Is(err, errDesktopNotReady) || errors.Is(err, errCEFRendererLost)
	if !integrated || !temporary || r.attempts >= maxCEFRecoveries {
		return false
	}
	r.attempts++
	return true
}

func updateHost(candidate, installed bool, mode, version string) bool {
	_, err := productversion.Parse(version)
	return candidate && installed && mode == "desktop" && err == nil
}

// Проверка обновлений ждёт готовности сцены. При раннем выходе ждать запуска проверки не нужно.
func (session *desktopSession) prepareUpdates(ctx context.Context, bridge *cefTasksBridge, packageDir, profileDir string, logon bool) func() {
	trial := challenge != ""
	if trial {
		session.updateProblem("committing")
	}
	session.apply = func(id string) {
		if worker := session.worker.Load(); worker != nil {
			session.requestUpdate(ctx, bridge, logon, id, worker)
		}
	}
	var done chan struct{}
	session.onSceneReady = func() {
		done = make(chan struct{})
		go func() {
			defer close(done)
			if trial && !channel.WaitForCommit(ctx, filepath.Dir(packageDir)) {
				session.updateProblem("recovery")
				return
			}
			r, err := install.UpdateRecord(filepath.Dir(packageDir), productVersion)
			if err != nil {
				session.updateProblem("repair")
				log.Print("Обновления: установка не подтверждена")
				return
			}
			session.loadRelease(r, filepath.Dir(profileDir))
			worker, err := channel.NewWorker(ctx, filepath.Dir(profileDir), r)
			session.configureUpdates(ctx, bridge, r, worker)
			if err != nil {
				log.Print("Обновления: кеш недоступен")
				return
			}
			if worker != nil {
				worker.Run(ctx)
			}
		}()
	}
	return func() {
		session.stop()
		if done != nil {
			<-done
		}
		session.waitUpdates()
	}
}

func (session *desktopSession) waitForShell(ctx context.Context) {
	session.setWallpaper(wallpaperStatus{state: "starting", detail: windowsText("Ожидаю рабочий стол Windows", "Waiting for the Windows desktop", "Esperando al escritorio de Windows")})
	shellContext, cancel := context.WithTimeout(ctx, 30*time.Second)
	sceneTrace{}.mark("shell.begin", nil)
	err := waitForLogonShell(shellContext, 250*time.Millisecond, traceShellReady())
	cancel()
	sceneTrace{}.mark("shell.end", err == nil)
	if err != nil && ctx.Err() == nil {
		log.Printf("Не подтверждена готовность оболочки Windows: %v. Продолжаю запуск", err)
	}
}

func cefProbeMain(parent context.Context, mainAt time.Time, openSupport func(string) *support.Client) error {
	mode := flag.String("mode", cefDefaultMode, "desktop или window")
	profile := flag.String("profile", "", "отдельный профиль CEF")
	nativeData := flag.String("go-tasks-data", "", "отдельный каталог задач Go")
	hostBackup := flag.String("host-settings", "", "файл свойств Go-хоста")
	var allowAutostart, verifyRecovery bool
	if !cefCandidate {
		flag.BoolVar(&allowAutostart, "allow-autostart", false, "разрешить управление отдельной задачей Планировщика CEF")
		flag.BoolVar(&verifyRecovery, "verify-task-recovery", false, "проверить восстановление API на стенде")
	}
	args := os.Args[1:]
	logon := cefCandidate && isLogonLaunch(args)
	if logon {
		args = nil
	}
	if err := flag.CommandLine.Parse(args); err != nil {
		return err
	}
	if cefCandidate {
		if err := requireDesktopWindows(windows.RtlGetVersion().MajorVersion); err != nil {
			return err
		}
		if flag.NArg() != 0 {
			return errors.New("лишние аргументы запуска")
		}
		switch {
		case *mode == "window" && *profile != "" && *nativeData != "":
		case *mode == "desktop" && *profile == "" && *nativeData == "":
			local := os.Getenv("LOCALAPPDATA")
			if !filepath.IsAbs(local) {
				return hostNotice{errors.New(windowsText("Windows не предоставила каталог LOCALAPPDATA", "Windows did not provide the LOCALAPPDATA folder", "Windows no proporcionó la carpeta LOCALAPPDATA"))}
			}
			root := filepath.Join(local, "Day on Display")
			*profile = filepath.Join(root, "CEF Profile")
			*nativeData = filepath.Join(root, "Tasks")
			allowAutostart = true
		default:
			return errors.New("оконный запуск требует отдельные -profile и -go-tasks-data. Для обоев запустите приложение без этих аргументов")
		}
	}
	switch *mode {
	case "desktop", "window", "smoke", "smoke-2d", "smoke-go-write", "smoke-panel", "smoke-editor", "smoke-profile", "smoke-hang", "smoke-renderer", "smoke-cancel":
	default:
		return errors.New("неизвестный режим -mode")
	}
	smoke := !cefCandidate && strings.HasPrefix(*mode, "smoke")
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	if *profile == "" && cefDefaultProfile != "" {
		*profile = filepath.Join(filepath.Dir(executable), cefDefaultProfile)
	}
	if *profile == "" {
		return errors.New("укажите отдельный тестовый каталог -profile")
	}
	profileDir, err := filepath.Abs(*profile)
	if err != nil {
		return err
	}
	if installedHost && challenge == "" && len(args) > 0 {
		// Только для запуска с параметрами корневой EXE ждёт результат разбора.
		if _, err := os.Stdout.Write([]byte{1}); err != nil {
			return err
		}
		os.Stdout.Close()
	}
	cefIsolated = cefCandidate && *mode == "window"
	if cefCandidate {
		name := `Local\DayOnDisplay.Desktop`
		if cefIsolated {
			key, err := notestore.ProfileKey(profileDir)
			if err != nil {
				return fmt.Errorf("каталог профиля CEF: %w", err)
			}
			name += "." + key
		} else if activateRunningPanel(!logon) {
			return nil
		}
		lock, acquired, err := claimDesktopInstance(name)
		if err != nil {
			return err
		}
		if !acquired {
			if !cefIsolated {
				if logon {
					return nil
				}
				// Mutex может появиться раньше окна трея, которому передаём запрос.
				for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
					if activateRunningPanel(true) {
						return nil
					}
					time.Sleep(50 * time.Millisecond)
				}
				return hostNotice{errors.New(windowsText("Day on Display уже запускается. Панель пока недоступна", "Day on Display is starting. The panel is not available yet", "Day on Display se está iniciando. El panel aún no está disponible"))}
			}
			return hostNotice{errors.New(windowsText("Day on Display уже запущен с этим профилем", "Day on Display is already running with this profile", "Day on Display ya está en ejecución con este perfil"))}
		}
		defer windows.CloseHandle(lock)
	}
	packageDir := filepath.Dir(executable)
	full, integrated, editorIncluded := true, true, true
	if !cefCandidate {
		// Стендовые сборки по-прежнему могут содержать только минимальную сцену.
		_, sceneErr := os.Stat(filepath.Join(packageDir, "wallpaper", "index.html"))
		_, panelErr := os.Stat(filepath.Join(packageDir, "controls", "index.html"))
		_, editorErr := os.Stat(filepath.Join(packageDir, "editor", "tasks-editor.html"))
		full, integrated, editorIncluded = sceneErr == nil, sceneErr == nil && panelErr == nil, editorErr == nil
	}
	if *mode == "smoke-panel" && !integrated {
		return errors.New("режим smoke-panel требует комплекта 04")
	}
	if full && (*mode == "smoke-hang" || *mode == "smoke-cancel") {
		return errors.New("режимы smoke-hang и smoke-cancel доступны в минимальном комплекте 02")
	}
	if !full && *mode == "smoke-2d" {
		return errors.New("режим smoke-2d требует полной сцены")
	}
	if !smoke && *nativeData == "" && cefDefaultTasks != "" {
		*nativeData = filepath.Join(filepath.Dir(executable), cefDefaultTasks)
	}
	if *mode == "smoke-editor" && (!editorIncluded || *nativeData == "") {
		return errors.New("режим smoke-editor требует комплекта 06 и -go-tasks-data с отдельной копией")
	}
	if *nativeData != "" && !full {
		return errors.New("Go-хранилище требует полной сцены и отдельного каталога")
	}
	if *mode == "smoke-go-write" && *nativeData == "" {
		return errors.New("режим smoke-go-write требует -go-tasks-data с искусственной ревизией 1")
	}
	if verifyRecovery && (!full || *mode != "smoke" || *nativeData == "") {
		return errors.New("-verify-task-recovery требует полной сцены, режима smoke и отдельного комплекта задач")
	}
	properties := hostState{Type: "dod-host-state", FPS: 30, User: hostProperties{SettingsButton: "auto"}}
	if full && smoke {
		properties.User.SettingsButton = "always"
	}
	if *hostBackup != "" {
		properties.User, properties.FPS, err = readBackupHost(*hostBackup)
		if err != nil {
			return err
		}
	}
	var profileFixture string
	if *mode == "smoke-profile" {
		if !full || *hostBackup == "" {
			return errors.New("режим smoke-profile требует полной сцены и -host-settings с тестовым экспортом")
		}
		data, err := os.ReadFile(*hostBackup)
		if err != nil || len(data) > 2*1024*1024 {
			return errors.New("не удалось прочитать тестовый экспорт профиля")
		}
		var compact bytes.Buffer
		if err := json.Compact(&compact, data); err != nil {
			return fmt.Errorf("разобрать тестовый экспорт профиля: %w", err)
		}
		profileFixture = compact.String()
	}
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		return err
	}
	if installedHost && filepath.Base(profileDir) == "CEF Profile" && *nativeData == filepath.Join(filepath.Dir(profileDir), "Tasks") {
		profileLock, e := install.LockProfile(filepath.Dir(profileDir))
		if e == nil {
			defer windows.CloseHandle(profileLock)
		}
		var seal func() error
		if e == nil {
			seal, e = channel.OpenSession(filepath.Dir(profileDir), filepath.Dir(packageDir), &openProfile, challenge)
		}
		if e != nil {
			problem := channel.ProfileProblem(e)
			if logon && challenge == "" {
				messageBox.Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(problem.Error()))), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Day on Display"))), 0x30)
			}
			return hostNotice{problem}
		}
		defer func() {
			if liveJobs.Load() == 0 && !unsafeExit.Load() && profileSettled.Load() {
				if e := seal(); e != nil {
					log.Print("Профиль не подтверждён: ", e)
				} else {
					sealed = true
				}
			}
		}()
	}
	marker := filepath.Join(profileDir, "dod-cef-probe.profile")
	if _, err := os.Stat(marker); errors.Is(err, os.ErrNotExist) {
		contents, err := os.ReadDir(profileDir)
		if err != nil {
			return err
		}
		if len(contents) != 0 {
			return hostNotice{errors.New(windowsText("Папка профиля занята неизвестными файлами. Сохраните её содержимое", "The profile folder contains unrecognized files. Keep its contents", "La carpeta del perfil contiene archivos desconocidos. Conserva su contenido"))}
		}
		if err := os.WriteFile(marker, []byte("Day on Display CEF probe\n"), 0600); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	beforeOpen := time.Now()
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	if !cefIsolated {
		logPath := filepath.Join(profileDir, "probe.log")
		if cefCandidate {
			logPath = filepath.Join(profileDir, "startup.log")
		}
		output, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			return err
		}
		defer output.Close()
		log.SetOutput(output)
		if integrated {
			log.SetOutput(io.MultiWriter(output, &sessionJournal))
		}
		startupLog.SetOutput(output)
	}
	opened := time.Now()
	launchName := "проба CEF"
	if cefCandidate {
		launchName = "Day on Display CEF"
	}
	startupLog.Printf("Хост: %s, PID %d", launchName, os.Getpid())
	beginStartup(launchName, mainAt, beforeOpen, opened, time.Now())
	log.Printf("%s %s, PID %d, режим %s", launchName, runtime.GOARCH, os.Getpid(), *mode)
	if setProcessDPIContext.Find() == nil {
		setProcessDPIContext.Call(perMonitorV2)
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ctx, stop := context.WithCancel(parent)
	defer stop()
	bridge := newCEFTasksBridge(*nativeData)
	session := &desktopSession{stop: stop}
	if cefCandidate {
		session.support = openSupport(filepath.Join(filepath.Dir(profileDir), "Support"))
	}
	if updateHost(cefCandidate, installedHost, *mode, productVersion) {
		finishUpdates := session.prepareUpdates(ctx, bridge, packageDir, profileDir, logon)
		defer finishUpdates()
	}
	if installedHost && openProfile.Directory != "" && !openProfile.Clean {
		bridge.state.Store(apiOffline)
		close(bridge.firstAttempt)
	} else if *nativeData != "" {
		done := make(chan struct{})
		go func() { defer close(done); bridge.runStore(ctx) }()
		defer func() { stop(); <-done }()
	}
	if *nativeData != "" && editorIncluded {
		key, err := notestore.ProfileKey(*nativeData)
		if err != nil {
			if *mode == "smoke-editor" {
				return fmt.Errorf("подготовить профиль редактора: %w", err)
			}
			bridge.editorSetupFailed = true
			log.Printf("CEF: подготовить профиль редактора: %v", err)
		} else {
			done := make(chan struct{})
			editor := &cefEditor{dir: filepath.Dir(executable), profile: filepath.Join(profileDir, "editor"), scope: key,
				bridge: bridge, requests: make(chan cefEditorRequest, 8), exitRequests: make(chan editorExitRequest), done: done,
				fixture: *mode == "smoke-editor"}
			bridge.editor = editor
			session.allowTrayExit = func() bool {
				if !editor.prepareExit(ctx) {
					return false
				}
				bridge.frozen.Store(true)
				return true
			}
			if editor.fixture {
				editor.fixtureResult = make(chan error, 1)
			}
			go func() {
				defer close(done)
				err := editor.run(ctx)
				if editor.fixture {
					editor.fixtureResult <- err
				}
				if err != nil {
					log.Printf("CEF: окно редактора: %v", err)
				}
			}()
			defer func() { stop(); <-done }()
		}
	}
	session.setWallpaper(wallpaperStatus{state: "starting", detail: windowsText("Запускаю обои", "Starting wallpaper", "Iniciando el fondo")})
	var settings *cefDesktopSettings
	var av *desktopAV
	if *mode == "smoke-panel" {
		return runCEFPanel(ctx, stop, &desktopApp{session: session}, filepath.Dir(executable), profileDir, bridge,
			&cefDesktopSettings{displays: loadDesktopDisplays(profileDir)}, true, false)
	}
	var trayWindow uintptr
	if !smoke || *mode == "smoke-hang" || *mode == "smoke-cancel" {
		if !smoke && !cefCandidate {
			if activateRunningPanel(false) {
				return errors.New("для пробы завершите рабочий экземпляр Day on Display в тестовом сеансе")
			}
			lock, acquired, err := claimDesktopInstance(`Local\DayOnDisplay.Desktop`)
			if err != nil {
				return err
			}
			if !acquired {
				return errors.New("хост уже запущен")
			}
			defer windows.CloseHandle(lock)
		}
		trayCtx, stopTray := context.WithCancel(context.Background())
		defer stopTray()
		ready, finished := make(chan struct{}), make(chan error, 1)
		tray := &desktopTray{ctx: trayCtx, session: session}
		if editor := bridge.editor; editor != nil {
			tray.openEditor = func() {
				go func() {
					if err := editor.open(ctx); err != nil {
						log.Printf("CEF: открыть редактор из трея: %v", err)
					}
				}()
			}
		}
		if smoke || cefIsolated {
			tray.notifyIcon = func(uintptr, *notifyIconData) bool { return true }
		}
		if cefIsolated {
			tray.windowName = "DayOnDisplay.CEF.IsolatedTray"
		}
		go func() { finished <- tray.run(ready) }()
		select {
		case err := <-finished:
			return err
		case <-ready:
			trayWindow = tray.window
		}
		defer func() { stopTray(); <-finished }()
	}
	if integrated && !smoke {
		settings = &cefDesktopSettings{displays: loadDesktopDisplays(profileDir), autoPause: true}
		av = startDesktopAV(ctx, false, cefDeferStartupMedia == "on")
		defer func() { stop(); <-av.done }()
	}
	if settings != nil {
		app := &desktopApp{session: session}
		if cefCandidate && !cefIsolated && !logon {
			session.showPanel()
		}
		if allowAutostart {
			scriptName := "Autostart-DayOnDisplay-CEF.ps1"
			if cefCandidate {
				scriptName = "Autostart-DayOnDisplay.ps1"
			}
			script := filepath.Join(filepath.Dir(executable), scriptName)
			app.autostart = &desktopAutostart{ctx: ctx, script: script}
			if installedHost {
				app.autostart.installRoot = filepath.Dir(packageDir)
			}
		}
		panelDone := make(chan struct{})
		go func() {
			defer close(panelDone)
			if err := runCEFPanel(ctx, stop, app, filepath.Dir(executable), profileDir, bridge, settings, false, cefIsolated); err != nil {
				log.Printf("CEF: создать окно управления: %v", err)
			}
		}()
		defer func() { stop(); <-panelDone }()
	}
	if logon {
		session.waitForShell(ctx)
	}
	var recovery cefRecovery
	for generation := 1; ctx.Err() == nil; generation++ {
		var readyAt time.Time
		attempt := session.beginScene(ctx)
		session.setWallpaper(wallpaperStatus{state: "starting", detail: windowsText("Запускаю обои", "Starting wallpaper", "Iniciando el fondo"), attempt: generation})
		err := runCEFWindow(attempt, session, filepath.Dir(executable), profileDir, *mode, generation, trayWindow,
			full, bridge, *nativeData != "", verifyRecovery, properties, settings, av, profileFixture, &readyAt)
		session.finishScene()
		if smoke {
			if err != nil || full && *mode != "smoke-renderer" || generation == 2 {
				return err
			}
			continue
		}
		if ctx.Err() != nil {
			return nil
		}
		if session.retryRequested() || errors.Is(err, errCEFMonitorChanged) {
			recovery = cefRecovery{}
			continue
		}
		if err == nil {
			return nil
		}

		var until time.Time
		if recovery.retry(err, cefCandidate && *mode == "desktop", integrated, readyAt) {
			if errors.Is(err, errCEFStartupTimeout) {
				log.Printf("Один автоматический повтор запуска обоев: %v", err)
			} else {
				log.Printf("Повтор сцены CEF (%d/%d): %v", recovery.attempts, maxCEFRecoveries, err)
			}
			session.setWallpaper(wallpaperStatus{state: "recovering", detail: hostErrorText(err, true), attempt: generation})
			until = time.Now().Add(time.Second)
		} else {
			log.Print(err)
			if challenge != "" && !errors.Is(err, errSurfaceLost) && !errors.Is(err, errDesktopNotReady) && !errors.Is(err, errCEFStartupTimeout) {
				return err
			}
			av.allowMedia("сцена завершилась с ошибкой")
			session.setWallpaper(wallpaperStatus{state: "error", detail: hostErrorText(err, true) + windowsText(". Повторите запуск из трея", ". Retry from the system tray", ". Vuelve a intentarlo desde la bandeja del sistema"), attempt: generation})
		}
		pumpDesktopMessages(ctx, stop, until, session.retryRequested)
		if session.retryRequested() {
			recovery = cefRecovery{}
		}
	}
	return nil
}

// Упаковщик передаёт проверенную версию через -ldflags. Прямой go build остаётся локальным.
var productVersion = productversion.Local
var installedHost, sealed bool
var openProfile install.ProfileState
var ownerLock windows.Handle
var challenge string
var liveJobs atomic.Int32
var unsafeExit, profileSettled atomic.Bool
var resumeStage string
var resumeBackground bool

func main() {
	if cefCandidate {
		if len(os.Args) == 2 && os.Args[1] == "--version" {
			fmt.Println(productVersion)
			return
		}
		exe, err := os.Executable()
		if err != nil {
			log.Fatal(err)
		}
		owner, err := install.Accept(exe)
		if err != nil {
			log.Fatal(err)
		}
		if owner != 0 {
			installedHost = true
			ownerLock = owner
			challenge = channel.TakeChallenge()
			defer windows.CloseHandle(owner)
		}
		cefDefaultMode = "desktop"
		if err := windows.SetPriorityClass(windows.CurrentProcess(), windows.NORMAL_PRIORITY_CLASS); err != nil {
			log.Printf("Не удалось задать обычный приоритет процесса Day on Display: %v", err)
		}
	}
	// Локальная сборка и лабораторные комплекты не обращаются к рабочему списку.
	openSupport := func(dir string) *support.Client {
		if _, err := productversion.ParseRelease(productVersion); err != nil {
			return nil
		}
		return support.New(dir)
	}
	if err := cefProbeMain(context.Background(), time.Now(), openSupport); err != nil {
		if challenge != "" {
			channel.Report(challenge, productVersion, "failed", 0)
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, err)
		if (cefCandidate || cefDefaultProfile != "") && len(os.Args) == 1 {
			messageBox.Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(hostErrorText(err, false)))),
				uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Day on Display CEF"))), 0x10)
		}
		os.Exit(1)
	}
	if challenge != "" {
		channel.Report(challenge, productVersion, "closed", 0)
	}
	if installedHost && sealed && resumeStage != "" {
		exe, e := os.Executable()
		if e == nil {
			e = install.Restart(filepath.Dir(filepath.Dir(exe)), resumeStage, resumeBackground, ownerLock)
		}
		if e != nil {
			log.Print(e)
		}
	}
}

func cefJobProcesses(job windows.Handle) ([]uintptr, error) {
	var list struct {
		assigned, count uint32
		ids             [64]uintptr
	}
	const processIDs = 3 // JobObjectBasicProcessIdList
	err := windows.QueryInformationJobObject(job, processIDs, uintptr(unsafe.Pointer(&list)), uint32(unsafe.Sizeof(list)), nil)
	if err != nil {
		return nil, fmt.Errorf("получить список процессов CEF: %w", err)
	}
	return list.ids[:list.count], nil
}
