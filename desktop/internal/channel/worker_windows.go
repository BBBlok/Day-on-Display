package channel

import (
	"context"
	"errors"
	"maps"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/windows"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
)

// Status не даёт права запуска. Подготовка и применение повторно проверяют файлы.
type Status struct {
	CheckError                                  error
	CheckFailed                                 bool
	Installed, Channel, Version                 string
	Pending, Downloaded, AutoCheck, AutoInstall bool
	Attempt, Success                            time.Time
	Cursor                                      Cursor
	Ready                                       Preparation
}

// До выхода используется уже открытый Store, после выхода запускатель повторяет
// полную проверку с новым владельцем и подтверждением закрытого профиля.
func (w *Worker) Preflight(ctx context.Context, id string, profile install.ProfileState, store *notestore.Store) error {
	w.op.Lock()
	defer w.op.Unlock()
	st := w.Status()
	if id == "" || st.Ready.ID != id || store == nil {
		return errors.New("нет готового обновления")
	}
	_, s, _, err := w.downloaded(ctx, st.Cursor)
	if err != nil {
		if ctx.Err() == nil && w.current.AutoCheck && !w.Status().Downloaded {
			w.reschedule()
		}
		return err
	}
	if w.state.Stage == nil {
		return errors.New("нет подготовленного выпуска")
	}
	if err = w.resume(ctx, s); err != nil {
		if ctx.Err() == nil && w.current.AutoCheck {
			w.reschedule()
		}
		return err
	}
	return s.compatible(w.current, false, store, profile)
}

type Worker struct {
	source      Verifier
	current     install.Record
	cache       cache
	state       history
	preview     Verified
	status      atomic.Value
	op          sync.Mutex
	interrupt   sync.Mutex
	cancel      context.CancelFunc
	wake        chan struct{}
	now         func() time.Time
	verifiedID  string
	checkFailed bool
	checkError  error
	guard       func(Verified) error
}

// Общая конфигурация для хоста, запускателя и удаления.
func NewWorker(ctx context.Context, root string, r install.Record) (*Worker, error) {
	if PublicReleaseCheck() != nil {
		return nil, nil
	}
	return production.open(ctx, root, r)
}
func (v Verifier) open(ctx context.Context, root string, r install.Record) (*Worker, error) {
	version, err := v.parseVersion(r.Version)
	if !v.ready() || err != nil || version.Channel != r.Channel || !validHash(r.PayloadHash) || r.Schema != 1 || !r.Protocol.Supported() {
		return nil, nil
	}
	c, h, err := openCache(root, r.ID)
	if err != nil {
		return nil, err
	}
	saved, err := c.readHistory(r.ID, "revisions.json")
	if err != nil {
		return nil, err
	}
	for ch, cur := range saved.Cursors {
		if err := advanceCursor(h.Cursors, ch, cur); err != nil {
			return nil, err
		}
	}
	if r.OriginalHash != "" && (r.Root != "" || !v.laboratory) {
		signed, err := v.installedProof(r)
		if err != nil {
			return nil, err
		}
		if err = advanceCursor(h.Cursors, r.Channel, signed.Cursor()); err != nil {
			return nil, err
		}
	}
	if !maps.Equal(saved.Cursors, h.Cursors) {
		if err = c.saveRevisions(ctx, h); err != nil {
			return nil, err
		}
	}
	w := &Worker{source: v, current: r, cache: c, state: h, wake: make(chan struct{}, 1), now: time.Now}
	w.publish(false)
	if h.Stage == nil {
		// Временная блокировка старых файлов не мешает открыть приложение.
		_ = c.retryCleanup(r, v)
	}
	if len(h.Body) > 0 || len(h.Signature) > 0 || h.Pending != nil {
		s, err := w.selection()
		if err != nil {
			h.Body, h.Signature, h.Pending = nil, nil, nil
			if err = w.commit(ctx, h); err != nil {
				return nil, err
			}
		} else {
			w.publish(c.verified(ctx, s))
			if h.Stage != nil && w.Status().Downloaded {
				if err = w.resume(ctx, s); err != nil && ctx.Err() != nil {
					return nil, ctx.Err()
				}
			}
		}
	}
	return w, nil
}

