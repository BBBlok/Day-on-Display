import { clamp } from '../core/math.js';
import { defaults, times } from '../services/praytimes.js';
import { fromHTML, load, store, dayKey } from '../ui/tool-pill.js';
// Карточка времени молитв и локального учёта отметок. Расписание рассчитывается через praytimes.js по общему месту place.js; напоминания учитывают уже показанные события и отсутствие страницы.
export function initPrayer({ I, pill: toolkit, settings: settingsState, place: placeService, sounds: soundPlayer, bloom: flowBloom, units: scaleUnits, onFrame, subscribe: subscribeSettings }) {
  const tr = I.t, msg = I.message;
  const { ToolPill, h } = toolkit;
  const set = settingsState;
  const MIN = 60000;

  const IDS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
  const NAMES = { fajr: msg('prayer.fajr'), dhuhr: msg('prayer.dhuhr'), asr: msg('prayer.asr'), maghrib: msg('prayer.maghrib'), isha: msg('prayer.isha') };
  const ADJ = { fajr: 'prayerAdjFajr', dhuhr: 'prayerAdjDhuhr', asr: 'prayerAdjAsr', maghrib: 'prayerAdjMaghrib', isha: 'prayerAdjIsha' };
  const MILESTONES = [7, 30, 40, 100, 365];

  // ?prayertime и ?prayerspeed задают начало и ускорение внутренних часов только для превью.
  const q = new URLSearchParams(location.search);
  const pinned = /^(\d{1,2}):(\d{2})$/.exec(q.get('prayertime') || '');
  const speed = Math.max(1, Number(q.get('prayerspeed')) || 1);
  const t0 = Date.now();
  let base = t0;
  if (pinned) {
    const d = new Date();
    d.setHours(+pinned[1], +pinned[2], 0, 0);
    base = d.getTime();
  }
  const now = () => base + (Date.now() - t0) * speed;

  // Общее место

  const place = placeService.get();
  const ready = () => placeService.ready();

  // Расписание и временные окна

  function choice() {
    const d = defaults(place.cc);
    return {
      method: set.prayerMethod === 'auto' ? d.method : set.prayerMethod,
      asr: set.prayerAsr === 'auto' ? d.asr : set.prayerAsr,
    };
  }

  // Дата хиджры рассчитывается календарём Umm al-Qura с пользовательской поправкой дня.
  const hijri = (t) => {
    try {
      return I.date(new Date(t + set.hijriAdj * 86400000), { calendar: 'islamic-umalqura', day: 'numeric', month: 'long', year: 'numeric' });
    } catch (err) {
      return '';
    }
  };
  const isRamadan = (t) => {
    try {
      const f = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { month: 'numeric' });
      return f.format(new Date(t + set.hijriAdj * 86400000)) === '9';
    } catch (err) {
      return false;
    }
  };

  const noonOf = (d, n) => {
    const x = new Date(d);
    x.setDate(x.getDate() + n);
    x.setHours(12, 0, 0, 0);
    return x;
  };

  const cache = new Map();
  function dayTimes(d) {
    const c = choice();
    const adjust = {};
    IDS.forEach((id) => { adjust[id] = set[ADJ[id]]; });
    const key = `${dayKey(d)}|${place.lat}|${place.lng}|${c.method}|${c.asr}|${Object.values(adjust)}|${set.hijriAdj}`;
    if (!cache.has(key)) {
      if (cache.size > 16) cache.clear();
      const opt = { method: c.method, asr: c.asr, adjust, ramadan: isRamadan(d.getTime()) };
      const T = times(d.getFullYear(), d.getMonth() + 1, d.getDate(), place.lat, place.lng, opt);
      // Граница предпочтительной части стандартного Асра вычисляется при удвоенной длине тени.
      T.asr2 = c.asr === 'hanafi' ? T.asr
        : times(d.getFullYear(), d.getMonth() + 1, d.getDate(), place.lat, place.lng, { ...opt, asr: 'hanafi' }).asr;
      cache.set(key, T);
    }
    return cache.get(key);
  }

  // Делит окно на предпочтительную, обычную и завершающую части по настройкам модели. Завершающая часть ещё относится к сроку молитвы; восполнение начинается после окончания всего окна.
  function segments(w, P) {
    const { start: s, end: e } = w, len = e - s, T = P.T;
    const hanafi = choice().asr === 'hanafi';
    const night = P.N.fajr - T.sunset;
    let best, close;
    if (w.id === 'fajr') {
      // Предпочтительная часть Фаджра зависит от выбранной школы и ограничена до заключительных минут.
      close = e - 20 * MIN;
      best = hanafi ? [s + len / 2, close] : [s, s + len / 2];
    } else if (w.id === 'dhuhr') {
      close = e - Math.min(30 * MIN, len * 0.2);
      best = [s, s + len * (hanafi ? 0.5 : 1 / 3)];
    } else if (w.id === 'asr') {
      // Модель Асра разделяет предпочтительное время и заключительную часть перед закатом.
      close = e - 20 * MIN;
      best = [s, hanafi ? close : Math.min(T.asr2, close)];
    } else if (w.id === 'maghrib') {
      // Магриб делится с учётом оставшейся трети сумерек.
      close = s + (len * 2) / 3;
      best = [s, s + Math.min(20 * MIN, len / 3)];
    } else {
      // Для Иша модель выделяет первую треть ночи и заключительную часть после середины ночи.
      close = T.sunset + night / 2;
      best = [s, T.sunset + night / 3];
    }
    const cuts = [...new Set([s, best[0], best[1], close, e].map((v) => clamp(v, s, e)))].sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const from = cuts[i], to = cuts[i + 1];
      if (to - from < MIN) continue;
      const mid = (from + to) / 2;
      const kind = mid >= close ? 'closing' : mid >= best[0] && mid < best[1] ? 'best' : 'good';
      const last = out[out.length - 1];
      if (last && last.kind === kind) last.to = to;
      else out.push({ kind, from, to });
    }
    return out;
  }
  const segAt = (w, t) => w.segs.find((g) => t >= g.from && t < g.to) || null;
  const SEG = { best: msg('prayer.bestTime'), good: msg('prayer.goodTime'), closing: msg('prayer.closing') };

  // Учётные сутки идут от Фаджра до следующего Фаджра: Иша после полуночи относится к предыдущему молитвенному дню.
  function prayerDay(t) {
    let d = noonOf(new Date(t), 0);
    let T = dayTimes(d);
    if (t < T.fajr) {
      d = noonOf(d, -1);
      T = dayTimes(d);
    }
    const N = dayTimes(noonOf(d, 1));
    const ishaEnd = set.prayerIsha === 'midnight' ? T.sunset + (N.fajr - T.sunset) / 2 : N.fajr;
    const ends = { fajr: T.sunrise, dhuhr: T.asr, asr: T.maghrib, maghrib: T.isha, isha: ishaEnd };
    const P = {
      key: dayKey(d), T, N,
      windows: IDS.map((id) => ({ id, start: T[id], end: ends[id] })),
      ok: IDS.every((id) => Number.isFinite(T[id])) && Number.isFinite(N.fajr),
      friday: new Date(T.dhuhr).getDay() === 5,
    };
    P.windows.forEach((w) => { w.segs = P.ok ? segments(w, P) : []; });
    return P;
  }

  const nameOf = (id, P) => (id === 'dhuhr' && P && P.friday ? msg('prayer.friday') : NAMES[id]);

  // Локальные записи

  const REC_KEY = 'dod.prayer.v1';
  const rec = load(REC_KEY, { days: {}, qada: 0, best: 0 });
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!record(rec.days)) rec.days = {};
  for (const key of ['qada', 'best']) if (!Number.isSafeInteger(rec[key]) || rec[key] < 0) rec[key] = 0;
  for (const [key, day] of Object.entries(rec.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !record(day)) { delete rec.days[key]; continue; }
    for (const field of ['s', 'seen', 'said', 'q']) if (!record(day[field])) day[field] = {};
    for (const id of Object.keys(day.s)) if (!IDS.includes(id) || !['on', 'late', 'missed'].includes(day.s[id])) delete day.s[id];
    for (const field of ['seen', 'said']) for (const id of Object.keys(day[field])) if (day[field][id] !== 1 && day[field][id] !== true) delete day[field][id];
    for (const id of Object.keys(day.q)) if (!IDS.includes(id) || !['best', 'good', 'closing'].includes(day.q[id])) delete day.q[id];
    day.excused = day.excused === true;
  }
  const save = () => store(REC_KEY, rec);
  // s хранит отметки молитв, seen — наблюдавшиеся окна, said — уже показанные напоминания для защиты от повторов после reload.
  const dayRec = (key) => rec.days[key] || (rec.days[key] = { s: {}, seen: {}, said: {} });

  function prune() {
    const keys = Object.keys(rec.days).sort();
    keys.slice(0, Math.max(0, keys.length - 400)).forEach((k) => delete rec.days[k]);
  }

  // Автоматически пропущенной считается только молитва, окончание которой страница наблюдала. За время выключенного компьютера отметки не придумываются.
  function settle(P, t) {
    const r = dayRec(P.key);
    let dirty = false;
    for (const w of P.windows) {
      if (t >= w.start && t < w.end && !r.seen[w.id]) {
        r.seen[w.id] = 1;
        dirty = true;
      }
      if (t >= w.end && !r.s[w.id] && r.seen[w.id] && !r.excused) {
        r.s[w.id] = 'missed';
        rec.qada++;
        dirty = true;
      }
    }
    return dirty;
  }

  function dayStatus(r) {
    if (!r || r.excused) return 'skip';
    const v = IDS.map((id) => r.s[id]);
    if (v.every((x) => x === 'on')) return 'full';
    if (v.some((x) => x === 'missed' || x === 'late')) return 'broken';
    return 'skip';
  }

  // Серия считает дни с пятью своевременными отметками; неизвестные или освобождённые дни не увеличивают и не прерывают её.
  function streak() {
    const keys = Object.keys(rec.days).sort();
    let n = 0;
    for (let i = keys.length - 1; i >= 0; i--) {
      const st = dayStatus(rec.days[keys[i]]);
      if (st === 'full') n++;
      else if (st === 'broken') break;
    }
    if (n > rec.best) {
      rec.best = n;
      save();
    }
    return n;
  }

  const sound = (kind) => soundPlayer && soundPlayer.play(set.prayerSound, kind === 'soon' ? 0.75 : 1);
  // Элементы карточки

  const icon = fromHTML(`<svg viewBox="0 0 24 24" class="ic-prayer">
    <defs><mask id="dodMoonCut"><rect width="24" height="24" fill="#fff"/><circle cx="14.4" cy="10.2" r="3.7" fill="#000"/></mask></defs>
    <circle class="ring-track" cx="12" cy="12" r="9"/>
    <circle class="ring-arc" cx="12" cy="12" r="9" pathLength="100" transform="rotate(-90 12 12)"/>
    <circle class="pr-sun" cx="12" cy="12" r="2.6"/>
    <circle class="pr-moon" cx="12" cy="12" r="4.3" mask="url(#dodMoonCut)"/>
  </svg>`);

  const pill = new ToolPill({ kind: 'prayer', cardW: 380, cardH: 314, icon, page: 'prayer' });
  const dots = h('span', 'pr-dots', null, IDS.map(() => h('i')));
  pill.compact.append(dots);

  const CHECK = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle class="ck-hover" cx="10" cy="10" r="8.6"/>'
    + '<circle class="ck-ring" cx="10" cy="10" r="8.6"/><circle class="ck-fill" cx="10" cy="10" r="8.6"/>'
    + '<path class="ck-mark" d="M6.1 10.3l2.6 2.6 5.3-5.6" pathLength="1"/></svg>';

  const el = {
    title: h('span', 'tp-title'),
    meta: h('span', 'tp-meta'),
    // Полоса показывает части окна, прошедшую долю и текущий момент.
    segs: h('div', 'pr-segs'),
    done: h('div', 'pr-segs pr-done'),
    mark: h('i', 'pr-mark'),
    sub: h('div', 'tp-sub'),
    msg: h('p', 'pr-msg'),
    rows: h('div', 'pr-rows'),
    streak: h('span', 'pr-streak'),
    qada: h('span', 'pr-qada'),
    madeUp: h('button', 'pr-mini', { type: 'button', 'aria-label': msg('prayer.madeUpOne') }, '−1'),
    hijri: h('span', 'pr-hijri'),
    excused: h('button', 'pr-mini', { type: 'button' }, msg('prayer.excused')),
  };
  // Для завершившегося окна пользователь выбирает часть срока либо восполнение после него.
  const PICKS = ['best', 'good', 'closing', 'qada'];
  const rows = {};
  for (const id of IDS) {
    const b = h('button', 'pr-row', { type: 'button' });
    b.innerHTML = `<span class="pr-check">${CHECK}</span><span class="pr-name"></span><span class="pr-note"></span><span class="pr-time"></span>`;
    b.append(h('span', 'pr-pick', null, PICKS.map((k) => h('span', '', { 'data-pick': k, role: 'button' }, msg(`prayer.pick.${k}`)))));
    b.addEventListener('click', (e) => {
      const p = e.target.closest('[data-pick]');
      if (p) pick(id, p.dataset.pick);
      else toggle(id);
    });
    rows[id] = { b, check: b.firstChild, name: b.children[1], note: b.children[2], time: b.children[3] };
    el.rows.append(b);
  }
  pill.card.append(
    h('div', 'tp-head', null, [el.title, el.meta]),
    h('div', 'pr-bar', null, [el.segs, el.done, el.mark]),
    el.sub,
    el.msg,
    el.rows,
    h('div', 'pr-rule'),
    h('div', 'pr-foot', null, [
      el.streak, h('span', 'pr-foot-r', null, [el.qada, el.madeUp]),
      el.hijri, h('span', 'pr-foot-r', null, el.excused),
    ]),
  );

  el.madeUp.addEventListener('click', () => {
    rec.qada = Math.max(0, rec.qada - 1);
    save();
    render();
  });
  el.excused.addEventListener('click', () => {
    if (!state.P) return;
    const r = dayRec(state.P.key);
    r.excused = !r.excused;
    save();
    if (r.excused) pill.alert(false);
    render();
  });

  // Форматирование

  function fmtTime(ms) {
    return I.time(new Date(ms), set.clock24);
  }
  function fmtLeft(ms) {
    const m = Math.max(1, Math.ceil(ms / MIN));
    return I.duration(m * 60);
  }

  // Отметки и напоминания

  const state = { P: null, cur: null, alertFor: '', flash: '', flashUntil: 0, picking: null };

  function flash(text, ms) {
    state.flash = text;
    state.flashUntil = Date.now() + ms;
  }

  // В текущем окне фиксируется фактическая часть срока. Для прошедшего окна требуется выбор пользователя; уже записанная отметка повторным кликом не меняется.
  function toggle(id) {
    const P = state.P;
    if (!P || !P.ok) return;
    const t = now(), w = P.windows.find((x) => x.id === id), r = dayRec(P.key);
    const cur = r.s[id];
    if (t < w.start || cur === 'on' || cur === 'late') return;
    if (t >= w.end) {
      state.picking = state.picking === id ? null : id;
      render();
      return;
    }
    const g = segAt(w, t);
    mark(id, 'on', g ? g.kind : null);
  }

  // Выбор части прошедшего срока либо восполнения.
  function pick(id, kind) {
    if (!state.P || !state.P.ok) return;
    state.picking = null;
    if (kind === 'qada') mark(id, 'late', null);
    else mark(id, 'on', kind);
  }

  // При отметке ранее пропущенной молитвы уменьшается число требующих восполнения.
  function mark(id, s, q) {
    const P = state.P, r = dayRec(P.key), before = dayStatus(r);
    if (r.s[id] === 'missed') rec.qada = Math.max(0, rec.qada - 1);
    r.s[id] = s;
    r.q = r.q || {};
    if (q) r.q[id] = q;
    else delete r.q[id];
    save();
    rows[id].check.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(.78)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }],
      { duration: 600, easing: 'cubic-bezier(.3, 1.4, .5, 1)' },
    );
    if (state.cur && state.cur.id === id) pill.alert(false);
    if (before !== 'full' && dayStatus(r) === 'full') celebrate();
    render();
  }

  function celebrate() {
    const n = streak();
    const milestone = MILESTONES.includes(n);
    flash(milestone ? msg('prayer.milestone', () => ({ days: tr('count.days', { count: n }) })) : msg('prayer.allFive'), 9000);
    pill.announce(7000);
    sound('done');
    Array.from(dots.children).forEach((d, i) => {
      d.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.9)' }, { transform: 'scale(1)' }],
        { duration: 520, delay: i * 90, easing: 'cubic-bezier(.3, 1.4, .5, 1)' });
    });
    const r = pill.el.getBoundingClientRect();
    if (flowBloom) flowBloom(r.left + r.width / 2, r.top + r.height / 2, milestone ? 2.2 : 1.4);
  }

  function check() {
    if (!set.prayer || !ready()) return;
    const t = now();
    const P = prayerDay(t);
    state.P = P;
    if (!P.ok) return;
    const prev = prayerDay(P.T.fajr - 1);
    let dirty = false;
    if (prev.ok) dirty = settle(prev, t) || dirty;
    dirty = settle(P, t) || dirty;

    const cur = P.windows.find((w) => t >= w.start && t < w.end) || null;
    state.cur = cur;
    const r = dayRec(P.key);
    const tag = cur ? `${P.key}:${cur.id}` : '';
    if (state.alertFor && (state.alertFor !== tag || r.s[cur.id] || r.excused)) {
      pill.alert(false);
      state.alertFor = '';
    }
    if (cur && !r.excused) {
      if (!r.said[`${cur.id}:start`]) {
        r.said[`${cur.id}:start`] = 1;
        dirty = true;
        // Сильно запоздавшее начало окна не запускает звуковое напоминание.
        if (set.prayerStart && t - cur.start < 3 * MIN) {
          flash(msg('prayer.begun', () => ({ name: nameOf(cur.id, P) })), 9000);
          pill.announce(7000);
          sound('start');
        }
      }
      const before = set.prayerBefore * MIN;
      if (before && !r.s[cur.id] && t >= cur.end - before && !r.said[`${cur.id}:end`]) {
        r.said[`${cur.id}:end`] = 1;
        dirty = true;
        state.alertFor = tag;
        pill.alert(true);
        pill.announce(8000);
        sound('soon');
      }
    }
    if (dirty) {
      prune();
      save();
    }
  }

  // Отрисовка

  const MSG = {
    none: msg('prayer.cityHint'),
    looking: msg('prayer.looking'),
    notfound: msg('prayer.notFound'),
    offline: msg('prayer.offline'),
    polar: msg('place.polar'),
  };
  const COMPACT = { none: msg('prayer.setCity'), looking: msg('prayer.findingCity'), notfound: msg('prayer.cityNotFound'), offline: msg('prayer.offlineShort'), polar: msg('prayer.noTimes') };

  let lastValue = '';
  function setValue(v) {
    v = String(v);
    if (v === lastValue) return;
    lastValue = v;
    pill.value.textContent = v;
    pill.measure();
  }
  const put = (node, v) => { const text = String(v); if (node.textContent !== text) node.textContent = text; };
  const flag = (node, k, v) => { if (v == null) node.removeAttribute(k); else if (node.getAttribute(k) !== String(v)) node.setAttribute(k, v); };

  function render() {
    const t = now();
    const P = state.P;
    const mode = !ready() ? placeService.status() : P && !P.ok ? 'polar' : P ? 'ok' : 'looking';
    const isReady = mode === 'ok';
    flag(pill.el, 'data-setup', isReady ? null : '');
    if (!isReady) {
      setValue(COMPACT[mode] || '');
      put(el.title, msg('settings.prayerTimes'));
      put(el.meta, '');
      put(el.msg, MSG[mode] || '');
      pill.cardH = Math.max(112, 44 + el.msg.scrollHeight / (scaleUnits.k || 1) + 18);
      flag(pill.el, 'data-soon', null);
      flag(pill.el, 'data-seg', null);
      icon.classList.remove('is-night');
      return;
    }

    const r = dayRec(P.key);
    const cur = state.cur;
    const before = set.prayerBefore * MIN;
    const next = P.windows.find((w) => w.start > t) || { id: 'fajr', start: P.N.fajr, nextDay: true };
    const nextName = next.nextDay ? NAMES.fajr : nameOf(next.id, P);
    const open = cur && !r.s[cur.id] && !r.excused;
    const soon = open && before && t >= cur.end - before;
    const seg = cur && segAt(cur, t);

    // Компактное состояние показывает текущую молитву и остаток либо ближайшую следующую.
    if (open) setValue(tr(soon ? 'prayer.endsIn' : 'prayer.leftNamed', { name: nameOf(cur.id, P), duration: fmtLeft(cur.end - t) }));
    else setValue(tr('prayer.atNamed', { name: nextName, time: fmtTime(next.start) }));
    flag(pill.el, 'data-soon', soon ? '' : null);
    flag(pill.el, 'data-seg', open && seg ? seg.kind : null);

    const frac = cur ? clamp((t - cur.start) / (cur.end - cur.start), 0, 1) : 0;
    const segSig = cur ? `${P.key}${cur.id}${cur.segs.map((g) => `${g.kind}${g.from}${g.to}`).join()}` : '';
    if (el.segs.dataset.sig !== segSig) {
      el.segs.dataset.sig = segSig;
      for (const box of [el.segs, el.done]) {
        box.textContent = '';
        if (!cur) continue;
        for (const g of cur.segs) {
          const s = h('span', 'pr-seg', { 'data-k': g.kind });
          s.style.left = `${(((g.from - cur.start) / (cur.end - cur.start)) * 100).toFixed(2)}%`;
          s.style.width = `${(((g.to - g.from) / (cur.end - cur.start)) * 100).toFixed(2)}%`;
          box.append(s);
        }
      }
    }
    el.done.style.clipPath = `inset(0 ${((1 - frac) * 100).toFixed(2)}% 0 0)`;
    el.mark.style.left = `${(frac * 100).toFixed(2)}%`;
    el.mark.classList.toggle('is-off', !cur);
    icon.querySelector('.ring-arc').style.strokeDasharray = `${(frac * 100).toFixed(2)} 100`;
    const nightId = cur ? cur.id : next.nextDay ? 'fajr' : next.id;
    icon.classList.toggle('is-night', nightId === 'fajr' || nightId === 'maghrib' || nightId === 'isha');

    Array.from(dots.children).forEach((d, i) => {
      const id = IDS[i];
      flag(d, 'data-s', r.s[id] || null);
      flag(d, 'data-q', r.s[id] === 'on' && r.q && r.q[id] ? r.q[id] : null);
      flag(d, 'data-now', cur && cur.id === id && !r.s[id] ? '' : null);
    });

    put(el.title, cur ? nameOf(cur.id, P) : nextName);
    put(el.meta, tr(cur ? 'prayer.until' : 'prayer.at', { time: fmtTime(cur ? cur.end : next.start) }));
    let sub;
    if (Date.now() < state.flashUntil) sub = state.flash;
    else if (r.excused) sub = msg('prayer.excusedHint');
    else if (open && soon) sub = tr('prayer.tickHint', { duration: fmtLeft(cur.end - t) });
    else if (open && seg) {
      sub = tr(seg.kind === 'best' ? 'prayer.bestLeft' : seg.kind === 'good' ? 'prayer.goodLeft' : 'prayer.closingLeft', { duration: fmtLeft((seg.kind === 'closing' ? cur.end : seg.to) - t) });
    } else if (open) sub = tr('prayer.left', { duration: fmtLeft(cur.end - t) });
    else if (cur) sub = tr('prayer.prayedNext', { name: nextName, time: fmtTime(next.start) });
    else sub = tr('prayer.nextIn', { name: nextName, duration: fmtLeft(next.start - t) });
    put(el.sub, sub);

    for (const w of P.windows) {
      const row = rows[w.id], s = r.s[w.id];
      const isNow = cur && cur.id === w.id;
      const st = t < w.start ? 'upcoming' : s || (t < w.end ? 'open' : 'unmarked');
      const q = s === 'on' && r.q ? r.q[w.id] : null;
      const nowSeg = st === 'open' && isNow ? segAt(w, t) : null;
      flag(row.b, 'data-state', st);
      flag(row.b, 'data-now', isNow ? '' : null);
      flag(row.b, 'data-q', q || (nowSeg && nowSeg.kind) || null);
      flag(row.b, 'data-pick', state.picking === w.id ? '' : null);
      flag(row.b, 'data-locked', s === 'on' || s === 'late' ? '' : null);
      put(row.name, nameOf(w.id, P));
      put(row.time, fmtTime(w.start));
      let note = '';
      if (st === 'open') {
        note = isNow && before && t >= w.end - before ? tr('prayer.endsShort', { duration: fmtLeft(w.end - t) })
          : nowSeg && nowSeg.kind !== 'good' ? String(SEG[nowSeg.kind]) : tr('prayer.now');
      } else if (q === 'best') note = msg('prayer.bestNote');
      else if (q === 'closing') note = tr('prayer.lateNote');
      else if (st === 'late') note = msg('prayer.madeUpNote');
      else if (st === 'missed') note = msg('prayer.makeUpNote');
      else if (st === 'unmarked') note = msg('prayer.unmarked');
      put(row.note, note);
      row.b.disabled = st === 'upcoming';
    }

    const n = streak();
    const best = Math.max(rec.best, n);
    const streakText = tr('prayer.streakLabel', { streak: tr('count.days', { count: n }) });
    put(el.streak, n ? (best > n ? tr('prayer.best', { streak: streakText, best: I.number(best) }) : streakText) : best ? tr('prayer.bestStreak', { days: tr('count.days', { count: best }) }) : tr('prayer.noStreak'));
    put(el.qada, rec.qada ? tr('prayer.qadaCount', { count: I.number(rec.qada) }) : tr('prayer.caughtUp'));
    el.madeUp.classList.toggle('is-off', !rec.qada);
    put(el.hijri, hijri(t));
    el.excused.classList.toggle('is-on', !!r.excused);
    const footer = pill.card.querySelector('.pr-foot');
    pill.cardH = Math.max(314, 250 + footer.offsetHeight / (scaleUnits.k || 1) + 18);
  }

  function changed() {
    cache.clear();
    state.P = null;
    check();
    render();
  }

  // Кадр, настройки и внешний интерфейс

  I.subscribe(render);
  let tickAt = 0;
  onFrame((dt) => {
    const t = performance.now();
    pill.show(set.prayer);
    if (set.prayer && t - tickAt > 500) {
      tickAt = t;
      check();
      render();
    }
    pill.layout(dt);
    // Закрытие карточки отменяет открытый выбор отметки.
    if (state.picking && pill.ok < 0.05) {
      state.picking = null;
      render();
    }
  });

  const TIME_KEYS = new Set(['placeStatus', 'prayer', 'prayerMethod', 'prayerAsr', 'prayerIsha', 'hijriAdj', ...Object.values(ADJ)]);
  subscribeSettings((key) => {
    if (key === null || TIME_KEYS.has(key)) changed();
    else if (key === 'prayerSound' && soundPlayer) soundPlayer.preview(set.prayerSound);
    else render();
  });


  const prayerApi = {
    status: () => (ready() && state.P && !state.P.ok ? 'polar' : placeService.status()),
    method: () => choice(),
    timeOf: (id) => (ready() && state.P && state.P.ok ? fmtTime(state.P.T[id]) : '—'),
    hijri: () => hijri(now()),
    streak: () => streak(),
    best: () => rec.best,
    qada: () => rec.qada,
    setQada(n) { rec.qada = Math.max(0, Math.round(n)); save(); render(); },
    resetRecord() { rec.days = {}; rec.qada = 0; rec.best = 0; save(); changed(); },
    preview: (kind) => sound(kind || 'start'),
  };
  return { api: prayerApi, widget: pill };
}
