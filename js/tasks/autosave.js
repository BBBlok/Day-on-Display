import { mergeNotes, sameNotes } from './merge.js';

export function pendingNotes(notes, newId, baseNotes) {
  const unnamed = notes.find(note => note.id === newId && !note.title.trim());
  const ready = unnamed ? notes.filter(note => note !== unnamed) : notes;
  const invalid = ready.some(note => !note.title.trim() ||
    (note.planned && note.deadline && new Date(note.deadline) < new Date(note.planned)));
  return { ready, unnamed, invalid, changed: !sameNotes(ready, baseNotes) };
}

// База для подтверждения записи — именно отправленный снимок. Правки после его
// отправки остаются в форме и сохраняются следующей транзакцией.
export function applySaveReceipt(sent, edited, recorded) {
  const merged = mergeNotes(sent, edited, recorded);
  return { ...merged, dirty: merged.conflict || !sameNotes(merged.notes, recorded) };
}