func advanceCursor(cursors map[string]Cursor, ch string, next Cursor) error {
	old := cursors[ch]
	if old.Revision == next.Revision && old != next {
		return errors.New("расхождение сохранённых ревизий")
	}
	if old.Revision < next.Revision {
		cursors[ch] = next
	}
	return nil
}

func (w *Worker) Status() Status { return w.status.Load().(Status) }
func (w *Worker) destination() string {
	if p := w.state.Pending; p != nil {
		return p.Destination.Channel
	}
	if w.state.Waiting != "" {
		return w.state.Waiting
	}
	return w.current.Channel
}
func (w *Worker) selection() (Selection, error) {
	ch := w.destination()
	cur := w.state.Cursors[ch]
	if cur == (Cursor{}) {
		return Selection{}, errors.New("нет проверенной ревизии")
	}
	v, err := w.source.Verify(ch, cur, w.state.Body, w.state.Signature)
	if err != nil {
		return Selection{}, err
	}
	s, err := v.Select(w.current, cur, w.state.Pending)
	if err == nil && w.state.Rejected[ch] == s.target.PayloadSHA256 {
		return Selection{}, errors.New("выпуск уже откатывался")
	}
	return s, err
}
func (w *Worker) publish(downloaded bool) {
	ch := w.destination()
	st := Status{CheckError: w.checkError, CheckFailed: w.checkFailed, Installed: w.current.Channel, Channel: ch, Pending: w.state.Pending != nil, AutoCheck: w.current.AutoCheck, AutoInstall: w.current.AutoInstall, Attempt: w.state.Attempt, Success: w.state.Success, Cursor: w.state.Cursors[ch]}
	if s, err := w.selection(); err == nil {
		st.Version = s.release.Version
		st.Downloaded = downloaded
		if p := w.state.Stage; downloaded && p != nil && p.ID == w.verifiedID && p.Cursor == st.Cursor && p.ReadyAt > 0 {
			st.Ready = *p
		}
	}
	w.status.Store(st)
}
func (w *Worker) commit(ctx context.Context, h history) error {
	oldStage := w.state.Stage
	ch := w.current.Channel
	if h.Pending != nil {
		ch = h.Pending.Destination.Channel
	}
	if p := h.Stage; p != nil && (len(h.Body) == 0 || p.Cursor != h.Cursors[ch] || p.SourceHash != w.current.PayloadHash) {
		h.Stage = nil
	}
	discard := oldStage != nil && (h.Stage == nil || h.Stage.ID != oldStage.ID)
	if discard {
		if err := w.cache.queueCleanup(w.state.stageJournal(w.current)); err != nil {
			return err
		}
	}
	if err := w.cache.save(ctx, h); err != nil {
		return err
	}
	changed := !maps.Equal(h.Cursors, w.state.Cursors)
	old := w.Status()
	w.state = h
	if discard {
		w.verifiedID = ""
	}
	w.publish(old.Downloaded && old.Cursor == h.Cursors[w.destination()])
	if discard {
		// Отмена уже сохранена. Повтору уборки не нужно согласие на установку.
		_ = w.cache.retryCleanup(w.current, w.source)
	}
	if changed {
		return w.cache.saveRevisions(ctx, h)
	}
	return nil
}

