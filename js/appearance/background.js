import { clamp } from '../core/math.js';
import { hex, hsl2rgb, rgb2hsl, toHex } from './colors.js';

// У каждого фона свои пресеты. «Палитра» берёт цвета темы, включая оттенок обложки.
export const MESH_PRESETS = {
  palette: {},
  aurora:  { base: '#060a1c', cols: ['#1b84b8', '#5d3fd6', '#14a084', '#26379e', '#a55ae6'] },
  sunset:  { base: '#12070f', cols: ['#e8573a', '#b22d6e', '#f2a03c', '#55267e', '#ffc58f'] },
  lagoon:  { base: '#03121a', cols: ['#0a93b5', '#1c58b8', '#17b08b', '#0b3a62', '#7fd8f0'] },
  candy:   { base: '#10091f', cols: ['#e8508f', '#6e50ea', '#f08a50', '#3aaee6', '#ffb0dc'] },
  citrus:  { base: '#0b0b05', cols: ['#d69a00', '#ef5f25', '#6fae35', '#24603f', '#ffe07a'] },
};
// Цвет центра, цвет краёв и три оттенка переливчатой плёнки.
export const FILM_PRESETS = {
  palette: {},
  prism:   { bg: ['#111118', '#020203'], film: ['#ff4fd8', '#3de8ff', '#ffe45c'] },
  opal:    { bg: ['#1b1d24', '#0a0b0e'], film: ['#ffc2ea', '#b8f0ff', '#fff0b8'] },
  aurora:  { bg: ['#0c1532', '#03060f'], film: ['#5cf2c8', '#7a6bff', '#4fc3ff'] },
  gold:    { bg: ['#15110a', '#050403'], film: ['#ffc94d', '#ff6f91', '#5ce1e6'] },
};

const FLOW_PTS = [[0.7, 0.56, 0.3], [0.3, 0.78, 0.27], [0.92, 0.18, 0.22], [0.5, 0.4, 0.22], [0.99, 0.72, 0.2]];
const FLOW_W = [3.4, 3, 2.4, 2, 1.4];
const FLOW_PAL = ['c0', 'c2', 'c1', 'c3', 'accent'];
const LOOK_SPEED = { flow: 'flowSpeed', fluted: 'flutedSpeed', iridescent: 'iriSpeed' };

