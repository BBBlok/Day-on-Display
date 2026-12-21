import { clamp } from '../core/math.js';
import { fromHTML, load, store, dayKey } from '../ui/tool-pill.js';
// Учёт воды вместе с напоминанием и представлением; владеет только dod.water.v1 и своей карточкой.
  export function initWater({ I, pill: toolkit, chime: playChime, onFrame, subscribe: subscribeSettings, settings: settingsState }) {

    const tr = I.t, msg = I.message;
    const set = settingsState;
    const { ToolPill, h } = toolkit;
    const chime = playChime;
    const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
    // Учёт воды

    const OZ = 29.5735;
    const DROP = 'M12 2.6c-.35 0-.67.18-.86.47C9.05 6.25 5.3 10.95 5.3 14.7a6.7 6.7 0 0 0 13.4 0c0-3.75-3.75-8.45-5.84-11.63A1.03 1.03 0 0 0 12 2.6z';
    const dropIcon = fromHTML(`<svg viewBox="0 0 24 24" class="ic-drop">
    <defs><clipPath id="dodDropClip"><path d="${DROP}"/></clipPath></defs>
    <g clip-path="url(#dodDropClip)">
      <rect class="drop-back" x="0" y="0" width="24" height="24"/>
      <rect class="drop-fill" x="0" y="0" width="24" height="24"/>
    </g>
    <path class="drop-line" d="${DROP}"/>
  </svg>`);

    const water = new ToolPill({ kind: 'water', cardW: 340, cardH: 160, icon: dropIcon, page: 'hydrate' });

    // Волнообразное заполнение карточки строится из двух полос с противоположным движением; уровень соответствует доле дневной цели.
    const WAVE = (a) => `<svg viewBox="0 0 200 20" preserveAspectRatio="none"><path d="M0 10Q12.5 ${10 - a} 25 10T50 10T75 10T100 10T125 10T150 10T175 10T200 10V20H0Z"/></svg>`;
    const level = h('div', 'tp-water', null, h('div', 'tp-water-body'));
    level.firstChild.innerHTML = `<i class="tp-wave tp-wave-back">${WAVE(8)}</i><i class="tp-wave tp-wave-front">${WAVE(7)}</i>`;
    water.el.insertBefore(level, water.el.firstChild);
    const wEl = {
      title: h('span', 'tp-title', null, msg('water.title')),
      meta: h('span', 'tp-meta'),
      fill: h('div', 'tp-fill'),
      sub: h('div', 'tp-sub'),
      drink: h('button', 'tp-btn tp-primary', { type: 'button' }),
      later: h('button', 'tp-btn tp-ghost', { type: 'button' }, msg('action.later')),
      undo: h('button', 'tp-round', { type: 'button', 'aria-label': msg('water.undo') }),
    };
    wEl.undo.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 7H5V3M5.4 7.1A8 8 0 1 1 4 12"/></svg>';
    water.card.append(
      h('div', 'tp-head', null, [wEl.title, wEl.meta]),
      h('div', 'tp-bar', null, wEl.fill),
      wEl.sub,
      h('div', 'tp-actions', null, [wEl.drink, wEl.later, wEl.undo]),
    );

    const WATER_KEY = 'dod.water.v1';
    const ws = load(WATER_KEY, { day: dayKey(), ml: 0, log: [], lastAt: 0, snoozeUntil: 0, alertFor: 0 });
    if (typeof ws.day !== 'string') ws.day = dayKey();
    if (!nonnegative(ws.ml)) ws.ml = 0;
    ws.log = Array.isArray(ws.log) ? ws.log.filter(item => item && nonnegative(item.t) && nonnegative(item.ml) && item.ml > 0).slice(-60) : [];
    for (const key of ['lastAt', 'snoozeUntil', 'alertFor']) if (!nonnegative(ws[key])) ws[key] = 0;
    const bootAt = Date.now();
    const saveWater = () => store(WATER_KEY, ws);

    function fmtVol(ml) {
      if (set.waterUnit === 'oz') return tr('units.ounces', { value: I.number(Math.round(ml / OZ)) });
      if (ml >= 1000) return tr('units.litres', { value: I.number(ml / 1000, { maximumFractionDigits: 2 }) });
      return tr('units.ml', { value: I.number(Math.round(ml)) });
    }
    function fmtPair(ml, goal) {
      const oz = set.waterUnit === 'oz';
      return tr('water.pair', { value: I.number(oz ? Math.round(ml / OZ) : ml / 1000, { maximumFractionDigits: 2 }), goal: I.number(oz ? Math.round(goal / OZ) : goal / 1000, { maximumFractionDigits: 2 }), unit: tr(oz ? 'units.ounces' : 'units.litres', { value: '' }).trim() });
    }

    function waterRollover() {
      const day = dayKey();
      if (ws.day === day) return;
      Object.assign(ws, { day, ml: 0, log: [], snoozeUntil: 0, alertFor: 0 });
      saveWater();
    }

    function inActiveHours(t) {
      const hr = new Date(t).getHours(), a = set.activeFrom, b = set.activeTo;
      return a < b ? hr >= a && hr < b : hr >= a || hr < b;
    }
    function activeStartToday() {
      const d = new Date();
      const previousDay = set.activeFrom >= set.activeTo && d.getHours() < set.activeTo;
      if (previousDay) d.setDate(d.getDate() - 1);
      d.setHours(set.activeFrom, 0, 0, 0);
      return d.getTime();
    }
    // Напоминание назначается после последней порции или начала активного периода, но не раньше двух минут после загрузки и окончания откладывания.
    function waterDueAt() {
      const base = Math.max(ws.lastAt || 0, activeStartToday());
      return Math.max(base + set.remindEvery * 60000, bootAt + 120000, ws.snoozeUntil || 0);
    }
    function waterAlerting(now) {
      return set.hydrate && set.waterRemind && ws.ml < set.waterGoal && inActiveHours(now) && now >= waterDueAt();
    }

    function untilText(ms) {
      const m = Math.max(1, Math.round(ms / 60000));
      return I.duration(m * 60);
    }

    function renderWater() {
      const now = Date.now();
      const frac = clamp(ws.ml / set.waterGoal, 0, 1);
      const alerting = waterAlerting(now);
      const value = fmtVol(ws.ml);
      if (water.value.textContent !== value) {
        water.value.textContent = value;
        water.measure();
      }
      wEl.meta.textContent = fmtPair(ws.ml, set.waterGoal);
      wEl.fill.style.width = `${(frac * 100).toFixed(1)}%`;
      water.el.style.setProperty('--lvl', frac.toFixed(3));
      water.el.toggleAttribute('data-empty', frac <= 0);
      wEl.drink.textContent = `+ ${fmtVol(set.cupSize)}`;
      wEl.later.classList.toggle('is-off', !alerting);
      wEl.undo.disabled = !ws.log.length;

      let sub;
      if (ws.ml >= set.waterGoal) sub = msg('water.goalReached');
      else if (alerting) sub = msg('water.drinkNow');
      else if (!set.waterRemind) sub = tr('water.remaining', { volume: fmtVol(set.waterGoal - ws.ml) });
      else if (!inActiveHours(now)) sub = tr('water.resume', { time: I.time(new Date(new Date(now).setHours(set.activeFrom, 0, 0, 0)), set.clock24) });
      else sub = tr('water.next', { duration: untilText(waterDueAt() - now) });
      wEl.sub.textContent = sub;
      water.el.classList.toggle('is-full', frac >= 1);
    }

    function drink() {
      waterRollover();
      ws.ml += set.cupSize;
      ws.log.push({ t: Date.now(), ml: set.cupSize });
      if (ws.log.length > 60) ws.log.shift();
      ws.lastAt = Date.now();
      ws.snoozeUntil = 0;
      saveWater();
      water.alert(false);
      renderWater();
      water.icon.animate(
        [{ transform: water.icon.style.transform + ' scale(1)' }, { transform: water.icon.style.transform + ' scale(1.18)' }, { transform: water.icon.style.transform + ' scale(1)' }],
        { duration: 520, easing: 'cubic-bezier(.3, 1.4, .5, 1)' },
      );
    }

    function undoCup() {
      waterRollover();
      const last = ws.log.pop();
      if (!last) return;
      ws.ml = Math.max(0, ws.ml - last.ml);
      ws.lastAt = ws.log.length ? ws.log[ws.log.length - 1].t : 0;
      saveWater();
      renderWater();
    }

    function snooze() {
      ws.snoozeUntil = Date.now() + 15 * 60000;
      saveWater();
      water.alert(false);
      renderWater();
    }

    wEl.drink.addEventListener('click', drink);
    wEl.undo.addEventListener('click', undoCup);
    wEl.later.addEventListener('click', snooze);

    function checkWater() {
      waterRollover();
      const now = Date.now();
      const alerting = waterAlerting(now);
      if (alerting) {
        const due = waterDueAt();
        if (ws.alertFor !== due) {
          // Срок уже показанного напоминания сохраняется, чтобы перезагрузка не повторяла его сразу.
          ws.alertFor = due;
          saveWater();
          water.alert(true);
          water.announce(7000);
          if (set.waterChime) chime([880, 1318.5]);
        }
      } else {
        water.alert(false);
      }
    }

    let tickAt = 0;
    onFrame((dt) => { const now = performance.now(); if (now - tickAt > 250) { tickAt = now; checkWater(); renderWater(); } water.show(set.hydrate); water.layout(dt); });
    subscribeSettings(() => { renderWater(); water.measure(); });
    I.subscribe(() => { renderWater(); water.measure(); });

    const waterApi = { today: () => ws.ml, resetToday() { Object.assign(ws, { ml: 0, log: [], lastAt: 0, snoozeUntil: 0, alertFor: 0 }); saveWater(); renderWater(); } };
    if (new URLSearchParams(location.search).get('open') === 'water') water.hovered = true;
    renderWater();


  return { api: waterApi, widget: water };
}
