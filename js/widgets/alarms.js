import { load, store } from '../ui/tool-pill.js';
import { createWheel } from '../ui/wheel.js';
// Таймер обратного отсчёта и будильники с управлением через колёса часов. Сохранённое расписание отделено от текущего сигнала: после перезагрузки просроченное событие обрабатывается тихо, а не запускает звонок заново.
export function initAlarms({ I, pill: toolkit, settings: settingsState, Spring, emit: emitSetting, gear: createGear, sounds: soundPlayer, onFrame, subscribe: subscribeSettings }) {
  const { h } = toolkit;
  const tr = I.t, msg = I.message;
  const set = settingsState;
  const pad = (n) => String(n).padStart(2, '0');
  const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
  const MAX_ALARMS = 5;
  const RING_FOR = 10 * MIN;   // Предельное время сигнала без ответа.
  const LATE = 10 * MIN;       // Событие с большей задержкой показывается пропущенным без звука.

  // Для превью ?alarmspeed=60 ускоряет внутренние часы в 60 раз.
  const speed = Math.max(1, Number(new URLSearchParams(location.search).get('alarmspeed')) || 1);
  const t0 = Date.now();
  const now = () => t0 + (Date.now() - t0) * speed;

  const clockEl = document.getElementById('clock');
  const block = document.getElementById('focusBlock');
  const solid = document.getElementById('clockFace');
  if (!clockEl || !block || !solid) return;

  function fmtTime(ms) {
    return I.time(new Date(ms), set.clock24);
  }
  const fmtHM = (hh, mm) => {
    const date = new Date(); date.setHours(hh, mm, 0, 0);
    return I.time(date, set.clock24);
  };
  function fmtLeft(ms) {
    const s = Math.max(0, Math.ceil(ms / SEC));
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return hh ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
  }
  function fmtSpan(ms) {
    return I.duration(ms / SEC);
  }
  function fmtIn(ms) {
    const m = Math.max(1, Math.round(ms / MIN));
    return I.duration(m * 60);
  }

  const Wheel = createWheel({ h, I, Spring });

  // Сохранённое состояние

  const T_KEY = 'dod.countdown.v1';
  const timer = load(T_KEY, { status: 'idle', endsAt: 0, left: 0, total: 0, last: 5 * MIN });
  const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  if (!['idle', 'running', 'paused'].includes(timer.status)) timer.status = 'idle';
  for (const key of ['endsAt', 'left', 'total', 'last']) if (!nonnegative(timer[key])) timer[key] = key === 'last' ? 5 * MIN : 0;
  if ((timer.status === 'running' && !timer.endsAt) || (timer.status !== 'idle' && !timer.total)) timer.status = 'idle';
  const saveTimer = () => store(T_KEY, timer);

  const A_KEY = 'dod.alarms.v1';
  const al = load(A_KEY, { list: [], lastId: 0, lastTime: [7, 0] });
  const zoneKey = () => `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${new Date(now()).getTimezoneOffset()}`;
  let alarmZone = typeof al.zone === 'string' ? al.zone : zoneKey();
  let checkedAt = now();
  const validHour = value => Number.isInteger(value) && value >= 0 && value <= 23;
  const validMinute = value => Number.isInteger(value) && value >= 0 && value <= 59;
  const seenIds = new Set();
  al.list = Array.isArray(al.list) ? al.list.filter(a => {
    if (!a || !Number.isSafeInteger(a.id) || a.id < 1 || seenIds.has(a.id) || !validHour(a.h) || !validMinute(a.m)) return false;
    seenIds.add(a.id);
    a.days = Array.isArray(a.days) ? [...new Set(a.days.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
    a.on = a.on === true;
    a.snoozed = a.snoozed === true;
    if (!nonnegative(a.next) || !a.next || !Number.isFinite(new Date(a.next).getTime())) a.next = null;
    // Сохранённый next=null может означать прерванный перезагрузкой сигнал: повторный переносится дальше, одноразовый выключается.
    if (a.on && a.next === null) { if (a.days.length) a.next = nextAt(a, now()); else a.on = false; }
    return true;
  }).slice(0, MAX_ALARMS) : [];
  al.lastId = Math.max(Number.isSafeInteger(al.lastId) && al.lastId >= 0 ? al.lastId : 0, ...al.list.map(a => a.id));
  if (!Array.isArray(al.lastTime) || !validHour(al.lastTime[0]) || !validMinute(al.lastTime[1])) al.lastTime = [7, 0];
  const saveAlarms = () => {
    al.zone = alarmZone;
    store(A_KEY, al);
    emitSetting('alarms');
  };

  // Находит ближайшее включённое срабатывание после from в местном календаре.
  function nextAt(a, from) {
    for (let i = 0; i < 8; i++) {
      const c = new Date(from);
      c.setDate(c.getDate() + i);
      c.setHours(a.h, a.m, 0, 0);
      if (c.getTime() > from && (!a.days.length || a.days.includes(c.getDay()))) return c.getTime();
    }
    return null;
  }
  const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
  function daysText(days) {
    if (!days.length) return msg('alarm.once');
    if (days.length === 7) return msg('alarm.everyDay');
    const s = [...days].sort().join();
    if (s === '1,2,3,4,5') return msg('alarm.weekdays');
    if (s === '0,6') return msg('alarm.weekends');
    return DAY_ORDER.filter((d) => days.includes(d)).map((d) => I.weekday(d)).join(' ');
  }

  // Выбор времени

  const dial = h('div', 'dial');
  const modeBox = h('div', 'dial-mode');
  const modeBtns = {
    timer: h('button', 'dial-tab', { type: 'button' }, msg('alarm.timer')),
    alarm: h('button', 'dial-tab', { type: 'button' }, msg('alarm.title')),
  };
  modeBox.append(modeBtns.timer, modeBtns.alarm);
  const wheelsBox = h('div', 'dial-wheels');
  const extra = h('div', 'dial-extra');
  const presets = h('div', 'dial-presets', null, [1, 5, 10, 25].map((m) => {
    const b = h('button', 'dial-chip', { type: 'button' }, msg('units.minutes', { count: m }));
    b.addEventListener('click', () => {
      wheels[0].to(0);
      wheels[1].to(m);
      wheels[2].to(0);
    });
    return b;
  }));
  const dayBox = h('div', 'dial-days', null, DAY_ORDER.map((d) => {
    const b = h('button', 'dial-day', { type: 'button', 'aria-label': I.weekday(d, 'long') }, I.weekday(d, 'narrow'));
    I.subscribe(() => { b.textContent = I.weekday(d, 'narrow'); b.setAttribute('aria-label', I.weekday(d, 'long')); });
    b.addEventListener('click', () => {
      dialDays = dialDays.includes(d) ? dialDays.filter((x) => x !== d) : [...dialDays, d];
      refreshDial();
    });
    b.dataset.day = d;
    return b;
  }));
  const note = h('div', 'dial-note');
  const go = h('button', 'dial-go', { type: 'button' });
  extra.append(presets, dayBox);
  const gearBtn = createGear('alarms', 'dial-gear');
  gearBtn.addEventListener('click', () => closeDial());
  dial.append(h('div', 'dial-top', null, [modeBox, gearBtn]), wheelsBox, extra, note, go);
  clockEl.append(dial);

  let dialOpen = false, mode = 'timer', editId = 0, dialDays = [], wheels = [], idle = 0;

  const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  function buildWheels() {
    wheelsBox.textContent = '';
    const colon = () => wheelsBox.appendChild(h('span', 'dial-colon', null, ':'));
    if (mode === 'timer') {
      wheels = [new Wheel(range(24, pad)), new Wheel(range(60, pad)), new Wheel(range(60, pad))];
    } else if (set.clock24) {
      wheels = [new Wheel(range(24, pad)), new Wheel(range(60, pad))];
    } else {
      wheels = [new Wheel(range(12, (i) => pad(i + 1))), new Wheel(range(60, pad)),
        new Wheel(['AM', 'PM'], { wrap: false, cls: 'wheel-ampm', ghost: 'PM' })];
    }
    wheels.forEach((w, i) => {
      if (i && !(w.el.classList.contains('wheel-ampm'))) colon();
      wheelsBox.append(w.el);
      w.onChange = () => { touch(); refreshDial(); };
    });
  }

  // Для будильника колёса задают часы и минуты, для таймера — длительность в миллисекундах.
  function dialHM() {
    if (set.clock24) return [wheels[0].index, wheels[1].index];
    return [(wheels[0].index + 1) % 12 + (wheels[2].index === 1 ? 12 : 0), wheels[1].index];
  }
  const dialSpan = () => (wheels[0].index * 3600 + wheels[1].index * 60 + wheels[2].index) * SEC;

  function setWheelsHM(hh, mm, snap) {
    if (set.clock24) {
      wheels[0].to(hh, snap);
    } else {
      wheels[0].to((hh + 11) % 12, snap);
      wheels[2].to(hh >= 12 ? 1 : 0, snap);
    }
    wheels[1].to(mm, snap);
  }

  function refreshDial() {
    modeBtns.timer.classList.toggle('is-on', mode === 'timer');
    modeBtns.alarm.classList.toggle('is-on', mode === 'alarm');
    presets.classList.toggle('is-off', mode !== 'timer');
    dayBox.classList.toggle('is-off', mode !== 'alarm');
    Array.from(dayBox.children).forEach((b) => b.classList.toggle('is-on', dialDays.includes(+b.dataset.day)));
    if (mode === 'timer') {
      const span = dialSpan();
      go.textContent = msg('action.start');
      go.disabled = span === 0;
      note.textContent = span ? tr('alarm.endsAt', { time: fmtTime(now() + span) }) : tr('alarm.wheelHint');
    } else {
      const [hh, mm] = dialHM();
      const full = !editId && al.list.length >= MAX_ALARMS;
      const next = nextAt({ h: hh, m: mm, days: dialDays }, now());
      go.textContent = editId ? msg('action.save') : msg('action.set');
      go.disabled = full;
      const when = next - now() < 20 * HOUR ? tr('alarm.ringsIn', { duration: fmtIn(next - now()) }) : tr('alarm.ringsAt', { day: I.weekday(new Date(next).getDay()), time: fmtTime(next) });
      note.textContent = full ? tr('alarm.full', { count: MAX_ALARMS }) : `${daysText(dialDays)} · ${when}`;
    }
  }

  function setMode(m) {
    mode = m;
    buildWheels();
    if (m === 'timer') {
      const s = Math.round(timer.last / SEC);
      wheels[0].to(Math.floor(s / 3600), true);
      wheels[1].to(Math.floor((s % 3600) / 60), true);
      wheels[2].to(s % 60, true);
    } else {
      const a = al.list.find((x) => x.id === editId);
      const [hh, mm] = a ? [a.h, a.m] : al.lastTime;
      dialDays = a ? [...a.days] : [];
      setWheelsHM(hh, mm, true);
    }
    wheels.forEach((w) => w.render());
    refreshDial();
  }

  function touch() {
    clearTimeout(idle);
    idle = setTimeout(closeDial, 20000);
  }

  function openDial(m, id) {
    editId = id || 0;
    dialOpen = true;
    setMode(m || 'timer');
    block.classList.add('is-dialing');
    touch();
  }
  function closeDial() {
    if (!dialOpen) return;
    dialOpen = false;
    clearTimeout(idle);
    block.classList.remove('is-dialing');
  }

  modeBtns.timer.addEventListener('click', () => { editId = 0; setMode('timer'); touch(); });
  modeBtns.alarm.addEventListener('click', () => { setMode('alarm'); touch(); });
  go.addEventListener('click', () => {
    if (mode === 'timer') startTimer(dialSpan());
    else saveAlarm(...dialHM(), dialDays);
    closeDial();
  });

  solid.addEventListener('click', () => {
    if (set.clockTap && !dialOpen) openDial('timer');
  });
  window.addEventListener('pointerdown', (e) => {
    if (dialOpen && !dial.contains(e.target)) closeDial();
  }, true);

  // Таймер обратного отсчёта

  function startTimer(span) {
    if (!span) return;
    Object.assign(timer, { status: 'running', total: span, endsAt: now() + span, left: span, last: span });
    saveTimer();
    render();
  }
  function pauseTimer() {
    if (timer.status !== 'running') return;
    timer.left = Math.max(0, timer.endsAt - now());
    timer.status = 'paused';
    saveTimer();
    render();
  }
  function resumeTimer() {
    if (timer.status !== 'paused') return;
    timer.endsAt = now() + timer.left;
    timer.status = 'running';
    saveTimer();
    render();
  }
  function addTimer(ms) {
    if (timer.status === 'running') timer.endsAt += ms;
    else if (timer.status === 'paused') timer.left += ms;
    else return;
    timer.total += ms;
    saveTimer();
    render();
  }
  function cancelTimer() {
    timer.status = 'idle';
    saveTimer();
    render();
  }
  const timerLeft = () => (timer.status === 'running' ? Math.max(0, timer.endsAt - now()) : timer.left);

  // Расписание будильников

  function saveAlarm(hh, mm, days) {
    let a = al.list.find((x) => x.id === editId);
    if (!a) {
      if (al.list.length >= MAX_ALARMS) return;
      a = { id: ++al.lastId };
      al.list.push(a);
    }
    Object.assign(a, { h: hh, m: mm, days: [...days].sort(), on: true, snoozed: false });
    a.next = nextAt(a, now());
    al.lastTime = [hh, mm];
    al.list.sort((x, y) => x.h * 60 + x.m - (y.h * 60 + y.m));
    saveAlarms();
    render();
  }
  function setAlarmOn(id, on) {
    const a = al.list.find((x) => x.id === id);
    if (!a) return;
    a.on = on;
    a.snoozed = false;
    a.next = on ? nextAt(a, now()) : null;
    saveAlarms();
    render();
  }
  function setAlarmDays(id, days) {
    const a = al.list.find((x) => x.id === id);
    if (!a) return;
    a.days = [...days].sort();
    a.snoozed = false;
    if (a.on) a.next = nextAt(a, now());
    saveAlarms();
    render();
  }
  function removeAlarm(id) {
    al.list = al.list.filter((x) => x.id !== id);
    saveAlarms();
    render();
  }
  const nextAlarm = () => al.list.filter((a) => a.on && a.next).sort((x, y) => x.next - y.next)[0] || null;

  // Активный сигнал

  const ringCard = h('div', 'clock-ring glass');
  const ringTitle = h('div', 'cr-title');
  const ringSub = h('div', 'cr-sub');
  const ringA = h('button', 'cr-btn cr-main', { type: 'button' });
  const ringB = h('button', 'cr-btn', { type: 'button' });
  ringCard.append(ringTitle, ringSub, h('div', 'cr-actions', null, [ringA, ringB]));
  clockEl.append(ringCard);

  const queue = [];
  let ringing = null, soundTimer = 0;

  // quiet отмечает событие, пропущенное во время отсутствия: его показываем без звонка.
  function ring(item) {
    if (ringing) {
      queue.push(item);
      return;
    }
    ringing = { ...item, since: Date.now() };
    closeDial();
    renderRing(item);
    clockEl.classList.add('is-ringing');
    clockEl.classList.toggle('is-quiet', !!item.quiet);
    if (!item.quiet) {
      ringing.sound = soundPlayer ? soundPlayer.ring(item.kind === 'timer' ? set.timerSound : set.alarmSound) : null;
      soundTimer = setInterval(() => { if (Date.now() - ringing.since > RING_FOR) stop(); }, SEC);
    }
  }

  function renderRing(item) {
    const a = item.kind === 'alarm' && al.list.find((x) => x.id === item.id);
    if (item.kind === 'timer') {
      ringTitle.textContent = item.quiet ? msg('alarm.timerAway') : msg('alarm.timerDone');
      ringSub.textContent = item.quiet ? tr('alarm.endedAt', { duration: fmtSpan(item.total), time: fmtTime(item.at) }) : fmtSpan(item.total);
    } else {
      ringTitle.textContent = item.quiet ? msg('alarm.missed') : msg('alarm.title');
      ringSub.textContent = a ? `${fmtHM(a.h, a.m)} · ${daysText(a.days)}` : fmtTime(item.at);
    }
    ringA.textContent = item.quiet ? msg('action.ok') : msg('action.stop');
    ringB.textContent = item.kind === 'timer' ? tr('alarm.addMinute') : tr('alarm.snoozeFor', { count: set.snoozeMin });
    ringB.classList.toggle('is-off', !!item.quiet);
  }

  function finish() {
    clearInterval(soundTimer);
    if (ringing && ringing.sound) ringing.sound.stop();
    ringing = null;
    clockEl.classList.remove('is-ringing', 'is-quiet');
    if (queue.length) setTimeout(() => ring(queue.shift()), 400);
    render();
  }

  function stop() {
    if (!ringing) return;
    if (ringing.kind === 'alarm') {
      const a = al.list.find((x) => x.id === ringing.id);
      if (a) {
        a.snoozed = false;
        if (a.days.length) a.next = nextAt(a, now());
        else {
          a.on = false;
          a.next = null;
        }
        saveAlarms();
      }
    }
    finish();
  }

  function second() {
    if (!ringing) return;
    if (ringing.kind === 'timer') startTimer(MIN);
    else {
      const a = al.list.find((x) => x.id === ringing.id);
      if (a) {
        a.snoozed = true;
        a.next = now() + set.snoozeMin * MIN;
        saveAlarms();
      }
    }
    finish();
  }
  ringA.addEventListener('click', stop);
  ringB.addEventListener('click', second);

  // Проверка наступивших событий

  function check() {
    const t = now();
    const zone = zoneKey();
    if (zone !== alarmZone || t < checkedAt) {
      alarmZone = zone;
      for (const a of al.list) if (a.on && a.next && !a.snoozed) a.next = nextAt(a, t);
      saveAlarms();
    }
    checkedAt = t;
    // Буферы ближайшего сигнала подготавливаются заранее; фактическое воспроизведение всё равно зависит от аудиоконтекста.
    if (soundPlayer) {
      if (timer.status === 'running' && timer.endsAt - t < 30 * SEC) soundPlayer.soon(set.timerSound);
      if (al.list.some((a) => a.on && a.next && a.next - t < MIN)) soundPlayer.soon(set.alarmSound);
    }
    if (timer.status === 'running' && t >= timer.endsAt) {
      const late = t - timer.endsAt;
      timer.status = 'idle';
      saveTimer();
      ring({ kind: 'timer', total: timer.total, at: timer.endsAt, quiet: late > LATE });
    }
    for (const a of al.list) {
      if (!a.on || !a.next || t < a.next || (ringing && ringing.id === a.id)) continue;
      const late = t - a.next;
      a.snoozed = false;
      if (late > LATE) {
        // Пропущенное повторное событие отмечаем и переносим на следующий срок.
        ring({ kind: 'alarm', id: a.id, at: a.next, quiet: true });
        if (a.days.length) a.next = nextAt(a, t);
        else {
          a.on = false;
          a.next = null;
        }
      } else {
        a.next = null;
        ring({ kind: 'alarm', id: a.id, at: t });
      }
      saveAlarms();
    }
    render();
  }
  setInterval(check, 1000 / Math.min(speed, 4));

  // Индикаторы возле часов

  const RING_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle class="cs-track" cx="10" cy="10" r="7.6"/>'
    + '<circle class="cs-arc" cx="10" cy="10" r="7.6" pathLength="100" transform="rotate(-90 10 10)"/></svg>';
  const ALARM_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10.8" r="6.4"/>'
    + '<path d="M10 7.6v3.4l2.2 1.4M3.6 4.6l2.4-2M16.4 4.6l-2.4-2M5.6 16.4l-1.2 1.4M14.4 16.4l1.2 1.4"/></svg>';

  const side = h('div', 'clock-side');
  const tItem = h('div', 'cs-item cs-timer');
  const tIcon = h('span', 'cs-icon');
  tIcon.innerHTML = RING_ICON;
  const tText = h('span', 'cs-text');
  const tCard = h('div', 'cs-card glass');
  const tTitle = h('div', 'cs-title');
  const tPause = h('button', 'cs-btn', { type: 'button' });
  const tAdd = h('button', 'cs-btn', { type: 'button' }, msg('alarm.addMinute'));
  const tCancel = h('button', 'cs-btn', { type: 'button' }, msg('action.cancel'));
  tCard.append(tTitle, h('div', 'cs-actions', null, [tPause, tAdd, tCancel]));
  tItem.append(tIcon, tText, tCard);
  tPause.addEventListener('click', () => (timer.status === 'running' ? pauseTimer() : resumeTimer()));
  tAdd.addEventListener('click', () => addTimer(MIN));
  tCancel.addEventListener('click', cancelTimer);

  const aItem = h('div', 'cs-item cs-alarm');
  const aIcon = h('span', 'cs-icon');
  aIcon.innerHTML = ALARM_ICON;
  const aText = h('span', 'cs-text');
  const aCard = h('div', 'cs-card glass');
  const aList = h('div', 'cs-list');
  const aNew = h('button', 'cs-btn', { type: 'button' }, msg('alarm.new'));
  aCard.append(aList, h('div', 'cs-actions', null, aNew));
  aItem.append(aIcon, aText, aCard);
  aNew.addEventListener('click', () => openDial('alarm'));

  side.append(tItem, aItem);
  clockEl.append(side);

  const hint = h('div', 'clock-hint', null, msg('alarm.clockHint'));
  clockEl.append(hint);

  let listSig = '';
  function render() {
    clockEl.classList.toggle('is-tappable', !!set.clockTap);
    const t = now();
    const tOn = timer.status !== 'idle';
    tItem.classList.toggle('is-off', !tOn);
    if (tOn) {
      const left = timerLeft();
      tText.textContent = fmtLeft(left);
      tItem.classList.toggle('is-paused', timer.status === 'paused');
      tIcon.querySelector('.cs-arc').style.strokeDasharray = `${((left / Math.max(1, timer.total)) * 100).toFixed(2)} 100`;
      tTitle.textContent = tr(timer.status === 'paused' ? 'alarm.timerPaused' : 'alarm.timerState', { duration: fmtSpan(timer.total) });
      tPause.textContent = timer.status === 'running' ? msg('option.pause') : msg('action.resume');
    }
    const na = nextAlarm();
    aItem.classList.toggle('is-off', !na);
    if (na) {
      const d = new Date(na.next), today = new Date(t);
      const sameDay = d.toDateString() === today.toDateString();
      const tomorrow = new Date(t + 24 * HOUR).toDateString() === d.toDateString();
      aText.textContent = sameDay || (tomorrow && na.next - t < 18 * HOUR) ? fmtTime(na.next) : `${I.weekday(d.getDay())} ${fmtTime(na.next)}`;
    }
    const sig = al.list.map((a) => `${a.id}${a.h}${a.m}${a.days}${a.on}`).join() + set.clock24 + I.language;
    if (sig !== listSig) {
      listSig = sig;
      aList.textContent = '';
      for (const a of al.list) {
        const sw = h('button', 'cs-switch', { type: 'button', role: 'switch', 'aria-checked': String(a.on), 'aria-label': tr('alarm.toggle', { time: fmtHM(a.h, a.m) }) }, h('span'));
        sw.addEventListener('click', () => setAlarmOn(a.id, !a.on));
        aList.append(h('div', `cs-row${a.on ? '' : ' is-dim'}`, null, [
          h('span', 'cs-row-time', null, fmtHM(a.h, a.m)), h('span', 'cs-row-days', null, daysText(a.days)), sw,
        ]));
      }
    }
    if (dialOpen && mode === 'alarm') refreshDial();
  }

  // Кадр, настройки и внешний интерфейс

  onFrame((dt) => {
    if (dialOpen) wheels.forEach((w) => w.step(dt));
  });
  subscribeSettings((key) => {
    if ((key === 'alarmSound' || key === 'timerSound') && soundPlayer) soundPlayer.preview(set[key]);
    if (key === 'clock24' && dialOpen) setMode(mode);
    render();
  });

  I.subscribe(() => { if (dialOpen) { wheels.forEach(w => w.render()); refreshDial(); } render(); if (ringing) renderRing(ringing); });

  const alarmsApi = {
    list: () => al.list.map((a) => ({ ...a, days: [...a.days] })),
    max: MAX_ALARMS,
    daysText,
    fmt: (a) => fmtHM(a.h, a.m),
    open: (m, id) => openDial(m, id),
    setOn: setAlarmOn,
    setDays: setAlarmDays,
    remove: removeAlarm,
  };

  // Таймер, истёкший при закрытой странице, сообщается без звука.
  check();
  render();
  return alarmsApi;
}
