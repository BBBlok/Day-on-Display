// Расширения непрозрачны для редактора. Порядок ключей JSON не меняет их смысл.
function equalJSON(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJSON(left[key], right[key]));
}

const fields = [['title'], ['body'], ['done'], ['trashed'], ['planned', 'deadline'], ['extensions']];
const equalFields = (left, right, keys) => keys.every(key => equalJSON(left[key], right[key]));
const equalNote = (left, right) => left === right ||
  Boolean(left && right && left.id === right.id && fields.every(keys => equalFields(left, right, keys)));
const copyFields = (target, source, keys) => {
  for (const key of keys) {
    if (source[key] === undefined) delete target[key];
    else target[key] = source[key];
  }
};

export function sameNotes(left, right) {
  return left.length === right.length && left.every((note, index) => equalNote(note, right[index]));
}

// Снимок базы сохраняет прежнее значение конфликтующего поля до явного разрешения.
export function mergeNotes(base, local, remote) {
  const index = notes => new Map(notes.map(note => [note.id, note]));
  const before = index(base), ours = index(local), theirs = index(remote);
  const merged = new Map(), nextBase = new Map();
  let conflict = false;
  for (const id of new Set([...before.keys(), ...ours.keys(), ...theirs.keys()])) {
    const original = before.get(id), actual = theirs.get(id);
    let edited = ours.get(id);
    // В старом черновике может отсутствовать весь блок. Удалённую задачу не создаём заново.
    if (edited && !Object.hasOwn(edited, 'extensions') && original?.extensions) {
      edited = { ...edited, extensions: original.extensions };
    }
    if (equalNote(edited, original) || equalNote(edited, actual)) {
      if (actual) { merged.set(id, actual); nextBase.set(id, actual); }
    } else if (equalNote(actual, original)) {
      if (edited) merged.set(id, edited);
      if (actual) nextBase.set(id, actual);
    } else if (!original || !edited || !actual) {
      conflict = true;
      if (edited) merged.set(id, edited);
      if (original) nextBase.set(id, original);
    } else {
      const draft = { ...actual }, baseline = { ...actual };
      for (const keys of fields) {
        if (equalFields(edited, original, keys)) continue;
        if (!equalFields(actual, original, keys) && !equalFields(edited, actual, keys)) {
          conflict = true;
          copyFields(baseline, original, keys);
        }
        copyFields(draft, edited, keys);
      }
      merged.set(id, draft);
      nextBase.set(id, baseline);
    }
  }
  const order = new Set([
    ...local.filter(note => !before.has(note.id) && !theirs.has(note.id)).map(note => note.id),
    ...theirs.keys(), ...ours.keys(), ...before.keys(),
  ]);
  const ordered = values => structuredClone([...order].filter(id => values.has(id)).map(id => values.get(id)));
  return { notes: ordered(merged), base: ordered(nextBase), conflict };
}
