import { clamp } from '../core/math.js';
import { hex, rgb2hsl, hsl2rgb, toHex } from './colors.js';

// Палитра владеет анализом обложки, плавными цветами и погодными поправками; состояние плеера читает через callbacks.
  export const THEMES = {
    ink:      { label: 'Ink',      light: false, base: '#07080d', c0: '#30358a', c1: '#1b5f6e', c2: '#5b2c70', c3: '#141a35', accent: '#a9b4ff' },
    dusk:     { label: 'Dusk',     light: false, base: '#0b070e', c0: '#86385a', c1: '#3b2c80', c2: '#a8603a', c3: '#22142c', accent: '#ffb3c7' },
    moss:     { label: 'Moss',     light: false, base: '#050907', c0: '#1e5b49', c1: '#4f6e2a', c2: '#1a4260', c3: '#0f1f19', accent: '#a6e8c8' },
    ember:    { label: 'Ember',    light: false, base: '#0a0605', c0: '#8f3c1f', c1: '#6e2436', c2: '#a7782b', c3: '#22110b', accent: '#ffc49a' },
    graphite: { label: 'Graphite', light: false, base: '#070708', c0: '#3c3d44', c1: '#2a2e35', c2: '#48444f', c3: '#151517', accent: '#e6e7ee' },
    paper:    { label: 'Paper',    light: true,  base: '#ebe8e1', c0: '#c3cff3', c1: '#f3d1c1', c2: '#cde6da', c3: '#efe7f6', accent: '#4a55c8' },
  };
  const PAL_KEYS = ['base', 'c0', 'c1', 'c2', 'c3', 'accent'];

  export function createPalette({ settings, shot, emit, wantVisible, getCover }) {

    const root = document.documentElement;

    const isLight = () => !!THEMES[settings.theme].light;

    function themePalette() {
      const t = THEMES[settings.theme];
      const o = {};
      PAL_KEYS.forEach((k) => { o[k] = hex(t[k]); });
      return o;
    }

    // Выбирает три различимых оттенка обложки, усиливая вес насыщенных пикселей относительно серых областей.
    function extractColors(img) {
      const N = 48;
      const c = document.createElement('canvas');
      c.width = c.height = N;
      const x = c.getContext('2d', { willReadFrequently: true });
      let data;
      try {
        x.drawImage(img, 0, 0, N, N);
        data = x.getImageData(0, 0, N, N).data;
      } catch (err) {
        return null;
      }
      const BINS = 18;
      const bins = Array.from({ length: BINS }, (_, i) => ({ i, w: 0, r: 0, g: 0, b: 0 }));
      let total = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        if (chroma < 0.06) continue;
        const [h, , l] = rgb2hsl(r, g, b);
        const w = chroma * chroma * (l > 0.1 && l < 0.92 ? 1 : 0.2);
        const bin = bins[Math.floor(h * BINS) % BINS];
        bin.w += w; bin.r += r * w; bin.g += g * w; bin.b += b * w;
        total += w;
      }
      if (total < N * N * 0.004) return null;

      const ranked = bins.filter((b) => b.w > 0).sort((a, b) => b.w - a.w);
      const picked = [];
      for (const b of ranked) {
        if (b.w < ranked[0].w * 0.06) break;
        const near = picked.some((p) => { const d = Math.abs(p.i - b.i); return Math.min(d, BINS - d) < 2; });
        if (!near) picked.push(b);
        if (picked.length === 3) break;
      }
      const cols = picked.map((b) => [b.r / b.w, b.g / b.w, b.b / b.w]);
      while (cols.length < 3) {
        const [h, s, l] = rgb2hsl(...cols[0]);
        cols.push(hsl2rgb(h + (cols.length === 1 ? 0.07 : -0.08), s, l));
      }
      return cols;
    }

    // Ограничивает яркость оттенков обложки с учётом воспринимаемой светимости: зелёный и жёлтый при одинаковом HSL выглядят ярче синего. Для светлой темы используются более мягкие тона.
    function capLuma(c, maxY) {
      const y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      return y > maxY ? c.map((v) => v * (maxY / y)) : c;
    }

    function harmonize(cols, light) {
      const [[h0, s0], [h1, s1], [h2, s2]] = cols.map((c) => rgb2hsl(...c));
      if (!light) {
        return {
          base:   hsl2rgb(h0, clamp(s0 * 0.6, 0.18, 0.42), 0.05),
          c3:     hsl2rgb(h0, clamp(s0 * 0.7, 0.2, 0.5), 0.13),
          c2:     capLuma(hsl2rgb(h2, clamp(s2, 0.32, 0.7), 0.31), 0.29),
          c1:     capLuma(hsl2rgb(h1, clamp(s1, 0.36, 0.74), 0.37), 0.33),
          c0:     capLuma(hsl2rgb(h0, clamp(s0, 0.4, 0.8), 0.44), 0.4),
          accent: hsl2rgb(h0, clamp(s0, 0.45, 0.85), 0.76),
        };
      }
      return {
        base:   hsl2rgb(h0, clamp(s0 * 0.3, 0.08, 0.2), 0.925),
        c3:     hsl2rgb(h0, clamp(s0 * 0.4, 0.12, 0.3), 0.90),
        c2:     hsl2rgb(h2, clamp(s2 * 0.7, 0.25, 0.55), 0.85),
        c1:     hsl2rgb(h1, clamp(s1 * 0.7, 0.25, 0.55), 0.83),
        c0:     hsl2rgb(h0, clamp(s0 * 0.75, 0.3, 0.6), 0.80),
        accent: hsl2rgb(h0, clamp(s0, 0.4, 0.75), 0.42),
      };
    }

    // Плавное изменение палитры

    let albumColors = null;
    let coverPending = false;
    let coverPalette = null;
    let tintStatus = 'off';
    let palTarget = themePalette();
    const palCur = JSON.parse(JSON.stringify(palTarget));
    let lightTarget = isLight() ? 1 : 0;
    let lightCur = lightTarget;
    let accentStr = '';

    function coverStatus() {
      if (!settings.followAlbum) return 'off';
      if (!settings.showPill) return 'cardOff';
      if (!wantVisible()) return 'idle';
      if (!getCover()) return 'nocover';
      if (coverPending) return 'loading';
      return coverPalette ? 'active' : 'mono';
    }

    // Сила оттенка смешивает исходную палитру и цвета обложки в диапазоне 0–1.
    function rebuildTarget() {
      const theme = themePalette();
      coverPalette = albumColors && harmonize(albumColors, isLight());
      tintStatus = coverStatus();
      if (tintStatus === 'active') {
        const a = settings.tintStrength;
        palTarget = {};
        for (const k of PAL_KEYS) palTarget[k] = theme[k].map((v, i) => v + (coverPalette[k][i] - v) * a);
      } else {
        palTarget = theme;
      }
      lightTarget = isLight() ? 1 : 0;
    }

    function stepPalette(dt) {
      const a = shot ? 1 : 1 - Math.exp(-dt / 1.4);
      for (const k of PAL_KEYS) {
        for (let i = 0; i < 3; i++) palCur[k][i] += (palTarget[k][i] - palCur[k][i]) * a;
      }
      lightCur += (lightTarget - lightCur) * a;
      const s = palCur.accent.map((v) => Math.round(v * 255)).join(' ');
      if (s !== accentStr) {
        root.style.setProperty('--accent', s);
        accentStr = s;
      }
      stepMood(dt);
    }

    // Применяет погодные поправки температуры, насыщенности, яркости и скорости поверх выбранной палитры. Переход сглаживается, а светлая тема получает более слабое затемнение.
    const NEUTRAL = { warm: 0, sat: 1, light: 1, speed: 1 };
    const mood = { ...NEUTRAL };
    let moodGoal = { ...NEUTRAL };
    const fieldPal = JSON.parse(JSON.stringify(palCur));
    const setMood = (m) => { moodGoal = m ? { ...NEUTRAL, ...m } : { ...NEUTRAL }; };

    function shade(c, out = [0, 0, 0]) {
      const lum = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
      const light = isLight() ? 1 - (1 - mood.light) * 0.3 : mood.light;
      for (let i = 0; i < 3; i++) out[i] = lum + (c[i] - lum) * mood.sat;
      out[0] *= 1 + 0.12 * mood.warm;
      out[2] *= 1 - 0.12 * mood.warm;
      for (let i = 0; i < 3; i++) out[i] = clamp(out[i] * light, 0, 1);
      return out;
    }

    function stepMood(dt) {
      const a = shot ? 1 : 1 - Math.exp(-dt / 25);
      for (const k of Object.keys(NEUTRAL)) mood[k] += (moodGoal[k] - mood[k]) * a;
      for (const k of PAL_KEYS) {
        const c = palCur[k], out = fieldPal[k];
        if (k === 'accent') {
          out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
          continue;
        }
        shade(c, out);
      }
    }

    let extractToken = 0;
    // Анализ обложки асинхронный: версия запроса не позволяет позднему изображению вернуть цвета уже сменившегося трека.
    function updateAlbumColors(src) {
      const token = ++extractToken;
      const update = (cols, pending = false) => {
        albumColors = cols;
        coverPending = pending;
        rebuildTarget();
        emit('tint');
      };
      update(null, !!src);
      if (!src) return;
      const img = new Image();
      img.onload = () => { if (token === extractToken) update(extractColors(img)); };
      img.onerror = () => { if (token === extractToken) update(null); };
      img.src = src;
    }

    const toHexPalette = (pal) => Object.fromEntries(PAL_KEYS.map((k) => [k, toHex(pal[k])]));

    // Миниатюра читает ту же цель, к которой плавно движется фон.
    function tintInfo() {
      return {
        status: tintStatus,
        cover: coverPalette && toHexPalette(coverPalette),
        target: toHexPalette(palTarget),
      };
    }

    return { isLight, rebuildTarget, step: stepPalette, tint: tintInfo, updateAlbumColors, setMood, shade, get light() { return lightCur; }, field: fieldPal, mood };
  }
