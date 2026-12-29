import { cefCandidate } from '../core/build-target.js';
import { createTasksHTTP } from './http.js';

export const maxNotes = 499;
export const storedNotesLimit = 500;

// Старый полный список можно править и сокращать, но не пополнять.
export function fitsNoteLimit(notes, stored) {
  if (notes.length <= maxNotes) return true;
  if (notes.length > storedNotesLimit || notes.length !== stored.length) return false;
  const ids = new Set(stored.map(note => note.id));
  return notes.every(note => ids.delete(note.id));
}

// Карточка и настройки показывают один и тот же результат последнего обращения к хранилищу.
export function taskStatusKey({ available, state }, armed = false) {
  if (available === false) return cefCandidate ? 'unavailable' : 'fileHint';
  if (state.status === 'offline' || state.status === 'error') return state.hasSnapshot ? 'stale' : 'unavailable';
  if (state.writeError) return 'status.error';
  if (state.editorError === 'editor_pending') return 'editorPending';
  if (state.editorError) return cefCandidate || state.editorError === 'editor_unavailable' ? 'editorNativeError' : 'editorLaunchError';
  return armed ? 'confirmHint' : 'status.' + state.status;
}

// Общий клиент задач хранит последнюю подтверждённую версию. Черновики принадлежат редактору.
export function createTasksClient({ getLanguage, host, transport, location = host.location, fetch: fetchRequest = (...args) => host.fetch(...args) }) {
  const listeners = new Set();
  const state = { status: 'loading', document: { version: 1, revision: 0, notes: [] }, hasSnapshot: false, error: '', editorError: '', writeError: '' };
  let refreshing = null, writing = false;
  let watching = false, changed = false;
  const backend = transport || (!cefCandidate && location.protocol === 'http:' && location.hostname === '127.0.0.1'
    ? createTasksHTTP(fetchRequest) : null);
  const available = Boolean(backend);
  const emit = () => { for (const fn of listeners) fn(state); };
  function readChanges() {
    if (!watching || !changed || refreshing || writing) return;
    changed = false;
    refresh();
  }
  // Объединяет одновременные опросы и не вмешивается в запись. Документ заменяется только успешным ответом; при ошибке последнее содержимое остаётся доступным. Обещание очищается после уведомления подписчиков.
  function refresh() {
    if (refreshing) return refreshing;
    if (writing) return Promise.resolve();
    if (!available) { state.status = 'offline'; state.error = 'http_required'; emit(); return; }
    refreshing = (async () => { try {
      state.document = await backend.read();
      state.hasSnapshot = true;
      state.status = 'ready'; state.error = '';
    } catch (error) {
      if (error.status === 403) backend.resetSession?.();
      state.status = error.message === 'tasks_starting' ? 'loading' : error.status ? 'error' : 'offline'; state.error = error.message;
    } finally { emit(); }
    })().finally(() => { refreshing = null; readChanges(); });
    return refreshing;
  }
  // Сериализует записи и отправляет исходную expectedRevision для защиты от потерянного обновления. После ожидания опроса повторно проверяет writing, иначе два сохранения могли бы одновременно захватить запись.
  async function save(notes, expectedRevision = state.document.revision) {
    if (writing || !available) throw new Error('busy');
    // Уведомление во время чтения может запустить следующее чтение до продолжения save.
    while (refreshing) await refreshing;
    if (writing) throw new Error('busy');
    if (expectedRevision === state.document.revision && !fitsNoteLimit(notes, state.document.notes)) {
      throw Object.assign(new Error('invalid_document'), { status: 400 });
    }
    writing = true; state.status = 'saving'; state.writeError = ''; emit();
    try {
      const document = { version: 1, revision: expectedRevision, notes };
      state.document = await backend.save(document);
      state.hasSnapshot = true;
      state.status = 'ready'; state.error = ''; emit(); return state.document;
    } catch (error) {
      if (error.status === 403) backend.resetSession?.();
      state.status = error.status === 409 ? 'conflict' : error.status ? 'error' : 'offline';
      if (watching && error.status !== 409) state.writeError = error.message;
      state.error = error.message; emit(); throw error;
    } finally { writing = false; readChanges(); }
  }
  // Повторяем именно выбранный статус. Новую версию текста и сроков берём из свежего снимка.
  async function setDone(id, done) {
    for (let attempt = 0; ; attempt++) {
      const { document } = state;
      const note = document.notes.find(item => item.id === id);
      if (!note || note.trashed || note.done === done) return;
      try {
        return await save(document.notes.map(item => item.id === id ? { ...item, done } : item), document.revision);
      } catch (error) {
        if (error.status !== 409 || attempt === 1 || !watching) throw error;
        await refresh();
        if (state.status !== 'ready') throw error;
      }
    }
  }
  // Ошибка открытия редактора хранится отдельно от статуса данных: успешный следующий poll её не скрывает.
  async function launchEditor() {
    try {
      const language = getLanguage();
      if (!backend?.launchEditor) throw new Error('editor_unavailable');
      await backend.launchEditor(language);
      state.editorError = ''; emit();
    }
    catch (error) { state.editorError = error.message; emit(); throw error; }
  }
  const client = { state, available, openEditorOffline: Boolean(transport?.launchEditor), refresh, save, setDone, launchEditor, subscribe(fn) { listeners.add(fn); fn(state); return () => listeners.delete(fn); } };
  if (!cefCandidate && backend?.acknowledgeEditor) client.acknowledgeEditor = backend.acknowledgeEditor;
  return { ...client, async start() {
    if (transport?.watch) {
      try {
        watching = await transport.watch(() => { changed = true; readChanges(); });
      } catch (_) {
        // При недоступной подписке прежнее чтение остаётся доступно.
      }
    }
    changed = false;
    const initial = refresh();
    if (!watching && (!cefCandidate || available)) host.setInterval(refresh, 3000);
    host.addEventListener('focus', refresh);
    return initial;
  } };
}
