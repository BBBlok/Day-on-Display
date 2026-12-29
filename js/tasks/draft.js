import { validExtensions } from '../core/extensions.js';

const maxBytes = 6 * 1024 * 1024;
const id = /^[a-zA-Z0-9_-]{1,100}$/;

function noteIDs(notes) {
  if (!Array.isArray(notes) || notes.length > 501) return null;
  const ids = new Set();
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || !id.test(note.id) || ids.has(note.id) ||
        typeof note.title !== 'string' || note.title.length > 500 ||
        typeof note.body !== 'string' || note.body.length > 20000 || typeof note.done !== 'boolean' ||
        (Object.hasOwn(note, 'trashed') && note.trashed !== true) ||
        (Object.hasOwn(note, 'extensions') && !validExtensions(note.extensions)) ||
        ![note.planned, note.deadline].every(value => value === null || typeof value === 'string' && value.length <= 35)) return null;
    ids.add(note.id);
  }
  return ids;
}

function validDraft(draft) {
  if (!draft || draft.version !== 1 || !Number.isSafeInteger(draft.baseRevision) || draft.baseRevision < 0) return false;
  const ids = noteIDs(draft.notes);
  return ids && (draft.baseNotes == null || noteIDs(draft.baseNotes)) &&
    [draft.selected, draft.newId].every(value => value === null || ids.has(value));
}

function decodeDraft(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > maxBytes) throw new Error('draft_invalid');
  const saved = JSON.parse(raw);
  if (!validDraft(saved)) throw new Error('draft_invalid');
  return saved;
}

export function createEditorDraft(root, scope) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('draft_scope');
  let database, observed;
  const open = new Promise((resolve, reject) => {
    const request = root.indexedDB.open('dod-task-editor', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('draft');
    request.onsuccess = () => { database = request.result; resolve(database); };
    request.onerror = request.onblocked = () => reject(new Error('draft_unavailable'));
  });

  async function read() {
    const db = await open;
    return new Promise((resolve, reject) => {
      const request = db.transaction('draft').objectStore('draft').get(scope);
      request.onsuccess = () => {
        try {
          const snapshot = decodeDraft(request.result);
          observed = request.result;
          resolve(snapshot);
        } catch (error) { reject(error); }
      };
      request.onerror = () => reject(request.error);
    });
  }

  async function write(snapshot) {
    // Форма продолжает меняться. Фиксируем снимок до первого await, даже при открытии базы.
    const raw = snapshot === null ? null : JSON.stringify(snapshot);
    if (raw !== null && (!validDraft(snapshot) || new TextEncoder().encode(raw).length > maxBytes)) throw new Error('draft_invalid');
    const db = database || await open;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('draft', 'readwrite', { durability: 'strict' });
      if (transaction.durability !== 'strict') {
        transaction.abort();
        reject(new Error('draft_unavailable'));
        return;
      }
      transaction.oncomplete = () => {
        observed = raw ?? undefined;
        resolve();
      };
      transaction.onabort = () => reject(transaction.error);
      const store = transaction.objectStore('draft');
      // Ревизия задач не меняется при каждом вводе. Сверяем сам черновик
      // с последним прочитанным или записанным снимком в одной транзакции.
      const current = store.get(scope);
      current.onsuccess = () => {
        try {
          if (current.result !== observed) throw new Error('draft_changed');
          if (raw === null) store.delete(scope);
          else store.put(raw, scope);
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
    });
  }

  return { read, write };
}
