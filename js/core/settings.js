import { validExtensions } from './extensions.js';
import { clamp } from './math.js';
import { THEMES } from '../appearance/palette.js';
import { FONTS } from '../appearance/typography.js';
import { METHODS } from '../services/praytimes.js';
import { FILM_PRESETS, MESH_PRESETS } from '../appearance/background.js';
const DEFAULTS = Object.freeze({
  theme: 'ink', followAlbum: true, tintStrength: 0.8, grain: 0.15, motion: 4, audioGlow: 0.75, parallax: false, quality: 'high',
  font: 'manrope', clockScale: 0.85, uiScale: 1, clockWeight: 'regular', clockBlend: 0.59, clockX: 0, clockY: -0.12,
  settingsCorner: 'top-right',
  showClock: true, clock24: false, seconds: 'off', showDate: true, showFocus: true, celebrate: true, taskSound: true,
  showPill: true, pillStyle: 'compact', pillPos: 'bottom', hoverExpand: true, announce: true, visualizer: true,
  showControls: true, lyrics: 'stage', lyricsSize: 0.74, lyricsWeight: 'light', lyricsBright: 0.56, lyricsTiming: 'hover',
  water: true, waterStrength: 0.5, waterSize: 0.5, waterDecay: 0.5, waterShine: 0.27, waterClick: true,
  hydrate: true, waterGoal: 2000, cupSize: 250, waterUnit: 'ml', waterRemind: true, remindEvery: 60,
  activeFrom: 8, activeTo: 22, waterChime: false,
  pomo: true, focusMin: 25, shortMin: 5, longMin: 15, longEvery: 4, autoBreaks: true, autoFocus: false,
  pomoGoal: 8, pomoChime: true, notes: true,
  prayer: false, prayerMethod: 'auto', prayerAsr: 'auto', prayerIsha: 'fajr', prayerStart: true, prayerBefore: 20,
  prayerSound: 'dewdrop', prayerAdjFajr: 0, prayerAdjDhuhr: 0, prayerAdjAsr: 0, prayerAdjMaghrib: 0, prayerAdjIsha: 0, hijriAdj: 0,
  weather: true, weatherPos: 'beside', weatherUnit: 'auto', weatherMood: true,
  clockTap: true, timerSound: 'bamboo', alarmSound: 'horizon', snoozeMin: 9, cardShadow: 0.8, cardColors: false,
  sounds: true, soundVol: 0.8, soundMatch: false, soundFocus: false, soundDuck: 'quiet', soundFx: true,
  fireIntensity: 0.4, fireCrackle: 0.3, rainIntensity: 0.48, rainMuffle: 5000, rainDynamic: true, rainGlass: true, glassAmount: 1.1, glassLook: 1.1,
  streamIntensity: 0.5, streamDistance: 6750, windIntensity: 0.5, wavesIntensity: 0.5, wavesDistance: 5000, brownSoft: 0.3,
  backdrop: 'glow', flowPreset: 'aurora', flowStrength: 0.85, flowSheen: 0.12, flowWaves: 0.26, flowSpeed: 0.5,
  flowW0: 3.4, flowW1: 3, flowW2: 2.4, flowW3: 2, flowW4: 1.4, flowC0: '', flowC1: '', flowC2: '', flowC3: '', flowC4: '',
  flutedPreset: 'sunset', flutedRib: 0.042, flutedBend: 0.6, flutedShine: 0.6, flutedSpeed: 0.6,
  iriPreset: 'prism', iriSize: 1, iriFilm: 0.85, iriGloss: 1, iriSpeed: 1, glassUi: 'auto',
});

// Только ключи, окончательно снятые с поддержки обоими каналами.
const retiredSettings = new Set();
const STORE_KEY = 'dod.settings.v2';
const backupKey = STORE_KEY + '.previous';
const originalKey = STORE_KEY + '.original';

export function storedSettings(raw, retired = retiredSettings) {
  const values = JSON.parse(raw ?? '{}');
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      (Object.hasOwn(values, 'extensions') && !validExtensions(values.extensions))) {
    throw Error('Invalid stored settings');
  }
  for (const key of retired) delete values[key];
  validateSettings(values);
  return values;
}

function validateSettings(values) {
  for (const [key, value] of Object.entries(values)) {
    if (Object.hasOwn(DEFAULTS, key) && (typeof value !== typeof DEFAULTS[key] ||
        (typeof value === 'number' && !Number.isFinite(value)))) throw Error('Invalid setting type');
  }
}

export function importSettings(raw, incoming) {
  validateSettings(incoming);
  const values = storedSettings(raw);
  for (const [key, value] of Object.entries(incoming)) {
    if (Object.hasOwn(DEFAULTS, key) && !retiredSettings.has(key)) values[key] = value;
  }
  return values;
}