// Сетевые операции сериализованы. Изменение выбора прерывает транспорт до
// ожидания блокировки, поэтому поздний ответ не перезапишет новый выбор.
func (w *Worker) operation(parent context.Context) (context.Context, func()) {
	w.op.Lock()
	ctx, cancel := context.WithCancel(parent)
	w.interrupt.Lock()
	w.cancel = cancel
	w.interrupt.Unlock()
	return ctx, func() {
		cancel()
		w.interrupt.Lock()
		w.cancel = nil
		w.interrupt.Unlock()
		w.op.Unlock()
	}
}
func (w *Worker) interruptRequest() {
	w.interrupt.Lock()
	if w.cancel != nil {
		w.cancel()
	}
	w.interrupt.Unlock()
}
func (w *Worker) reschedule() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// SetAutomatic получает настройки после их сохранения владельцем установки.
func (w *Worker) SetAutomatic(check, apply bool) {
	if !check {
		w.interruptRequest()
	}
	w.op.Lock()
	defer w.op.Unlock()
	changed := check != w.current.AutoCheck
	w.current.AutoCheck, w.current.AutoInstall = check, apply
	if !check {
		w.checkFailed, w.checkError = false, nil
	}
	w.publish(w.Status().Downloaded)
	if changed {
		w.reschedule()
	}
}

func (w *Worker) fetch(ctx context.Context, ch string, preview bool) (Verified, error) {
	h := w.state
	h.Attempt = w.now().UTC()
	if err := w.commit(ctx, h); err != nil {
		return Verified{}, err
	}
	v, err := w.source.Fetch(ctx, ch, h.Cursors[ch])
	if err != nil {
		if !preview && ctx.Err() == nil {
			w.checkFailed = true
			w.checkError = err
			w.publish(w.Status().Downloaded)
		}
		return Verified{}, err
	}
	if !preview {
		w.checkFailed = false
		w.checkError = nil
	}
	h, problem := w.nextHistory(h, ch, v, preview)
	if !preview {
		w.checkError = problem
	}
	if err = w.commit(ctx, h); err != nil {
		return Verified{}, err
	}
	return v, nil
}

// Ошибка выбора относится к статусу канала. Проверенную ревизию сохраняем и при отказе.
func (w *Worker) nextHistory(h history, ch string, v Verified, preview bool) (history, error) {
	h.Success = w.now().UTC()
	h.Cursors = maps.Clone(h.Cursors)
	cursor := v.Cursor()
	h.Cursors[ch] = cursor
	if preview {
		return h, nil
	}
	h.Body, h.Signature = nil, nil
	// Предпочтение переживает пустой канал, разрешение привязано к конкретным байтам.
	if h.Pending != nil && h.Pending.Destination != cursor && w.guard != nil {
		h.Pending = nil
		h.Waiting = ch
	}
	if h.Waiting != "" {
		if _, ok := v.Release(); !ok {
			return h, ErrEmpty
		}
		if w.guard == nil {
			return h, ErrIncompatible
		}
		if err := w.guard(v); err != nil {
			return h, err
		}
		a := w.current
		h.Pending = &Consent{a.ID, a.Architecture, a.Version, a.Channel, a.PayloadHash, cursor}
	}
	target, err := v.Select(w.current, cursor, h.Pending)
	if err != nil || h.Rejected[ch] == target.target.PayloadSHA256 {
		h.Pending = nil
		if h.Waiting != "" {
			return h, ErrRejected
		}
		return h, nil
	}
	h.Waiting = ""
	h.Body, h.Signature = v.SignedPair()
	return h, nil
}

var ErrEmpty = errors.New("канал пока пуст")
var ErrRejected = errors.New("выпуск недоступен для перехода")
var ErrUnsettled = errors.New("ожидается сохранение данных")

// Хост устанавливает проверку открытого профиля до запуска фоновой проверки.
func (w *Worker) SetProfileCheck(check func(Verified) error) {
	w.op.Lock()
	defer w.op.Unlock()
	w.guard = check
}

var ErrPreparation = errors.New("не удалось подготовить переход")