export function createBackground({ settings, palette, runtime, shot, fieldTime, Field, root, body }) {
  let lookTime = fieldTime * 0.5;

  // Светлая тема переводит цвета пресетов в пастельные тона.
  const lightMesh = (c) => { const [hh, ss, ll] = rgb2hsl(...c); return hsl2rgb(hh, ss * 0.7, 0.76 + ll * 0.12); };
  const lightBg = (c, l) => { const [hh, ss] = rgb2hsl(...c); return hsl2rgb(hh, Math.min(ss, 0.18), l); };
  // Усиливает тёмные цвета палитры для крупного градиента.
  const liftMesh = (c) => { const [hh, ss, ll] = rgb2hsl(...c); return hsl2rgb(hh, Math.min(0.85, ss * 1.25), clamp(ll * 1.15 + 0.06, ll, 0.62)); };

  function meshColor(presetKey, i, own) {
    if (own) return hex(own);
    if (presetKey === 'palette') {
      const k = FLOW_PAL[i], c = palette.field[k];
      const m = k === 'accent' ? c.map((v, j) => v + (palette.field.base[j] - v) * 0.5) : c;
      return palette.isLight() ? [...m] : liftMesh(m);
    }
    const c = hex(MESH_PRESETS[presetKey].cols[i]);
    return palette.shade(palette.isLight() ? lightMesh(c) : c);
  }
  function meshBase(presetKey) {
    if (presetKey === 'palette') return [...palette.field.base];
    const c = hex(MESH_PRESETS[presetKey].base);
    return palette.shade(palette.isLight() ? lightBg(c, 0.93) : c);
  }
  // Цвет точки для плашки в настройках, включая ручной выбор.
  const flowColor = (i) => toHex(meshColor(settings.flowPreset, i, settings[`flowC${i}`]));
  // Цвета миниатюры пресета.
  function presetColors(kind, key) {
    if (kind === 'iridescent') {
      const f = FILM_PRESETS[key];
      if (!f.film) return [toHex(palette.field.base), ...[palette.field.accent, liftMesh(palette.field.c0), liftMesh(palette.field.c2)].map(toHex)];
      return [palette.isLight() ? toHex(lightBg(hex(f.bg[0]), 0.94)) : f.bg[0], ...f.film];
    }
    return [toHex(meshBase(key)), ...FLOW_PTS.map((_, i) => toHex(meshColor(key, i, '')))];
  }

  function lookGoal(kind) {
    if (kind === 'iridescent') {
      const f = FILM_PRESETS[settings.iriPreset];
      if (!f.film) {
        const b = palette.field.base;
        return { bg: [b.map((v) => Math.min(1, v * 1.6 + 0.02)), b.map((v) => v * 0.5)], film: [[...palette.field.accent], liftMesh(palette.field.c0), liftMesh(palette.field.c2)] };
      }
      const bg = palette.isLight() ? [lightBg(hex(f.bg[0]), 0.95), lightBg(hex(f.bg[1]), 0.86)] : f.bg.map(hex);
      return { bg: bg.map((c) => palette.shade(c)), film: f.film.map(hex) };
    }
    const key = kind === 'flow' ? settings.flowPreset : settings.flutedPreset;
    return {
      base: meshBase(key),
      cols: FLOW_PTS.map((_, i) => meshColor(key, i, kind === 'flow' ? settings[`flowC${i}`] : '')),
    };
  }
  // Цвет кромки карточек может следовать за обложкой. Проверяем раз в полсекунды и записываем только изменения.
  let iriUiCols = '', iriUiAt = 0;
  function syncIriUi(dt) {
    if (dt != null && (iriUiAt += dt) < 0.5) return;
    iriUiAt = 0;
    const film = lookGoal('iridescent').film.map((c) => c.map((v) => Math.round(clamp(v, 0, 1) * 255)).join(' '));
    const key = film.join(',');
    if (key === iriUiCols) return;
    iriUiCols = key;
    film.forEach((c, i) => root.style.setProperty(`--iri-${i}`, c));
  }
  // Цвета плавно приближаются к целевым значениям. Массивы RGB обновляются на месте.
  let lookCur = null, lookKind = '';
  function ease(cur, goal, a) {
    if (typeof cur[0] === 'number') { for (let j = 0; j < 3; j++) cur[j] += (goal[j] - cur[j]) * a; return; }
    for (let i = 0; i < cur.length; i++) ease(cur[i], goal[i], a);
  }
  function stepLook(dt) {
    const kind = settings.backdrop;
    if (!LOOK_SPEED[kind]) { lookCur = null; lookKind = ''; return; }
    lookTime += dt * settings[LOOK_SPEED[kind]] * palette.mood.speed * (runtime.editing ? 0.3 : 1);
    const goal = lookGoal(kind);
    if (!lookCur || lookKind !== kind) { lookCur = goal; lookKind = kind; return; }
    const a = shot ? 1 : 1 - Math.exp(-dt / 0.15);
    for (const k of Object.keys(goal)) ease(lookCur[k], goal[k], a);
  }
  function renderState() {
    const kind = settings.backdrop;
    if (!LOOK_SPEED[kind]) return null;
    if (!lookCur || lookKind !== kind) stepLook(0);
    const c = lookCur;
    if (kind === 'flow') {
      return { kind, time: lookTime, warp: settings.flowWaves, strength: settings.flowStrength, sheen: settings.flowSheen, seed: 1.7,
        base: c.base, cols: c.cols, pts: FLOW_PTS.map((q, i) => [q[0], q[1], q[2], settings[`flowW${i}`]]) };
    }
    if (kind === 'fluted') {
      // Чёткие границы цветовых пятен показывают преломление в рёбрах стекла.
      return { kind, time: lookTime, warp: 0.16, strength: 1, sheen: 0.03, seed: 4.2, hard: 1.8, base: c.base, cols: c.cols,
        pts: FLOW_PTS.map((q, i) => [q[0], q[1], q[2] * 1.25, FLOW_W[i]]),
        rib: settings.flutedRib, bend: settings.flutedBend, shine: settings.flutedShine };
    }
    return { kind, time: lookTime, bg: c.bg, film: c.film, size: settings.iriSize, filmStr: settings.iriFilm, gloss: settings.iriGloss };
  }

  function apply() {
    body.classList.toggle('iri-ui', settings.glassUi === 'on' || (settings.glassUi === 'auto' && settings.backdrop === 'iridescent'));
    if (body.classList.contains('iri-ui')) syncIriUi();
    Field.setQuality(settings.quality, settings.backdrop === 'fluted' || settings.backdrop === 'iridescent');
  }

  function step(dt) {
    stepLook(dt);
    if (body.classList.contains('iri-ui')) syncIriUi(dt);
  }

  return {
    apply, step, renderState,
    flowColor, presetColors,
    lookReady: (kind) => kind === 'glow' || Field.lookReady(kind),
    meshPresets: MESH_PRESETS, filmPresets: FILM_PRESETS,
  };
}