// Основная запись имеет приоритет. После обрыва между записями догоняем её при запуске.
// Не смешиваем его с импортом оформления или данными редактора.
export function readSettings(storage) {
  try {
    const raw = storage.getItem(STORE_KEY);
    const previous = storage.getItem(backupKey);
    let values;
    try {
      if (raw !== null || previous === null) values = storedSettings(raw);
    } catch (_) { /* Предложим восстановление, не записывая значения по умолчанию. */ }
    if (values) {
      if (raw !== null && previous !== raw) {
        try { storage.setItem(backupKey, raw); }
        catch (_) { /* Исправные настройки доступны даже при нехватке места для копии. */ }
      }
      return { values, raw };
    }
    let available = false;
    try {
      if (previous !== null) {
        storedSettings(previous);
        available = true;
      }
    } catch (_) { /* Некорректный резерв нельзя применять. */ }
    const original = storage.getItem(originalKey);
    return {
      error: raw === null ? 'backup.settingsMissing' : 'backup.settingsUnreadable',
      available, replacing: original !== null,
      recover(usePrevious) {
        if ((usePrevious && !available) || storage.getItem(STORE_KEY) !== raw ||
            storage.getItem(backupKey) !== previous || storage.getItem(originalKey) !== original) throw Error('Settings changed');
        const applied = usePrevious ? previous : '{}';
        const copy = JSON.stringify({ raw, applied, previous });
        storage.setItem(originalKey, copy);
        if (storage.getItem(originalKey) !== copy || storage.getItem(STORE_KEY) !== raw) throw Error('Settings changed');
        storage.setItem(STORE_KEY, applied);
      },
    };
  } catch (_) {
    return { error: 'backup.settingsUnavailable' };
  }
}

// Отмена допустима, только пока пользователь не внёс новых изменений.
export function undoSettingsRecovery(storage) {
  const encoded = storage.getItem(originalKey);
  if (encoded === null) return null;
  const { raw, applied, previous } = JSON.parse(encoded);
  if ((raw !== null && typeof raw !== 'string') || typeof applied !== 'string' ||
      applied !== storage.getItem(STORE_KEY) || raw === applied) return null;
  return beforeWrite => {
    if (encoded !== storage.getItem(originalKey) || applied !== storage.getItem(STORE_KEY)) throw Error('Settings changed');
    beforeWrite?.();
    // После возврата к стандартным значениям резерв тоже стал пустым.
    // До отмены возвращаем копию, доступную на момент выбора.
    if (typeof previous === 'string') storage.setItem(backupKey, previous);
    else if (previous === null) storage.removeItem(backupKey);
    if (raw === null) storage.removeItem(STORE_KEY);
    else storage.setItem(STORE_KEY, raw);
  };
}

