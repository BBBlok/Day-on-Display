import { clamp } from '../core/math.js';
import { load, store } from './tool-pill.js';

export const layoutKey = 'dod.layout.v1';
const EDGES = ['top', 'bottom'];
const PILLS = ['music', 'water', 'timer', 'prayer', 'sound', 'notes'];

export function validLayoutRows(rows) {
  if (!rows || !EDGES.every(edge => Array.isArray(rows[edge]))) return false;
  const ids = EDGES.flatMap(edge => rows[edge]);
  return ids.every(id => PILLS.includes(id)) && new Set(ids).size === ids.length;
}

// Расположение виджетов в двух центрированных рядах и режим перемещения. Ширина учитывает раскрытие самой большой карточки, скрытые элементы плавно освобождают место. Сохранение меняет только настройки расположения, не данные виджетов.
export function initLayout({ I, settings: settingsState, pill: toolkit, widgets, Spring, units: scaleUnits, set: setSetting, defaults: settingDefaults, dragClock, onFrame, runtime: runtimeState, emit: emitSetting, bloom: flowBloom, subscribe: subscribeSettings }) {

  const msg = I.message;
  const set = settingsState;
  const { h } = toolkit;
  const $ = (id) => document.getElementById(id);

  const HOME = { top: ['sound', 'prayer', 'notes'], bottom: ['water', 'music', 'timer'] };
  // Совместимость старого выбора верхнего расположения музыки с текущими рядами.
  const HOME_TOP = { top: ['water', 'music', 'timer'], bottom: ['sound', 'prayer', 'notes'] };

  const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const INFO = {
    notes: { label: msg('tasks.label'), key: 'notes', icon: svg('<rect x="5" y="3" width="14" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/>') },
    music: { label: msg('settings.nowPlaying'), short: msg('tabs.music'), key: 'showPill', icon: svg('<path d="M9 17.5V6.3l10-2.1v11.3"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/>') },
    water: { label: msg('water.title'), key: 'hydrate', icon: svg('<path d="M12 3.4c-2.4 3.4-6 7.5-6 11a6 6 0 0 0 12 0c0-3.5-3.6-7.6-6-11z"/>') },
    timer: { label: msg('tabs.timer'), key: 'pomo', icon: svg('<circle cx="12" cy="13.2" r="7.3"/><path d="M12 9.4v3.8l2.5 1.5M9.6 3h4.8"/>') },
    prayer: { label: msg('settings.prayerTimes'), key: 'prayer', icon: svg('<path d="M19.4 14.7A7.9 7.9 0 0 1 9.3 4.6a7.9 7.9 0 1 0 10.1 10.1z"/>') },
    sound: { label: msg('settings.soundscapes'), short: msg('layout.sounds'), key: 'sounds', icon: svg('<path d="M6.2 9v6M12 6v12M17.8 8.4v7.2"/>') },
    weather: { label: msg('tabs.weather'), key: 'weather', icon: svg('<path d="M7.2 18.6h9.9a3.9 3.9 0 0 0 .5-7.8 5.4 5.4 0 0 0-10.4-.9 4.4 4.4 0 0 0 0 8.7z"/>') },
  };
  const MINUS = svg('<path d="M7 12h10"/>');
  const PLUS = svg('<path d="M12 6.5v11M6.5 12h11"/>');
  const MOVE_TO_CORNERS = svg('<path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5M4 4l5.5 5.5M20 4l-5.5 5.5M20 20l-5.5-5.5M4 20l5.5-5.5"/>');

  // Геометрия задана в единицах интерфейса: один пиксель при высоте 1080p до применения масштаба.
  const GAP = 14, TOP = 30, BOTTOM = 88, PILL_H = 40, GHOST_W = 112, MARGIN = 40;

  const W = widgets;
  const copy = (r) => ({ top: [...r.top], bottom: [...r.bottom] });

  // Ряды виджетов

  const saved = load(layoutKey, { rows: null, spots: null });
  // Переводит старые позиции слева/по центру/справа в порядок элементов каждого ряда.
  function fromSpots(sp) {
    const r = { top: [], bottom: [] };
    for (const edge of EDGES) for (const col of ['left', 'center', 'right']) for (const id of PILLS) if (sp[id] === `${edge}-${col}`) r[edge].push(id);
    return r;
  }
  const validRows = saved.rows && EDGES.every(edge => Array.isArray(saved.rows[edge]));
  const validSpots = saved.spots && typeof saved.spots === 'object' && !Array.isArray(saved.spots);
  const rows = validRows ? copy(saved.rows) : validSpots ? fromSpots(saved.spots) : copy(set.pillPos === 'top' ? HOME_TOP : HOME);
  // До первого изменения пользовательского порядка используются актуальные значения по умолчанию.
  let moved = !!(validRows || validSpots);
  const save = () => store(layoutKey, { rows: moved ? rows : null });

  const on = (id) => !!set[INFO[id].key];
  const rowOf = (id) => (rows.top.includes(id) ? 'top' : 'bottom');
  const homeOf = (id) => (HOME.top.includes(id) ? 'top' : 'bottom');

  let editing = false;
  let drag = null;
  const carried = () => (drag && drag.moved && W[drag.id] ? drag.id : null);

  // Состояние карточки хранит её присутствие в ряду, горизонтальное и вертикальное смещения. При переносе между рядами прежнее место закрывается отдельно от появления нового.
  const presence = () => new Spring(0, 1, 0.3);
  const motion = () => ({ off: new Spring(0, 0.86, 0.38), gy: new Spring(0, 0.86, 0.4) });
  const mo = {};
  PILLS.forEach((id) => {
    mo[id] = {
      x: 0, tx: 0, w: 0, ...motion(), pres: presence(),
      glide: null, at: null, idx: 0, hold: false, fresh: true, t: '',
    };
  });

  // Вычисляет текущую ширину карточки, включая раскрытие и временный заполнитель музыки в режиме редактирования.
  function width(id) {
    const w = W[id], m = mo[id];
    if (w && w.shown && w.Wpx) m.w = w.Wpx;
    else if (editing && on(id)) m.w = GHOST_W * scaleUnits.k;
    return m.w;
  }
  const heightOf = (id) => (W[id] && W[id].shown ? W[id].Hpx : PILL_H * scaleUnits.k);
  const compactOf = (id) => (W[id].shown || !editing ? W[id].compactPx() : GHOST_W * scaleUnits.k);
  const showing = (id) => !!W[id] && on(id) && (W[id].shown || editing) && id !== carried() && !mo[id].at;
  let insetRow = '';
  function topOf(edge, hh) {
    const inset = edge === insetRow ? 60 : 0;
    return edge === 'top' ? (TOP + inset) * scaleUnits.k : window.innerHeight - (BOTTOM + inset) * scaleUnits.k - hh;
  }

  // Проверяет вместимость ряда: сумма компактных ширин плюс запас под самое широкое раскрытие.
  function rowWidth(ids) {
    const k = scaleUnits.k;
    let sum = 0, grow = 0, n = 0;
    for (const id of ids) {
      if (!W[id] || !on(id)) continue;
      const c = compactOf(id);
      sum += c;
      grow = Math.max(grow, W[id].openPx() - c);
      n++;
    }
    return n ? sum + GAP * k * (n - 1) + grow : 0;
  }

  function fits(ids) {
    return rowWidth(ids) <= window.innerWidth - 2 * MARGIN * scaleUnits.k;
  }

  // На тесном экране оставляем под кнопку место у края, не меняя порядок карточек.
  function reserveCorner() {
    const edge = set.settingsCorner.startsWith('top') ? 'top' : 'bottom';
    const room = window.innerWidth - 2 * (64 * scaleUnits.pk + GAP * scaleUnits.k);
    const next = runtimeState.settingsButton !== 'hidden' && rowWidth(rows[edge]) > room ? edge : '';
    if (next !== insetRow) {
      insetRow = next;
      document.body.dataset.insetRow = next;
    }
  }

  // Рассчитывает центры ряда с учётом плавного появления и раскрытия. При раскрытии соседи раздвигаются симметрично вокруг карточки.
  function centres(items) {
    const g = GAP * scaleUnits.k;
    let total = 0, any = 0;
    for (const it of items) { total += (it.w + g) * it.p; any += it.p; }
    total -= g * Math.min(1, any);
    let x = window.innerWidth / 2 - total / 2;
    const out = [];
    for (const it of items) {
      out.push(x + (it.w * it.p) / 2);
      x += (it.w + g) * it.p;
    }
    return out;
  }

  // Под курсором резервируется место вставки; прежнее место перетаскиваемой карточки закрывается. Размер разрыва изменяется плавно.
  const gaps = [];
  let live = null;
  function aim(t) {
    drag.target = t;
    const want = t && !t.full ? t : null;
    live = null;
    for (const g of gaps) {
      if (want && g.edge === want.edge && g.at === want.index) live = g;
      else g.p.target = 0;
    }
    if (want && !live) {
      live = { edge: want.edge, at: want.index, w: compactOf(drag.id), p: presence(), x: 0 };
      gaps.push(live);
    }
    if (live) live.p.target = 1;
  }

  function layoutRows(dt) {
    const c = carried();
    for (let i = gaps.length - 1; i >= 0; i--) {
      const g = gaps[i];
      g.p.step(dt);
      if (!g.p.target && g.p.x < 0.004) gaps.splice(i, 1);
    }
    for (const edge of EDGES) {
      const ids = rows[edge].filter((id) => !mo[id].at);
      for (const id of PILLS) if (mo[id].at === edge) ids.splice(Math.min(mo[id].idx, ids.length), 0, id);
      const items = ids.map((id) => {
        const m = mo[id];
        m.pres.target = showing(id) ? 1 : 0;
        if (m.fresh) m.pres.snap(m.pres.target);
        return { id, w: width(id), p: m.pres.step(dt) };
      });
      const plain = items.slice();
      gaps.filter((g) => g.edge === edge).sort((a, b) => b.at - a.at).forEach((g) => {
        let pos = 0, n = 0;
        while (pos < plain.length && n < g.at) { if (plain[pos].id !== c) n++; pos++; }
        items.splice(pos, 0, { gap: g, w: g.w, p: g.p.x });
      });
      const xs = centres(items);
      items.forEach((it, i) => {
        if (it.gap) { it.gap.x = xs[i]; return; }
        const m = mo[it.id];
        m.tx = xs[i];
        if (m.fresh) { m.off.snap(0); m.fresh = false; }
        if (m.glide !== null) { kick(m.off, m.glide - m.tx); m.glide = null; }
        if (!m.hold) m.x = m.tx + m.off.step(dt);
      });
    }
  }

  function kick(sp, x) { sp.x = x; sp.v = 0; sp.target = 0; }

  // Возвращает экранную позицию с учётом текущей анимации и перетаскивания.
  function visual(id) {
    const m = mo[id], w = width(id), hh = heightOf(id);
    const d = id === carried() ? drag : null;
    const x = d ? d.x0c + d.dx : m.x, dy = d ? d.dy0 + d.dy : m.gy.x;
    return { left: x - w / 2, top: topOf(d ? d.edge0 : m.at || rowOf(id), hh) + dy, w, h: hh, x };
  }

  function place(id, dt) {
    const w = W[id];
    if (!w) return;
    const m = mo[id], d = id === carried() ? drag : null;
    const edge = d ? d.edge0 : m.at || rowOf(id);
    if (w.wrap.dataset.pos !== edge) w.wrap.dataset.pos = edge;
    let x = m.x, dy = m.gy.step(dt);
    if (d) { x = d.x0c + d.dx; dy = d.dy0 + d.dy; }
    const t = `translate(${x.toFixed(1)}px, ${dy.toFixed(1)}px) translateX(-50%)`;
    if (t !== m.t) { w.wrap.style.transform = t; m.t = t; }
  }

  // При программной смене ряда карточка сначала исчезает на прежнем месте, затем появляется в новом.
  function dissolve(id, from) {
    const m = mo[id], el = W[id].el;
    m.idx = rows[from].filter((x) => !mo[x].at).indexOf(id);
    m.at = from;
    m.hold = true;
    el.classList.add('is-moving');
    clearTimeout(m.timer);
    m.timer = setTimeout(() => {
      m.at = null;
      m.hold = false;
      m.pres.snap(0);
      m.off.snap(0);
      m.gy.snap(0);
      el.classList.remove('is-moving');
    }, 380);
  }

  function setRows(next) {
    for (const id of PILLS) {
      const from = rowOf(id), to = next.top.includes(id) ? 'top' : 'bottom';
      if (from !== to && showing(id)) dissolve(id, from);
      else if (!mo[id].hold) mo[id].glide = mo[id].x;
    }
    rows.top = [...next.top];
    rows.bottom = [...next.bottom];
    moved = true;
    save();
  }

  // Нормализует раскладку: каждый виджет находится ровно в одном ряду; включённому элементу ищется место с учётом вместимости.
  const was = {};
  function settle() {
    const seen = new Set();
    let changed = false;
    for (const edge of EDGES) {
      const kept = rows[edge].filter((id) => PILLS.includes(id) && !seen.has(id) && seen.add(id));
      if (kept.length !== rows[edge].length) changed = true;
      rows[edge] = kept;
    }
    for (const id of PILLS) if (!seen.has(id)) { rows[homeOf(id)].push(id); changed = true; }
    for (const id of PILLS) {
      if (!on(id) || was[id] === undefined || was[id]) continue;
      const e = rowOf(id), o = e === 'top' ? 'bottom' : 'top';
      if (!fits(rows[e]) && fits([...rows[o], id])) {
        rows[e] = rows[e].filter((x) => x !== id);
        rows[o].push(id);
        changed = true;
      }
    }
    PILLS.forEach((id) => { was[id] = on(id); });
    if (changed) { moved = true; save(); }
  }

  // Высота самого высокого раскрытого виджета задаёт границу для размещения текста песни.
  function edgeH(edge) {
    let hh = 0;
    for (const id of rows[edge]) if (on(id) && W[id] && W[id].shown) hh = Math.max(hh, W[id].Hpx);
    return hh && edge === insetRow ? hh + 60 * scaleUnits.k : hh;
  }

  // Элементы режима перемещения

  const dim = h('div', 'edit-dim', { 'aria-hidden': 'true' });
  $('field').after(dim);

  const layer = h('div', 'edit-layer');
  document.body.insertBefore(layer, $('settingsWrap'));

  const slotEl = h('div', 'ed-spot');
  const settingsWrap = $('settingsWrap');
  const buttonMotion = motion();
  const cornerSpot = h('div', 'ed-spot ed-corner');
  const cornerWidth = presence();
  layer.append(cornerSpot);
  const zone = h('div', 'ed-zone');
  const guideV = h('div', 'ed-guide is-v');
  const guideH = h('div', 'ed-guide is-h');
  layer.append(slotEl, zone, guideV, guideH);

  const handles = {};
  for (const id of ['clock', 'weather', 'settings', ...PILLS]) {
    const hd = h('div', W[id] ? 'ed-handle is-pill' : 'ed-handle', { 'data-id': id });
    if (W[id]) {
      const ghost = h('div', 'ed-ghost');
      ghost.innerHTML = INFO[id].icon;
      ghost.append(h('span', '', null, INFO[id].short || INFO[id].label));
      hd.append(ghost);
    }
    if (id === 'settings') {
      hd.classList.add('ed-corner');
      const badge = h('span', 'ed-move', { 'aria-hidden': 'true' });
      badge.innerHTML = MOVE_TO_CORNERS;
      hd.append(badge);
    } else if (id !== 'clock') {
      const minus = h('button', 'ed-minus', { type: 'button', 'aria-label': msg('layout.hide', () => ({ name: INFO[id].label })) });
      minus.innerHTML = MINUS;
      minus.addEventListener('pointerdown', (e) => e.stopPropagation());
      minus.addEventListener('click', (e) => { e.stopPropagation(); hide(id); });
      hd.append(minus);
    }
    hd.addEventListener('pointerdown', (e) => startDrag(e, id));
    handles[id] = hd;
    layer.append(hd);
  }

  const add = h('button', 'ed-add', { type: 'button', 'aria-label': msg('layout.hiddenWidgets') });
  add.innerHTML = `<span class="ed-add-glass glass">${PLUS}</span><span class="ed-count"></span>`;
  const count = add.lastChild;
  const done = h('button', 'ed-done', { type: 'button' }, msg('action.done'));
  const sheet = h('div', 'ed-sheet glass');
  const toast = h('div', 'ed-toast glass');
  toast.append(h('span', '', null, msg('layout.dragHint')), h('small', '', null, msg('layout.iconsHint')));
  layer.append(add, done, sheet, toast);

  // Список скрытых виджетов

  let sheetOpen = false;
  function openSheet(v) {
    sheetOpen = v;
    sheet.classList.toggle('is-open', v);
    add.classList.toggle('is-open', v);
    if (v) renderSheet();
  }

  const hiddenIds = () => Object.keys(INFO).filter((id) => !on(id));

  function renderSheet() {
    const ids = hiddenIds();
    count.textContent = ids.length || '';
    count.classList.toggle('is-off', !ids.length);
    if (!sheetOpen) return;
    const list = ids.map((id) => {
      const b = h('button', 'ed-row', { type: 'button' });
      const icon = h('span', 'ed-ic'), plus = h('span', 'ed-plus');
      icon.innerHTML = INFO[id].icon;
      plus.innerHTML = PLUS;
      b.append(icon, h('span', '', null, INFO[id].label), plus);
      b.addEventListener('click', () => setSetting(INFO[id].key, true));
      return b;
    });
    const reset = h('button', 's-reset', { type: 'button' }, msg('layout.reset'));
    reset.addEventListener('click', resetLayout);
    sheet.replaceChildren(
      h('div', 'ed-title', null, msg('layout.hidden')),
      ...(list.length ? list : [h('p', 'ed-empty', null, msg('layout.allVisible'))]),
      h('div', 'ed-foot', null, reset),
      h('p', 'ed-tip', null, msg('layout.iconsHint')),
    );
  }

  I.subscribe(() => { if (sheetOpen) renderSheet(); });
  add.addEventListener('click', (e) => { e.stopPropagation(); openSheet(!sheetOpen); });
  done.addEventListener('click', (e) => { e.stopPropagation(); setEditing(false); });

  function hide(id) {
    const r = handles[id].getBoundingClientRect(), to = add.getBoundingClientRect();
    const bead = h('div', 'ed-bead');
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    bead.style.left = `${x}px`;
    bead.style.top = `${y}px`;
    layer.append(bead);
    const dx = to.left + to.width / 2 - x, dy = to.top + to.height / 2 - y;
    bead.animate(
      [{ translate: '0 0', scale: 1, opacity: 0.9 }, { translate: `${dx}px ${dy}px`, scale: 0.4, opacity: 0.2 }],
      { duration: 560, easing: 'cubic-bezier(.5, 0, .2, 1)' },
    ).finished.then(() => {
      bead.remove();
      add.classList.remove('is-bump');
      void add.offsetWidth;
      add.classList.add('is-bump');
    }, () => bead.remove());
    setSetting(INFO[id].key, false);
  }

  const pillsHome = () => setRows(copy(HOME));

  function resetLayout() {
    pillsHome();
    setSetting('clockX', settingDefaults.clockX);
    setSetting('clockY', settingDefaults.clockY);
    setSetting('settingsCorner', settingDefaults.settingsCorner);
    setSetting('weatherPos', settingDefaults.weatherPos);
  }

  // Перетаскивание

  const wxEl = $('wx');
  let lastDrop = 0;

  function startDrag(e, id) {
    if (drag || e.button !== 0 || (mo[id] && mo[id].at)) return;
    e.preventDefault();
    e.stopPropagation();
    if (sheetOpen) openSheet(false);
    drag = { id, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, moved: false, target: null };
    if (id === 'settings') {
      drag.startX = buttonMotion.off.x;
      drag.startY = buttonMotion.gy.x;
      window.addEventListener('pointercancel', cancelButton);
      window.addEventListener('blur', cancelButton);
    }
    if (W[id]) {
      drag.x0c = mo[id].x;
      drag.dy0 = mo[id].gy.x;
      drag.edge0 = mo[id].at || rowOf(id);
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function lift(id, v) {
    layer.classList.toggle('is-dragging', v);
    layer.dataset.drag = v ? (W[id] ? 'pill' : id) : '';
    handles[id].classList.toggle('is-lifted', v);
    if (id === 'settings') settingsWrap.classList.toggle('is-lifted', v);
    if (W[id]) {
      W[id].el.classList.toggle('is-lifted', v);
      W[id].wrap.classList.toggle('is-lifted', v);
    }
  }

  function onMove(e) {
    if (!drag) return;
    drag.dx = e.clientX - drag.x0;
    drag.dy = e.clientY - drag.y0;
    if (!drag.moved) {
      if (Math.hypot(drag.dx, drag.dy) < 4) return;
      drag.moved = true;
      if (drag.id === 'clock') clockStart();
      lift(drag.id, true);
    }
    if (drag.id === 'settings') moveButton(e);
    else if (W[drag.id]) aim(pickSlot(e.clientX, e.clientY));
    else if (drag.id === 'clock') clockMove();
    else weatherMove(e.clientY);
  }

  // Как у карточек, середина экрана не принимает перенос. Отпускание там отменяет жест.
  function pickCorner(x, y) {
    const side = x < window.innerWidth / 3 ? 'left' : x > window.innerWidth * 2 / 3 ? 'right' : '';
    const edge = y < window.innerHeight * 0.36 ? 'top' : y > window.innerHeight * 0.64 ? 'bottom' : '';
    return side && edge ? `${edge}-${side}` : '';
  }

  function shiftButton(x, y) {
    const shift = x || y ? `translate(${x}px, ${y}px)` : '';
    settingsWrap.style.transform = handles.settings.style.transform = shift;
  }

  function moveButton(e) {
    shiftButton(drag.startX + drag.dx, drag.startY + drag.dy);
    const corner = pickCorner(e.clientX, e.clientY);
    if (corner === drag.target) return;
    drag.target = corner;
    cornerSpot.classList.toggle('is-target', !!corner);
    if (corner) {
      cornerSpot.dataset.corner = corner;
      cornerWidth.snap(0);
      cornerWidth.target = 1;
    }
  }

  function dropButton(event) {
    cornerSpot.classList.remove('is-target');
    // Хост может пропустить последнее движение или отменить жест отпусканием в (-1, -1).
    const corner = event && event.clientX >= 0 && event.clientY >= 0 && pickCorner(event.clientX, event.clientY);
    const before = settingsWrap.getBoundingClientRect();
    shiftButton(0, 0);
    if (corner) setSetting('settingsCorner', corner);
    const after = settingsWrap.getBoundingClientRect();
    // Оставляем кнопку под мышью и гасим смещение до нового угла теми же пружинами, что у карточек.
    kick(buttonMotion.off, before.left - after.left);
    kick(buttonMotion.gy, before.top - after.top);
    shiftButton(buttonMotion.off.x, buttonMotion.gy.x);
  }

  function animateButton(dt) {
    if (drag?.id === 'settings') {
      if (drag.target && cornerWidth.x < 1) {
        const w = cornerWidth.step(dt);
        if (w > 0.999) cornerWidth.snap(1);
        cornerSpot.style.scale = `${cornerWidth.x} 1`;
      }
      return;
    }
    const { off, gy } = buttonMotion;
    if (!off.x && !gy.x) return;
    off.step(dt);
    gy.step(dt);
    if (Math.abs(off.x) + Math.abs(gy.x) < 0.05) {
      off.snap(0);
      gy.snap(0);
    }
    shiftButton(off.x, gy.x);
  }

  function cancelButton() {
    if (drag?.id === 'settings') onUp(null);
  }

  function onUp(event) {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('blur', cancelButton);
    window.removeEventListener('pointercancel', cancelButton);
    const d = drag;
    if (!d || !d.moved) { drag = null; return; }
    lastDrop = performance.now();
    if (d.id === 'settings') dropButton(event);
    else if (W[d.id]) dropPill(d);
    else if (d.id === 'clock') clockDrop();
    else weatherDrop();
    lift(d.id, false);
    drag = null;
  }

  // Ряд выбирается по верхней/нижней трети экрана. Индекс вставки считается без временного разрыва, чтобы цель не смещалась вслед за собственным резервом места.
  function pickSlot(px, py) {
    const vh = window.innerHeight;
    const edge = py < vh * 0.36 ? 'top' : py > vh * 0.64 ? 'bottom' : null;
    if (!edge) return null;
    const list = rows[edge].filter((id) => id !== drag.id && !mo[id].at);
    if (!fits([...list, drag.id])) return { edge, full: true };
    const xs = centres(list.map((id) => ({ id, w: width(id), p: mo[id].pres.x })));
    let index = 0;
    list.forEach((id, i) => { if (mo[id].pres.x > 0.5 && xs[i] < px) index = i + 1; });
    return { edge, index };
  }

  function dropPill(d) {
    const id = d.id, m = mo[id], t = d.target;
    const before = visual(id);
    if (t && !t.full && live) {
      for (const edge of EDGES) rows[edge] = rows[edge].filter((x) => x !== id);
      rows[t.edge].splice(Math.min(t.index, rows[t.edge].length), 0, id);
      m.pres.x = live.p.x;
      m.pres.v = 0;
      gaps.splice(gaps.indexOf(live), 1);
      moved = true;
      save();
    }
    for (const g of gaps) g.p.target = 0;
    live = null;
    m.glide = before.x;
    m.x = before.x;
    kick(m.gy, before.top - topOf(rowOf(id), heightOf(id)));
  }

  // Смещение часов ограничено долей экрана: значение ±1 в настройках соответствует ±30%.
  function clockStart() {
    const r = clockRect(), vw = window.innerWidth, vh = window.innerHeight;
    drag.cx = set.clockX;
    drag.cy = set.clockY;
    // Опорный центр измеряется без пользовательского смещения.
    drag.nx = r ? r.left + r.w / 2 - set.clockX * 0.3 * vw : vw / 2;
    drag.ny = r ? r.top + r.h / 2 - set.clockY * 0.3 * vh : vh / 2;
  }

  function clockMove() {
    const vw = window.innerWidth, vh = window.innerHeight, pull = 16 * scaleUnits.k;
    let fx = clamp(drag.cx + drag.dx / (0.3 * vw), -1, 1);
    let fy = clamp(drag.cy + drag.dy / (0.3 * vh), -1, 1);
    const x = drag.nx + fx * 0.3 * vw, y = drag.ny + fy * 0.3 * vh;
    const gx = [vw / 2, vw / 3, vw * 2 / 3].find((g) => Math.abs(x - g) < pull);
    const gy = [drag.ny + settingDefaults.clockY * 0.3 * vh, vh / 3, vh * 2 / 3].find((g) => Math.abs(y - g) < pull);
    if (gx !== undefined) fx = (gx - drag.nx) / (0.3 * vw);
    if (gy !== undefined) fy = (gy - drag.ny) / (0.3 * vh);
    drag.fx = clamp(fx, -1, 1);
    drag.fy = clamp(fy, -1, 1);
    guide(guideV, gx, 'X');
    guide(guideH, gy, 'Y');
    dragClock({ x: drag.fx, y: drag.fy });
  }

  function guide(el, at, axis) {
    el.classList.toggle('is-on', at !== undefined);
    if (at !== undefined) el.style.transform = `translate${axis}(${at.toFixed(1)}px)`;
  }

  function clockDrop() {
    guide(guideV);
    guide(guideH);
    const round = (v) => Math.round(v * 1000) / 1000;
    if (drag.fx !== undefined) {
      setSetting('clockX', round(drag.fx));
      setSetting('clockY', round(drag.fy));
    }
    dragClock(null);
  }

  // Перемещение погоды выбирает размещение над датой или рядом с ней.
  function weatherMove(py) {
    wxEl.style.translate = `${drag.dx.toFixed(1)}px ${drag.dy.toFixed(1)}px`;
    const ref = $('date').getBoundingClientRect(), line = $('dateLine').getBoundingClientRect();
    const r = (ref.height ? ref : line);
    drag.home = py < r.top ? 'above' : 'beside';
    const k = scaleUnits.k, w = wxEl.offsetWidth + 16 * k, hh = wxEl.offsetHeight + 10 * k;
    const box = drag.home === 'above'
      ? { left: line.left + line.width / 2 - w / 2, top: line.top - hh - 4 * k }
      : { left: (ref.height ? ref.right : line.left) + 6 * k, top: r.top + r.height / 2 - hh / 2 };
    zone.style.transform = `translate(${box.left.toFixed(1)}px, ${box.top.toFixed(1)}px)`;
    zone.style.width = `${w.toFixed(1)}px`;
    zone.style.height = `${hh.toFixed(1)}px`;
  }

  function weatherDrop() {
    const before = wxEl.getBoundingClientRect();
    wxEl.style.translate = '';
    if (drag.home && drag.home !== set.weatherPos) setSetting('weatherPos', drag.home);
    const after = wxEl.getBoundingClientRect();
    wxEl.animate(
      [{ translate: `${before.left - after.left}px ${before.top - after.top}px` }, { translate: '0 0' }],
      { duration: 520, easing: 'cubic-bezier(.2, .9, .3, 1.15)' },
    );
  }

  // Отрисовка режима перемещения

  function clockRect() {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    document.querySelectorAll('#focusBlock > :not(.clock), #clockFace').forEach((e) => {
      const q = e.getBoundingClientRect();
      if (!q.width || !q.height) return;
      l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
    });
    return l === Infinity ? null : { left: l, top: t, w: r - l, h: b - t };
  }

  function put(el, r, pad, show) {
    el.classList.toggle('is-off', !show);
    if (!show) return;
    const p = pad || 0;
    const s = `${(r.left - p).toFixed(1)}|${(r.top - p).toFixed(1)}|${(r.w + 2 * p).toFixed(1)}|${(r.h + 2 * p).toFixed(1)}`;
    if (el._s === s) return;
    el._s = s;
    const [x, y, w, hh] = s.split('|');
    el.style.transform = `translate(${x}px, ${y}px)`;
    el.style.width = `${w}px`;
    el.style.height = `${hh}px`;
  }

  function frameEdit() {
    const k = scaleUnits.k;
    for (const id of PILLS) {
      const show = on(id) && !!W[id];
      put(handles[id], show ? visual(id) : null, 0, show);
      if (show) handles[id].classList.toggle('is-ghost', !W[id].shown);
    }
    const cr = clockRect();
    put(handles.clock, cr, 18 * k, !!cr);
    const wxOn = !wxEl.classList.contains('is-off');
    const wr = wxOn ? wxEl.getBoundingClientRect() : null;
    put(handles.weather, wr && { left: wr.left, top: wr.top, w: wr.width, h: wr.height }, 6 * k, wxOn);

    const t = carried() && drag.target;
    slotEl.classList.toggle('is-target', !!t && !t.full);
    slotEl.classList.toggle('is-full', !!t && !!t.full);
    if (t && !t.full && live) {
      const hh = PILL_H * k, w = live.w * live.p.x;
      put(slotEl, { left: live.x - w / 2, top: topOf(live.edge, hh), w, h: hh }, 0, true);
    } else if (t && t.full) {
      const xs = rows[t.edge].filter((id) => showing(id)).map((id) => visual(id));
      const end = xs.length ? Math.max(...xs.map((r) => r.left + r.w)) : window.innerWidth / 2;
      const hh = PILL_H * k;
      put(slotEl, { left: end + GAP * k, top: topOf(t.edge, hh), w: 64 * k, h: hh }, 0, true);
    }
  }

  onFrame((dt) => {
    animateButton(dt);
    reserveCorner();
    layoutRows(dt);
    for (const id of PILLS) place(id, dt);
    if (editing) frameEdit();
  });

  // Вход и выход из режима

  let enteredAt = 0;
  function setEditing(v) {
    if (editing === v) return;
    editing = v;
    runtimeState.editing = v;
    document.body.classList.toggle('editing', v);
    layer.classList.toggle('is-on', v);
    if (v) {
      enteredAt = performance.now();
      renderSheet();
      toast.classList.add('is-on');
    } else {
      openSheet(false);
      toast.classList.remove('is-on');
      if (drag) onUp();
    }
    emitSetting('editing');
  }

  // Нажатие на пустое место сначала закрывает список скрытого, затем режим.
  layer.addEventListener('click', (e) => {
    const t = performance.now();
    if (e.target !== layer || t - lastDrop < 300 || t - enteredAt < 500) return;
    if (sheetOpen) openSheet(false);
    else setEditing(false);
  });

  // После заполнения кольца можно сразу тянуть кнопку, не отпуская мышь.
  const HOLD = 650;
  let press = null;
  const empty = (t) => t === document.body || t === document.documentElement || t.id === 'field';
  function endPress(fin) {
    if (!press) return;
    clearTimeout(press.timer);
    const ring = press.ring;
    if (fin) {
      ring.classList.add('is-done');
      setTimeout(() => ring.remove(), 420);
    } else {
      ring.remove();
    }
    press = null;
  }
  window.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    // Новое нажатие завершает предыдущее, даже если отпускание потерялось.
    endPress(false);
    const button = e.target.closest('.settings:not(.is-open) .s-trigger');
    if (editing) return;
    if (!button && !empty(e.target)) return;
    const ring = h('div', 'ed-press');
    ring.innerHTML = '<svg viewBox="0 0 36 36"><circle cx="18" cy="18" r="15" pathLength="1"/></svg>';
    ring.style.left = `${e.clientX}px`;
    ring.style.top = `${e.clientY}px`;
    document.body.append(ring);
    const x = e.clientX, y = e.clientY;
    const gesture = { x, y, ring, pointerId: e.pointerId, timer: setTimeout(() => {
      if (press !== gesture) return;
      endPress(true);
      setEditing(true);
      if (button) startDrag(e, 'settings');
      if (flowBloom) flowBloom(x, y, 1);
    }, HOLD) };
    press = gesture;
  });
  window.addEventListener('pointermove', (e) => {
    if (press?.pointerId !== e.pointerId) return;
    if (!(e.buttons & 1) || Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) endPress(false);
  });
  function cancelPress(e) {
    if (press?.pointerId === e.pointerId) endPress(false);
  }
  window.addEventListener('pointerup', cancelPress);
  window.addEventListener('pointercancel', cancelPress);
  window.addEventListener('blur', () => endPress(false));

  function syncCorner() {
    settingsWrap.dataset.corner = handles.settings.dataset.corner = set.settingsCorner;
    handles.settings.classList.toggle('is-off', runtimeState.settingsButton === 'hidden');
  }
  syncCorner();

  const ALL_KEYS = new Set(Object.values(INFO).map((i) => i.key));
  subscribeSettings((key) => {
    if (key === null || key === 'settingsCorner' || key === 'settingsButton') syncCorner();
    if (key === null) pillsHome();
    if (key === null || ALL_KEYS.has(key)) {
      settle();
      renderSheet();
    }
  });

  settle();
  renderSheet();

  const layoutApi = { edit: setEditing, editing: () => editing, edgeH, reset: resetLayout, rows: () => copy(rows) };

  // Параметр ?edit открывает режим при запуске превью.
  if (new URLSearchParams(location.search).has('edit')) setTimeout(() => setEditing(true), 300);
  return layoutApi;
}
