import { clamp } from '../core/math.js';
import { hex, toHex } from '../appearance/colors.js';

// Настройки фона. Превью используют те же цвета, что и рендереры эффектов.
export function createBackgroundPage({ I, controls, settings, set, defaults, background, reveal }) {
  const { h, syncers, row, slider } = controls;
  const { t: tr, message: msg } = I;
  const pct = (v) => I.number(v, { style: 'percent', maximumFractionDigits: 0 });

  const previewUpdates = [];
  let openPick = null;

  function effectGroup(kind, kids) {
    const box = h('div', 's-backdrop-controls', null, kids);
    syncers.push(() => {
      box.hidden = settings.backdrop !== kind;
      if (kind === 'flow' && box.hidden) openPick?.();
    });
    return box;
  }

  // Собственная палитра потока. Квадрат задаёт насыщенность и яркость, полоса задаёт оттенок.
  const hsv2rgb = (hh, ss, vv) => {
    const f = (n) => { const k = (n + hh * 6) % 6; return vv - vv * ss * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5), f(3), f(1)];
  };
  const rgb2hsv = ([r, g, b]) => {
    const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
    let hh = 0;
    if (d) hh = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [hh / 6, mx ? d / mx : 0, mx];
  };
  // Фиксируем цвет по ЛКМ сразу: движение и отпускание указателя не меняют выбор.
  function pickOnPress(hit, field, apply) {
    hit.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      // Координаты считаем по цветному полю, включая клики возле закруглённых углов.
      const { left, top, width, height } = field.getBoundingClientRect();
      if (width && height) apply(clamp((event.clientX - left) / width, 0, 1), clamp((event.clientY - top) / height, 0, 1));
    });
  }

  function flowColour(i) {
    const key = `flowC${i}`;
    const sw = h('button', 'fl-sw', { type: 'button', 'aria-label': msg('background.changeColorNumber', { n: i + 1 }), title: msg('background.changeColor'), 'aria-expanded': 'false', 'aria-controls': `flow-picker-${i}` });
    const name = h('span', null, { id: `flow-color-${i}` }, msg('background.colorNumber', { n: i + 1 }));
    const label = h('span', 's-label fl-label', null, [sw, name]);
    const weight = slider(`flowW${i}`, 0, 6, (v) => I.number(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), 0.1);
    weight.querySelector('[role=slider]').setAttribute('aria-labelledby', name.id);
    const r = h('div', 's-row', null, [label, weight]);

    const svKnob = h('i', 'fl-knob'), hueKnob = h('i', 'fl-knob');
    const sv = h('div', 'fl-sv', null, svKnob), hue = h('div', 'fl-hue', null, hueKnob);
    const svHit = h('div', 'fl-hit', null, sv), hueHit = h('div', 'fl-hit', null, hue);
    const code = h('span', 'fl-hex');
    const back = h('button', 's-mini', { type: 'button' }, msg('background.usePreset'));
    const done = h('button', 's-mini', { type: 'button' }, msg('background.done'));
    const pick = h('div', 'fl-pick', { id: `flow-picker-${i}` }, [svHit, hueHit, h('div', 'fl-foot', null, [code, h('span', 's-inline', null, [back, done])])]);
    pick.hidden = true;
    // Сохраняем оттенок при выборе серого или чёрного.
    let hsv = [0, 0, 0];
    const put = () => { set(key, toHex(hsv2rgb(...hsv))); show(); };
    const show = () => {
      sv.style.setProperty('--hue', toHex(hsv2rgb(hsv[0], 1, 1)));
      svKnob.style.left = `${hsv[1] * 100}%`;
      svKnob.style.top = `${(1 - hsv[2]) * 100}%`;
      hueKnob.style.left = `${hsv[0] * 100}%`;
    };
    pickOnPress(svHit, sv, (x, y) => { hsv = [hsv[0], x, 1 - y]; put(); });
    pickOnPress(hueHit, hue, (x) => { hsv = [Math.min(x, 0.999), hsv[1], hsv[2]]; put(); });
    back.addEventListener('click', () => set(key, ''));
    const close = () => {
      pick.hidden = true;
      sw.classList.remove('is-open');
      sw.setAttribute('aria-expanded', 'false');
      openPick = null;
    };
    done.addEventListener('click', () => { close(); sw.focus({ preventScroll: true }); });
    sw.addEventListener('click', () => {
      if (!pick.hidden) { close(); return; }
      openPick?.();
      hsv = rgb2hsv(hex(background.flowColor(i)));
      show();
      pick.hidden = false;
      sw.classList.add('is-open');
      sw.setAttribute('aria-expanded', 'true');
      openPick = close;
      reveal(pick);
    });
    const paint = () => {
      const c = background.flowColor(i), own = !!settings[key];
      sw.style.background = c;
      sw.classList.toggle('is-own', own);
      code.textContent = own ? c.toUpperCase() : tr('background.fromPreset', { color: c.toUpperCase() });
      back.disabled = !own;
      if (!pick.hidden && toHex(hsv2rgb(...hsv)) !== c) hsv = rgb2hsv(hex(c));
      if (!pick.hidden) show();
    };
    syncers.push(paint);
    previewUpdates.push(() => { if (sw.offsetParent && !settings[key]) paint(); });
    return [r, pick];
  }

  function resetRow(label, keys) {
    const again = h('button', 's-mini', { type: 'button' }, msg('background.reset', () => ({ label: String(label) })));
    again.addEventListener('click', () => keys.forEach((k) => set(k, defaults[k])));
    syncers.push(() => { again.disabled = keys.every((k) => settings[k] === defaults[k]); });
    return row(msg('background.allSettings', () => ({ label: String(label) })), again);
  }

  function cantDraw(kind, name) {
    const off = h('p', 's-note', null, msg('background.unsupported', () => ({ name: String(name) })));
    syncers.push(() => { off.hidden = background.lookReady(kind); });
    return off;
  }

  // Обновляем видимые превью, пока цвета палитры плавно переходят между треками.
  function presets(kind, key) {
    const list = kind === 'iridescent' ? background.filmPresets : background.meshPresets;
    const box = h('div', 'fx-presets');
    const paints = Object.keys(list).map((id) => {
      const dot = h('span', 'fx-dot');
      const b = h('button', 'fx-preset', { type: 'button' }, [dot, h('span', null, null, msg('background.preset.' + id))]);
      b.addEventListener('click', () => set(key, id));
      box.append(b);
      return () => {
        const [bg, ...c] = background.presetColors(kind, id);
        dot.style.background = kind === 'iridescent'
          ? `radial-gradient(circle at 50% 50%, ${bg} 0 34%, transparent 36%), conic-gradient(from 200deg, ${c[0]}, ${c[1]}, ${c[2]}, ${c[0]})`
          : `radial-gradient(circle at 30% 30%, ${c[0]} 0, transparent 62%), radial-gradient(circle at 75% 70%, ${c[1]} 0, transparent 60%),
             radial-gradient(circle at 78% 22%, ${c[2]} 0, transparent 50%), ${bg}`;
        b.classList.toggle('is-on', settings[key] === id);
        b.setAttribute('aria-pressed', String(settings[key] === id));
      };
    });
    const paint = () => paints.forEach((f) => f());
    syncers.push(paint);
    previewUpdates.push(() => { if (box.offsetParent) paint(); });
    return h('div', 's-block', null, box);
  }

  function flowControls() {
    const FLOW_KEYS = ['flowPreset', 'flowStrength', 'flowSheen', 'flowWaves', 'flowSpeed', ...[0, 1, 2, 3, 4].flatMap((i) => [`flowW${i}`, `flowC${i}`])];
    return [
      cantDraw('flow', msg('background.flow')),
      presets('flow', 'flowPreset'),
      row(msg('background.intensity'), slider('flowStrength', 0, 1, pct)),
      row(msg('background.sheen'), slider('flowSheen', 0, 0.4, (v) => pct(v / 0.4))),
      row(msg('background.waves'), slider('flowWaves', 0, 0.5, (v) => pct(v / 0.5))),
      row(msg('background.speed'), slider('flowSpeed', 0, 3, (v) => `${(Math.round(v * 10) / 10).toFixed(1)}×`, 0.05)),
      h('p', 's-note', null, msg('background.flowControlsHint')),
      h('div', 's-section', null, msg('background.customColors')),
      ...[0, 1, 2, 3, 4].flatMap(flowColour),
      h('p', 's-note', null, msg('background.customColorsHint')),
      resetRow(msg('background.flow'), FLOW_KEYS),
    ];
  }

  function flutedControls() {
    const KEYS = ['flutedPreset', 'flutedRib', 'flutedBend', 'flutedShine', 'flutedSpeed'];
    const speed = (v) => `${(Math.round(v * 10) / 10).toFixed(1)}×`;
    return [
      cantDraw('fluted', msg('background.flutedGlass')),
      presets('fluted', 'flutedPreset'),
      row(msg('background.ribWidth'), slider('flutedRib', 0.02, 0.1, (v) => msg('background.pixels', { n: Math.round(v * 1080) }), 0.002)),
      row(msg('background.bend'), slider('flutedBend', 0, 1, pct)),
      row(msg('background.shine'), slider('flutedShine', 0, 1, pct)),
      row(msg('background.speed'), slider('flutedSpeed', 0, 3, speed, 0.05)),
      h('p', 's-note', null, msg('background.flutedControlsHint')),
      resetRow(msg('background.fluted'), KEYS),
    ];
  }

  function iridescentControls() {
    const KEYS = ['iriPreset', 'iriSize', 'iriFilm', 'iriGloss', 'iriSpeed'];
    const speed = (v) => `${(Math.round(v * 10) / 10).toFixed(1)}×`;
    return [
      cantDraw('iridescent', msg('background.iridescentGlass')),
      presets('iridescent', 'iriPreset'),
      row(msg('background.size'), slider('iriSize', 0.6, 1.4, pct)),
      row(msg('background.rainbow'), slider('iriFilm', 0, 1, pct)),
      row(msg('background.gloss'), slider('iriGloss', 0, 1.5, pct)),
      row(msg('background.speed'), slider('iriSpeed', 0, 3, speed, 0.05)),
      h('p', 's-note', null, msg('background.iridescentControlsHint')),
      resetRow(msg('background.iridescent'), KEYS),
    ];
  }

  function effectCards() {
    const LOOKS = [['glow', msg('background.glow')], ['flow', msg('background.flow')], ['fluted', msg('background.fluted')], ['iridescent', msg('background.iridescent')]];
    const grid = h('div', 'fx-grid');
    for (const [id, label] of LOOKS) {
      const b = h('button', 'fx-card', { type: 'button' }, [h('span', `fx-prev is-${id}`), h('span', 'fx-name', null, label)]);
      b.addEventListener('click', () => set('backdrop', id));
      grid.append(b);
      syncers.push(() => {
        b.classList.toggle('is-on', settings.backdrop === id);
        b.setAttribute('aria-pressed', String(settings.backdrop === id));
      });
    }
    return h('div', 's-block', null, grid);
  }

  return () => {
    const cards = effectCards();
    const content = [
      cards,
      effectGroup('glow', [
        h('p', 's-note', null, msg('background.glowHint')),
        row(msg('settings.backlightSpeed'), slider('motion', 0, 4, pct)),
        h('p', 's-note', null, msg('note.backlight')),
      ]),
      effectGroup('flow', [
        h('p', 's-note', null, msg('background.flowHint')),
        ...flowControls(),
      ]),
      effectGroup('fluted', [
        h('p', 's-note', null, msg('background.flutedHint')),
        ...flutedControls(),
      ]),
      effectGroup('iridescent', [
        h('p', 's-note', null, msg('background.iridescentHint')),
        ...iridescentControls(),
      ]),
    ];
    setInterval(() => {
      if (cards.closest('.settings.is-open') && cards.offsetParent) previewUpdates.forEach((update) => update());
    }, 500);
    return content;
  };
}