// Настройки сохраняют отличия от стандартных значений. Параметры URL при запуске не записываются.
  export function createSettings({ params, onChange, onReset, onFailure, onSaved, source = readSettings(localStorage) }) {

    // Настройки: значения по умолчанию, проверка и сохранение

    const CHOICES = {
      settingsCorner: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
      theme: Object.keys(THEMES), font: Object.keys(FONTS), quality: ['low', 'balanced', 'high'],
      seconds: ['off', 'small', 'full'], pillStyle: ['compact', 'expanded'], pillPos: ['bottom', 'top'],
      lyrics: ['stage', 'card', 'off'], waterUnit: ['ml', 'oz'], lyricsWeight: ['light', 'regular', 'medium', 'bold'],
      clockWeight: ['thin', 'light', 'regular', 'medium', 'bold'], lyricsTiming: ['hover', 'settings'],
      prayerMethod: ['auto', ...Object.keys(METHODS)],
      prayerAsr: ['auto', 'standard', 'hanafi'], prayerIsha: ['fajr', 'midnight'], prayerSound: ['glint', 'beacon', 'dewdrop', 'bamboo', 'off'],
      weatherUnit: ['auto', 'c', 'f'], weatherPos: ['beside', 'above'], timerSound: ['glint', 'beacon', 'dewdrop', 'bamboo', 'off'],
      alarmSound: ['horizon', 'silk', 'rise', 'harbor', 'off'],
      soundDuck: ['quiet', 'pause', 'keep'],
      backdrop: ['glow', 'flow', 'fluted', 'iridescent'], flowPreset: Object.keys(MESH_PRESETS),
      flutedPreset: Object.keys(MESH_PRESETS), iriPreset: Object.keys(FILM_PRESETS), glassUi: ['auto', 'on', 'off'],
    };
    const COLOR_KEYS = new Set(['flowC0', 'flowC1', 'flowC2', 'flowC3', 'flowC4']);
    const RANGES = {
      grain: [0, 1], motion: [0, 4], audioGlow: [0, 1], clockScale: [0.6, 1.4], uiScale: [0.7, 1.3],
      waterStrength: [0, 1], waterSize: [0, 1], waterDecay: [0, 1], waterShine: [0, 1],
      lyricsSize: [0.6, 1.6], lyricsBright: [0.3, 1], tintStrength: [0, 1], clockBlend: [0, 1], clockX: [-1, 1], clockY: [-1, 1],
      waterGoal: [1000, 5000], cupSize: [100, 1000], remindEvery: [15, 180], activeFrom: [0, 23], activeTo: [1, 24],
      focusMin: [5, 90], shortMin: [1, 30], longMin: [5, 60], longEvery: [2, 8], pomoGoal: [1, 16],
      prayerBefore: [0, 45], prayerAdjFajr: [-30, 30], prayerAdjDhuhr: [-30, 30], prayerAdjAsr: [-30, 30],
      prayerAdjMaghrib: [-30, 30], prayerAdjIsha: [-30, 30], hijriAdj: [-2, 2], snoozeMin: [1, 30], cardShadow: [0, 1.5],
      fireIntensity: [0, 1], fireCrackle: [0, 1], soundVol: [0, 1], rainIntensity: [0, 1], rainMuffle: [1200, 7000], glassAmount: [0.25, 2], glassLook: [0, 2],
      streamIntensity: [0, 1], streamDistance: [1200, 8000], windIntensity: [0, 1], wavesIntensity: [0, 1], wavesDistance: [1200, 8000], brownSoft: [0, 1],
      flowStrength: [0, 1], flowSheen: [0, 0.4], flowWaves: [0, 0.5], flowSpeed: [0, 3],
      flowW0: [0, 6], flowW1: [0, 6], flowW2: [0, 6], flowW3: [0, 6], flowW4: [0, 6],
      flutedRib: [0.02, 0.1], flutedBend: [0, 1], flutedShine: [0, 1], flutedSpeed: [0, 3],
      iriSize: [0.6, 1.4], iriFilm: [0, 1], iriGloss: [0, 1.5], iriSpeed: [0, 3],
    };
    // Сохраняет только отличия от значений по умолчанию. Нетронутые параметры получают новые defaults при обновлении.

    // Приводит значение к допустимому типу, диапазону или набору вариантов до применения и сохранения.
    function sanitize(key, v) {
      const d = DEFAULTS[key];
      if (COLOR_KEYS.has(key)) return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : d;
      if (typeof d === 'boolean') return typeof v === 'boolean' ? v : d;
      if (typeof d === 'number') {
        const n = Number(v);
        // Счётчики сессий дискретны: дробное сохранённое значение нарушает цикл перерывов.
        const value = key === 'longEvery' || key === 'pomoGoal' ? Math.round(n) : n;
        return Number.isFinite(value) ? clamp(value, RANGES[key][0], RANGES[key][1]) : d;
      }
      return CHOICES[key].includes(v) ? v : d;
    }

    const settings = { ...DEFAULTS };
    if (source.error) throw Error(source.error);
    const stored = source.values;
    for (const k of Object.keys(DEFAULTS)) if (Object.hasOwn(stored, k)) settings[k] = sanitize(k, stored[k]);

    // URL-параметры превью не записываются в постоянные настройки.
    const URL_KEYS = { theme: 'theme', font: 'font', seconds: 'seconds', pos: 'pillPos', style: 'pillStyle', lyrics: 'lyrics' };
    for (const [p, k] of Object.entries(URL_KEYS)) if (params.has(p)) settings[k] = sanitize(k, params.get(p));
    if (params.get('clock') === '12') settings.clock24 = false;
    if (params.get('album') === '0') settings.followAlbum = false;
    if (params.has('city')) settings.prayer = true;

    let saveTimer = 0;
    function flush() {
      if (!saveTimer) return;
      clearTimeout(saveTimer);
      // Читаем перед записью, иначе отложенное сохранение вернёт уже удалённое поле.
      const raw = localStorage.getItem(STORE_KEY);
      if (raw === null && (source.raw !== null || localStorage.getItem(backupKey) !== null)) throw Error('Missing settings');
      const changed = storedSettings(raw);
      for (const k of Object.keys(DEFAULTS)) delete changed[k];
      for (const k of Object.keys(DEFAULTS)) if (settings[k] !== DEFAULTS[k]) changed[k] = settings[k];
      const next = JSON.stringify(changed);
      localStorage.setItem(STORE_KEY, next);
      source.raw = next;
      if (raw !== next && localStorage.getItem(originalKey) !== null) localStorage.removeItem(originalKey);
      if (localStorage.getItem(backupKey) !== next) localStorage.setItem(backupKey, next);
      saveTimer = 0;
      onSaved?.();
    }

    function save() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        try { flush(); } catch (err) { onFailure?.(); }
      }, 250);
    }

    const listeners = new Set();
    const emit = (key) => listeners.forEach((fn) => fn(key));

    function set(key, value) {
      if (!Object.hasOwn(DEFAULTS, key)) return;
      const v = sanitize(key, value);
      if (settings[key] === v) return;
      settings[key] = v;
      save();
      onChange(key);
      emit(key);
    }

    function reset() {
      const fontChanged = settings.font !== DEFAULTS.font;
      Object.assign(settings, DEFAULTS);
      save();
      onReset(fontChanged);
      emit(null);
    }

    return { settings, defaults: DEFAULTS, choices: CHOICES, set, reset, emit, flush, subscribe: (fn) => listeners.add(fn) };
  }