// Prefer сохраняет выбор до обращения к сети. Наличие выбранного канала
// само по себе не разрешает ни подготовку, ни замену установленного приложения.
func (w *Worker) Prefer(ctx context.Context, ch string) error {
	w.interruptRequest()
	ctx, done := w.operation(ctx)
	defer done()
	if !validChannel(ch) || ch == w.current.Channel || w.guard == nil || w.state.Pending != nil {
		return errors.New("недоступный выбор канала")
	}
	h := w.state
	h.Waiting = ch
	h.Body, h.Signature = nil, nil
	w.preview = Verified{}
	w.checkFailed, w.checkError = false, nil
	if err := w.commit(ctx, h); err != nil {
		return err
	}
	_, err := w.fetch(ctx, ch, false)
	if err == nil && ctx.Err() == nil && w.state.Pending != nil {
		if w.current.AutoCheck {
			w.reschedule()
		} else {
			// Разовый запрос из панели. Фоновые проверки остаются выключенными.
			if err := w.downloadSelection(ctx); err != nil {
				return ErrPreparation
			}
			if err := w.prepare(ctx, w.state.Pending.Destination); err != nil {
				return ErrPreparation
			}
		}
	}
	if err != nil && w.checkError == nil && ctx.Err() == nil {
		return err
	}
	return nil
}

// Preview только для выбора другого канала. Не заменяет ожидающий комплект.
func (w *Worker) Preview(ctx context.Context, ch string) (Verified, error) {
	if !validChannel(ch) {
		return Verified{}, errors.New("неизвестный канал")
	}
	if st := w.Status(); ch == st.Installed || ch == st.Channel {
		return Verified{}, errors.New("канал уже выбран")
	}
	w.interruptRequest()
	ctx, done := w.operation(ctx)
	defer done()
	w.preview = Verified{}
	if ch == w.current.Channel || ch == w.destination() {
		return Verified{}, errors.New("канал уже выбран")
	}
	v, err := w.fetch(ctx, ch, true)
	if err == nil {
		w.preview = v
	}
	return v, err
}
func (w *Worker) CancelPreview() {
	w.interruptRequest()
	w.op.Lock()
	w.preview = Verified{}
	w.op.Unlock()
}

// Choose с нулевым Cursor отменяет уже подтверждённый переход.
func (w *Worker) Choose(ctx context.Context, cur Cursor) error {
	w.interruptRequest()
	w.op.Lock()
	defer w.op.Unlock()
	h := w.state
	if cur == (Cursor{}) {
		if h.Pending == nil && h.Waiting == "" {
			return nil
		}
		h.Pending, h.Body, h.Signature = nil, nil, nil
		h.Waiting = ""
		w.checkFailed, w.checkError = false, nil
	} else {
		if cur != w.preview.Cursor() || cur != h.Cursors[cur.Channel] {
			return errors.New("выбор устарел")
		}
		a := w.current
		p := &Consent{a.ID, a.Architecture, a.Version, a.Channel, a.PayloadHash, cur}
		if target, err := w.preview.Select(a, cur, p); err == nil && h.Rejected[cur.Channel] == target.target.PayloadSHA256 {
			return errors.New("выпуск уже откатывался")
		} else if err != nil {
			return err
		}
		h.Pending = p
		h.Waiting = ""
		h.Body, h.Signature = w.preview.SignedPair()
		w.checkFailed, w.checkError = false, nil
	}
	if err := w.commit(ctx, h); err != nil {
		return err
	}
	w.preview = Verified{}
	w.reschedule()
	return nil
}

func (w *Worker) check(ctx context.Context) error {
	ctx, done := w.operation(ctx)
	defer done()
	if !w.current.AutoCheck {
		return nil
	}
	if w.state.Stage == nil {
		_ = w.cache.retryCleanup(w.current, w.source)
	}
	if _, err := w.fetch(ctx, w.destination(), false); err != nil {
		return err
	}
	if len(w.state.Body) == 0 {
		return nil
	}
	return w.packageResult(ctx, w.downloadSelection(ctx), ErrDownload)
}

var (
	ErrDownload = errors.New("не удалось загрузить или проверить установщик")
	ErrNoSpace  = errors.New("недостаточно места для обновления")
)

