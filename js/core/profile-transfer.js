import { importSettings, undoSettingsRecovery } from './settings.js';
import { createProfileStorage } from './profile-storage.js';
import { layoutKey, validLayoutRows } from '../ui/layout.js';

const format = 'day-on-display-profile';
const pendingKey = 'dod.profile-import.v1';
const journalKey = 'profile-import';
const storageTimeout = 5000;
export const maxProfileLength = 2 * 1024 * 1024;
const locale = 'dod.locale.v1';
const keys = [
  'dod.settings.v2', locale, layoutKey, 'dod.tasks.v1', 'dod.water.v1',
  'dod.timer.v1', 'dod.countdown.v1', 'dod.alarms.v1', 'dod.prayer.v1',
  'dod.sounds.v1', 'dod.lyrics.shift.v1',
];
const settingModes = ['auto', 'always', 'hidden'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function safeValue(value, depth = 0) {
  if (typeof value === 'number') return Number.isFinite(value);
  return depth <= 24 && (!value || typeof value !== 'object' ||
    Object.entries(value).every(([key, item]) =>
      !['__proto__', 'prototype', 'constructor'].includes(key) && safeValue(item, depth + 1)));
}

function validValue(key, value) {
  if (key === locale) return ['en', 'ru', 'es'].includes(value);
  if (!record(value) || !safeValue(value)) return false;
  if (key === 'dod.settings.v2') importSettings(null, value);
  if (key === layoutKey) {
    return (value.rows == null || validLayoutRows(value.rows)) && (value.spots == null || record(value.spots));
  }
  return true;
}

export function parseProfile(text) {
  if (typeof text !== 'string' || text.length > maxProfileLength || new TextEncoder().encode(text).length > maxProfileLength) {
    throw Error('Invalid profile size');
  }
  const backup = JSON.parse(text);
  if (backup?.format !== format || backup.version !== 1 || !record(backup.values) ||
      Object.entries(backup.values).some(([key, value]) => !keys.includes(key) || !validValue(key, value))) {
    throw Error('Invalid profile data');
  }
  const { host } = backup;
  if (!record(host) || typeof host.focus !== 'string' || !settingModes.includes(host.settingsButton) ||
      typeof host.prayerPlace !== 'string' || !(Number.isFinite(host.fps) && host.fps > 0)) {
    throw Error('Invalid host settings');
  }
  return backup;
}

const decode = (key, raw) => raw == null ? undefined : key === locale ? raw : JSON.parse(raw);
const encode = (key, value) => key === locale ? value : JSON.stringify(value);

function withImportLock(root, operation, mark) {
  const locks = root.navigator?.locks;
  if (!locks || root.location.protocol === 'file:') return operation();
  mark?.('Ожидание блокировки профиля');
  return locks.request(pendingKey, () => {
    mark?.('Блокировка профиля получена');
    return operation();
  });
}

function importStorage(root, measure) {
  return createProfileStorage(root.indexedDB, storageTimeout, measure);
}

// Пока журнал не прочитан или началась новая запись, смена версии запрещена.
let readableJournal = false;
export function profileSettled() { return readableJournal; }

async function stageImport(root, storage, durable, text) {
  readableJournal = false;
  root.dispatchEvent?.(new Event('dod-profile-writing'));
  const marker = storage.getItem(pendingKey);
  if (marker?.startsWith('pending:')) throw Error('Another profile import is pending');
  const journal = { id: root.crypto.randomUUID(), phase: 'staged', text };
  storage.setItem(pendingKey, `pending:${journal.id}`);
  try { await durable.put({ [journalKey]: journal }); }
  catch (error) {
    if (marker === null) storage.removeItem(pendingKey);
    else storage.setItem(pendingKey, marker);
    throw error;
  }
  return journal;
}

export function createProfileTransfer(root, runtime, flushSettings, defaults) {
  return {
    settingsUndo() {
      const undo = undoSettingsRecovery(root.localStorage);
      return undo && (() => {
        flushSettings();
        undo(() => root.dispatchEvent?.(new Event('dod-profile-writing')));
        root.location.reload();
      });
    },
    async export() {
      flushSettings();
      const values = {};
      for (const key of keys) {
        const value = decode(key, root.localStorage.getItem(key));
        if (key === 'dod.settings.v2' && defaults && record(value)) {
          for (const name of Object.keys(value)) if (!Object.hasOwn(defaults, name)) delete value[name];
        }
        if (value !== undefined) values[key] = value;
      }
      const host = { focus: runtime.focus, settingsButton: runtime.settingsButton, prayerPlace: runtime.place, fps: runtime.fps };
      const text = JSON.stringify({ format, version: 1, host, values });
      parseProfile(text);
      return text;
    },
    async stage(text) {
      const compact = JSON.stringify(parseProfile(text));
      await withImportLock(root, async () => {
        flushSettings();
        const storage = root.localStorage;
        const durable = importStorage(root);
        try { await stageImport(root, storage, durable, compact); }
        finally { durable.close(); }
        root.location.reload();
      });
    },
  };
}

function oldIntent(root) {
  try { return root.sessionStorage.getItem(pendingKey); } catch (_) { return null; }
}

function writeLocal(storage, entries) {
  // Освобождаем место до замены: один ключ может вырасти за счёт другого.
  const changes = entries.filter(([key, value]) => storage.getItem(key) !== value);
  for (const [key] of changes) storage.removeItem(key);
  for (const [key, value] of changes) if (value !== null) storage.setItem(key, value);
}

async function recoverImport(root, storage, mark, measure) {
  const durable = importStorage(root, measure);
  try {
    const marker = storage.getItem(pendingKey);
    const legacy = oldIntent(root);
    let journal;
    try {
      mark?.('Открываю IndexedDB и читаю журнал профиля');
      journal = (await durable.get([journalKey]))[journalKey];
      mark?.('Журнал профиля прочитан из IndexedDB');
    }
    catch (error) {
      mark?.('Ошибка чтения журнала IndexedDB', error?.message ?? error);
      if (marker?.startsWith('pending:')) throw error;
      return legacy === null ? '' : 'backup.failed';
    }
    if (journal && (typeof journal.id !== 'string' || !journal.id ||
      !['prepared', 'staged', 'committed'].includes(journal.phase))) throw Error('Invalid profile import journal');
    const finish = (status, settled = true) => {
      // IndexedDB может пережить выключение раньше, чем местное зеркало.
      // Журнал остаётся до следующего импорта. Маркер виден только после согласования.
      const done = journal ? `done:${journal.id}` : null;
      if (done === null) storage.removeItem(pendingKey);
      else storage.setItem(pendingKey, done);
      if (storage.getItem(pendingKey) !== done) throw Error('Profile marker not saved');
      readableJournal = settled;
      return status;
    };
    if (marker?.startsWith('pending:') && (!journal || marker !== `pending:${journal.id}`)) {
      // Новый журнал не записан. Подтверждаем прежний маркер, не повторяя старый импорт.
      return finish('backup.failed', legacy === null);
    }
    if (!journal || marker === `done:${journal.id}`) {
      if (legacy === null) {
        readableJournal = !!journal || marker === null;
        return '';
      }
      root.sessionStorage.removeItem(pendingKey);
      try { journal = await stageImport(root, storage, durable, JSON.stringify(parseProfile(legacy))); }
      catch (_) {
        return 'backup.failed';
      }
    } else if (legacy !== null) root.sessionStorage.removeItem(pendingKey);
    const profile = parseProfile(journal.text);
    const { values } = profile;
    // В журнал попадает итог с местными параметрами. При повторе после сбоя
    // нельзя собирать его заново из уже частично заменённого localStorage.
    const key = 'dod.settings.v2';
    if (journal.phase === 'staged' && Object.hasOwn(values, key)) {
      try {
        values[key] = importSettings(storage.getItem(key), values[key]);
        journal.text = JSON.stringify(profile);
        parseProfile(journal.text);
      } catch (_) { return finish('backup.failed'); }
    }
    const next = Object.entries(values).map(([key, value]) => [key, encode(key, value)]);
    storage.setItem(pendingKey, `pending:${journal.id}`);
    if (journal.phase === 'committed') {
      writeLocal(storage, next);
      return finish('backup.restored');
    }
    if (journal.phase === 'prepared') {
      const previous = journal.previous;
      if (!Array.isArray(previous) || previous.length !== next.length || !previous.every(entry => Array.isArray(entry) &&
        entry.length === 2 && Object.hasOwn(values, entry[0]) && (entry[1] === null || typeof entry[1] === 'string')) ||
        new Set(previous.map(([key]) => key)).size !== next.length) {
        throw Error('Invalid profile import journal');
      }
      writeLocal(storage, previous);
      return finish('backup.failed');
    }
    const previous = next.map(([key]) => [key, storage.getItem(key)]);
    try { await durable.put({ [journalKey]: { ...journal, phase: 'prepared', previous } }); }
    catch (_) { return finish('backup.failed'); }
    try {
      writeLocal(storage, next);
      await durable.put({ [journalKey]: { ...journal, phase: 'committed' } });
    } catch (_) {
      writeLocal(storage, previous);
      return finish('backup.failed');
    }
    return finish('backup.restored');
  } finally {
    durable.close();
  }
}

// Восстановление заканчивается до запуска виджетов, которые пишут в профиль.
export function applyPendingProfile(root, mark, measure) {
  readableJournal = false;
  let storage;
  try {
    mark?.('Проверка localStorage профиля');
    storage = root.localStorage;
    storage.getItem(pendingKey);
    measure?.('localStorage.read');
  } catch (error) {
    mark?.('Ошибка чтения localStorage', error?.message ?? error);
    return null;
  }
  return Promise.resolve().then(() => withImportLock(root, () => recoverImport(root, storage, mark, measure), mark))
    .catch(error => {
      readableJournal = false;
      mark?.('Восстановление профиля остановлено', error?.message ?? error);
      return 'backup.recoveryBlocked';
    });
}
