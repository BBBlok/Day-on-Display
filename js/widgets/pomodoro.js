import { clamp } from '../core/math.js';
import { fromHTML, load, store, dayKey } from '../ui/tool-pill.js';
// Помодоро владеет фазой, сроком завершения и дневным счётчиком; восстановление не повторяет пропущенный сигнал.
  export function initPomodoro({ I, pill: toolkit, chime: playChime, onFrame, subscribe: subscribeSettings, settings: settingsState }) {

    const tr = I.t, msg = I.message;
    const pad = (n) => String(n).padStart(2, '0');
    const set = settingsState;
    const { ToolPill, h } = toolkit;
    const chime = playChime;
    const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
    // Помодоро

    const ringIcon = fromHTML(`<svg viewBox="0 0 24 24" class="ic-ring">
    <circle class="ring-track" cx="12" cy="12" r="9"/>
    <circle class="ring-arc" cx="12" cy="12" r="9" pathLength="100" transform="rotate(-90 12 12)"/>
    <circle class="ring-dot" cx="12" cy="12" r="2.2"/>
  </svg>`);

    const timer = new ToolPill({ kind: 'timer', cardW: 328, cardH: 168, icon: ringIcon, page: 'timer' });
    const tEl = {
      title: h('span', 'tp-title'),
      dots: h('span', 'tp-dots'),
      today: h('span', 'tp-meta'),
      time: h('div', 'tp-time'),
      fill: h('div', 'tp-fill'),
      reset: h('button', 'tp-round', { type: 'button', 'aria-label': msg('action.reset') }),
      main: h('button', 'tp-round tp-main', { type: 'button', 'aria-label': msg('timer.startPause') }),
      skip: h('button', 'tp-round', { type: 'button', 'aria-label': msg('timer.skip') }),
    };
    tEl.reset.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.35-5.65M4 4v4.5h4.5"/></svg>';
    tEl.main.innerHTML = '<svg class="ic-play" viewBox="0 0 24 24"><path d="M8 5.6v12.8a1.1 1.1 0 0 0 1.7.93l10-6.4a1.1 1.1 0 0 0 0-1.86l-10-6.4A1.1 1.1 0 0 0 8 5.6z"/></svg>'
      + '<svg class="ic-pause" viewBox="0 0 24 24"><rect x="6.2" y="4.8" width="4.2" height="14.4" rx="1.4"/><rect x="13.6" y="4.8" width="4.2" height="14.4" rx="1.4"/></svg>';
    tEl.skip.innerHTML = '<svg class="solid" viewBox="0 0 24 24"><path d="M5 6.2v11.6a.9.9 0 0 0 1.4.75l8.3-5.8a.9.9 0 0 0 0-1.5L6.4 5.45A.9.9 0 0 0 5 6.2z"/><rect x="16.5" y="5.5" width="2.6" height="13" rx="1.3"/></svg>';
    timer.card.append(
      h('div', 'tp-head', null, [h('span', 'tp-head-l', null, [tEl.title, tEl.dots]), tEl.today]),
      tEl.time,
      h('div', 'tp-bar tp-bar-thin', null, tEl.fill),
      h('div', 'tp-controls', null, [tEl.reset, tEl.main, tEl.skip]),
    );

    const TIMER_KEY = 'dod.timer.v1';
    const ts = load(TIMER_KEY, { phase: 'focus', status: 'idle', endsAt: 0, remaining: 0, cycle: 0, day: dayKey(), done: 0 });
    if (!['focus', 'short', 'long'].includes(ts.phase)) Object.assign(ts, { phase: 'focus', status: 'idle', remaining: 0, endsAt: 0 });
    if (!['idle', 'running', 'paused'].includes(ts.status)) ts.status = 'idle';
    if (!nonnegative(ts.endsAt) || (ts.status === 'running' && !ts.endsAt)) { ts.endsAt = 0; ts.status = 'idle'; }
    if (!nonnegative(ts.remaining)) ts.remaining = 0;
    for (const key of ['cycle', 'done']) if (!Number.isSafeInteger(ts[key]) || ts[key] < 0) ts[key] = 0;
    if (typeof ts.day !== 'string') ts.day = dayKey();
    const saveTimer = () => store(TIMER_KEY, ts);
    const PHASE = { focus: msg('settings.focus'), short: msg('settings.shortBreak'), long: msg('settings.longBreak') };
    const phaseLen = (p) => (p === 'focus' ? set.focusMin : p === 'short' ? set.shortMin : set.longMin) * 60;
    if (!ts.remaining) ts.remaining = phaseLen(ts.phase);

    const timeLeft = () => (ts.status === 'running' ? Math.max(0, (ts.endsAt - Date.now()) / 1000) : ts.remaining);
    const fmtClock = (sec) => {
      const s = Math.ceil(sec);
      return `${Math.floor(s / 60)}:${pad(s % 60)}`;
    };

    function timerRollover() {
      const day = dayKey();
      if (ts.day === day) return;
      ts.day = day;
      ts.done = 0;
      saveTimer();
    }

    function startTimer() {
      ts.status = 'running';
      ts.endsAt = Date.now() + ts.remaining * 1000;
      saveTimer();
      renderTimer();
    }
    function pauseTimer() {
      ts.remaining = timeLeft();
      ts.status = 'paused';
      saveTimer();
      renderTimer();
    }
    function resetTimer() {
      ts.status = 'idle';
      ts.remaining = phaseLen(ts.phase);
      saveTimer();
      renderTimer();
    }

    // После работы выбирается короткий или каждый N-й длинный перерыв; после перерыва возвращается работа.
    function advance(completed, quiet) {
      if (ts.phase === 'focus') {
        if (completed) {
          timerRollover();
          // Поздняя обработка после паузы/reload сохраняет цикл, но вчерашняя
          // сессия не пополняет счётчик «Сегодня» новых суток.
          if (dayKey(new Date(ts.endsAt)) === ts.day) ts.done++;
          ts.cycle++;
        }
        ts.phase = completed && ts.cycle % set.longEvery === 0 ? 'long' : 'short';
      } else {
        if (ts.phase === 'long') ts.cycle = 0;
        ts.phase = 'focus';
      }
      ts.remaining = phaseLen(ts.phase);
      const auto = ts.phase === 'focus' ? set.autoFocus : set.autoBreaks;
      if (auto && !quiet) {
        ts.status = 'running';
        ts.endsAt = Date.now() + ts.remaining * 1000;
      } else {
        ts.status = 'idle';
      }
      saveTimer();
      renderTimer();
    }

    tEl.main.addEventListener('click', () => (ts.status === 'running' ? pauseTimer() : startTimer()));
    tEl.reset.addEventListener('click', resetTimer);
    tEl.skip.addEventListener('click', () => advance(false));

    function renderTimer() {
      const left = timeLeft(), total = phaseLen(ts.phase);
      const frac = ts.status === 'idle' ? 0 : clamp(1 - left / total, 0, 1);
      const text = fmtClock(left);
      if (timer.value.textContent !== text) {
        timer.value.textContent = text;
        timer.measure();
      }
      if (tEl.time.dataset.t !== text) {
        const [m, s] = text.split(':');
        tEl.time.innerHTML = `${m}<span class="colon">:</span>${s}`;
        tEl.time.dataset.t = text;
      }
      tEl.fill.style.width = `${(frac * 100).toFixed(2)}%`;
      ringIcon.querySelector('.ring-arc').style.strokeDasharray = `${(frac * 100).toFixed(2)} 100`;
      timer.el.dataset.phase = ts.phase;
      timer.el.dataset.status = ts.status;

      tEl.title.textContent = PHASE[ts.phase];
      const n = set.longEvery, filled = ts.phase === 'long' ? n : ts.cycle % n;
      if (tEl.dots.childElementCount !== n) {
        tEl.dots.textContent = '';
        for (let i = 0; i < n; i++) tEl.dots.append(h('i'));
      }
      Array.from(tEl.dots.children).forEach((d, i) => d.classList.toggle('is-on', i < filled));
      tEl.today.textContent = tr('timer.today', { done: I.number(ts.done), goal: I.number(set.pomoGoal) });
    }

    function checkTimer() {
      timerRollover();
      if (ts.status !== 'running' || Date.now() < ts.endsAt) return;
      const wasFocus = ts.phase === 'focus';
      advance(true);
      if (set.pomoChime) chime(wasFocus ? [659.3, 880, 1318.5] : [1318.5, 880, 659.3]);
      timer.alert(true);
      timer.announce(6000);
    }

    // Завершённая при закрытой странице сессия засчитывается без повторного сигнала.
    if (ts.status === 'running' && Date.now() >= ts.endsAt) advance(true, true);

    let tickAt = 0;
    onFrame((dt) => { const now = performance.now(); if (now - tickAt > 250) { tickAt = now; checkTimer(); renderTimer(); } timer.show(set.pomo); timer.layout(dt); });
    subscribeSettings((key) => { if ((key === 'focusMin' || key === 'shortMin' || key === 'longMin' || key === null) && ts.status === 'idle') { ts.remaining = phaseLen(ts.phase); saveTimer(); } renderTimer(); timer.measure(); });
    I.subscribe(() => { renderTimer(); timer.measure(); });

    const timerApi = { state: () => ({ phase: ts.phase, status: ts.status }), today: () => ts.done, resetToday() { ts.done = 0; ts.cycle = 0; saveTimer(); renderTimer(); } };
    if (new URLSearchParams(location.search).get('open') === 'timer') timer.hovered = true;
    renderTimer();


  return { api: timerApi, widget: timer };
}