// Панель получает только категорию сбоя. Исходная ошибка может содержать путь или URL.
func (w *Worker) packageResult(ctx context.Context, err, phase error) error {
	if ctx.Err() == nil && (err != nil || w.checkError != nil) {
		w.checkError = nil
		if err != nil {
			w.checkError = phase
			if errors.Is(err, windows.ERROR_DISK_FULL) || errors.Is(err, windows.ERROR_HANDLE_DISK_FULL) {
				w.checkError = ErrNoSpace
			}
		}
		w.publish(w.Status().Downloaded)
	}
	return err
}

func (w *Worker) downloadSelection(ctx context.Context) error {
	s, err := w.selection()
	if err != nil {
		return err
	}
	if !w.cache.verified(ctx, s) {
		if err = ctx.Err(); err != nil {
			return err
		}
		w.verifiedID = ""
		w.publish(false)
		if err = w.cache.download(ctx, s); err != nil {
			return err
		}
	}
	w.publish(true)
	if w.Status().Ready.ID != "" {
		// Даже прежний индекс не гарантирует сохранность файлов. При отказе
		// resume снимает Ready, и фоновый цикл сам переходит к Prepare.
		_ = w.resume(ctx, s)
	}
	return ctx.Err()
}

// Downloaded повторно проверяет текущую цель и файл под блокировкой.
// Потребитель обязан исключить замену файла между проверкой и использованием.
func (w *Worker) Downloaded(ctx context.Context, expected Cursor) (Verified, Selection, string, error) {
	w.op.Lock()
	defer w.op.Unlock()
	return w.downloaded(ctx, expected)
}

func (w *Worker) downloaded(ctx context.Context, expected Cursor) (Verified, Selection, string, error) {
	st := w.Status()
	if !st.Downloaded || st.Cursor != expected {
		return Verified{}, Selection{}, "", errors.New("нет загрузки для выбранной ревизии")
	}
	v, err := w.source.Verify(st.Channel, expected, w.state.Body, w.state.Signature)
	if err != nil {
		return Verified{}, Selection{}, "", err
	}
	s, err := v.Select(w.current, expected, w.state.Pending)
	if err != nil {
		return Verified{}, Selection{}, "", err
	}
	if !w.cache.verified(ctx, s) {
		if ctx.Err() != nil {
			return Verified{}, Selection{}, "", ctx.Err()
		}
		w.verifiedID = ""
		w.publish(false)
		return Verified{}, Selection{}, "", errors.New("скачанный установщик не прошёл проверку")
	}
	return v, s, w.cache.setupPath(), nil
}

func (w *Worker) Run(ctx context.Context) {
	w.loop(ctx, time.After, func() time.Duration { return rand.N(10*time.Minute) - 5*time.Minute })
}

// Часы UTC учитывают время сна, ограниченное ожидание не пропустит срок
// на Windows, где таймер мог приостанавливаться до пробуждения.
func (w *Worker) loop(ctx context.Context, after func(time.Duration) <-chan time.Time, jitter func() time.Duration) {
	due := w.now().UTC().Add(3 * time.Minute)
	retry := 0
	for ctx.Err() == nil {
		var timer <-chan time.Time
		if w.Status().AutoCheck {
			delay := due.Sub(w.now().UTC())
			if delay <= 0 {
				err := w.check(ctx)
				if st := w.Status(); err == nil && st.AutoCheck && st.Downloaded && st.Ready.ID == "" {
					err = w.Prepare(ctx, st.Cursor)
				}
				pause := 6*time.Hour + jitter()
				if err != nil && retry < 2 {
					pause = []time.Duration{5 * time.Minute, 30 * time.Minute}[retry]
					retry++
				} else {
					retry = 0
				}
				due = w.now().UTC().Add(pause)
				continue
			}
			timer = after(min(delay, time.Minute))
		}
		select {
		case <-ctx.Done():
			return
		case <-w.wake:
			retry = 0
			due = w.now().UTC()
		case <-timer:
		}
	}
}
