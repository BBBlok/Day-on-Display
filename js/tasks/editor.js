import { mergeNotes, sameNotes } from './merge.js';
import { applySaveReceipt, pendingNotes } from './autosave.js';

const typingPause = 650;

// Редактор держит черновик, версию и исходные значения для слияния.
export function initTaskEditor({ I, client, calendar, draftStore, recovered, draftError = false, autoSave = false }) {
  const $ = id => document.getElementById(id);
  const t = key => I.t('tasks.' + key);
  let draft = [], selected = null, removed = false, newId = null, baseRevision = null, dirty = false, conflict = false, busy = false;
  let closing = false, draftPending = null, draftChanged = false, draftWriteFailed = false;
  let baseNotes = recovered?.baseNotes ?? null, appliedRevision = null, composing = false;
  let saveTimer, saveDue = recovered && autoSave ? Date.now() + typingPause : null;
  let saving = null, saveBlocked = false;
  if (recovered) {
    ({ notes: draft, baseRevision, selected, newId } = recovered);
    dirty = true;
  }
  let state = { status: 'loading', document: null };
  const clone = notes => notes.map(note => ({ ...note }));
  const current = () => draft.find(note => note.id === selected);
  const firstVisible = () => draft.find(note => !note.trashed)?.id ?? null;
  const unnamedNew = note => note && note.id === newId && !note.title.trim();
  const candidate = () => pendingNotes(draft, newId, baseNotes || []);
  const pristineNew = () => draft.find(note => note.id === newId && !note.title.trim() && !note.body && !note.planned && !note.deadline && !note.done);
  function hasLocalWork(document) {
    const empty = autoSave ? pristineNew() : null;
    return !sameNotes(empty ? draft.filter(note => note !== empty) : draft, document.notes);
  }
  $('neSave').hidden = autoSave;
  // Модальный диалог остаётся в окне CEF и возвращает фокус после отмены.
  function confirmEditor(message, action, onShow) {
    const dialog = document.createElement('dialog');
    dialog.className = 'ntc-dialog ne-confirm';
    dialog.setAttribute('aria-label', t(message));
    const description = document.createElement('p');
    description.textContent = t(message);
    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'ntc-actions';
    const cancel = document.createElement('button');
    cancel.textContent = I.t('action.cancel');
    cancel.value = 'cancel';
    cancel.autofocus = true;
    const accept = document.createElement('button');
    accept.textContent = action ? t(action) : I.t('action.ok');
    accept.value = 'accept';
    form.append(cancel, accept);
    dialog.append(description, form);
    document.body.append(dialog);
    const closed = new Promise(resolve => dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'accept');
      dialog.remove();
    }, { once: true }));
    dialog.showModal();
    onShow?.();
    return closed;
  }
  function persist() {
    if (!draftStore) return;
    draftChanged = true;
    if (draftPending) return;
    // Последовательные транзакции не позволяют старой записи вернуть уже очищенный черновик.
    draftPending = (async () => {
      while (draftChanged) {
        draftChanged = false;
        const snapshot = dirty ? { version: 1, baseRevision, baseNotes: baseNotes && clone(baseNotes), notes: clone(draft), selected, newId } : null;
        try { await draftStore.write(snapshot); draftWriteFailed = false; } catch (_) { draftWriteFailed = true; }
        draftError = draftWriteFailed;
      }
      draftPending = null;
      renderStatus();
    })();
    renderStatus();
  }
  const localTime = value => {
    if (!value) return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  };
  const isoTime = value => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : '';
  // Собирает разделы из локального черновика; несохранённая новая задача остаётся выбранной, но не считается записью списка.
  function renderList() {
    const focusedTask = document.activeElement?.dataset.taskId;
    const sidebar = document.querySelector('.ne-sidebar'), scrollTop = sidebar.scrollTop;
    for (const [id, label, emptyKey, includes] of [
      ['neList', 'pending', 'emptyPending', note => !note.trashed && !note.done],
      ['neCompleted', 'completed', 'emptyCompleted', note => !note.trashed && note.done],
      ['neTrash', 'trash', 'emptyTrash', note => note.trashed],
    ]) {
      const list = $(id);
      list.replaceChildren();
      const heading = document.createElement('h2');
      heading.id = `${id}Heading`;
      heading.textContent = t(label);
      list.setAttribute('aria-labelledby', heading.id);
      list.append(heading);
      const notes = draft.filter(note => note.id !== newId && includes(note));
      if (!notes.length) {
        const empty = document.createElement('p'); empty.className = 'ne-empty'; empty.textContent = t(emptyKey); list.append(empty);
      }
      for (const note of notes) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'ne-note';
        button.textContent = note.title || t('untitled'); button.classList.toggle('is-selected', note.id === selected);
        button.dataset.taskId = note.id;
        button.setAttribute('aria-current', note.id === selected ? 'true' : 'false');
        button.addEventListener('click', () => { selected = note.id; removed = false; renderForm(); renderList(); if (dirty) persist(); }); list.append(button);
      }
    }
    $('neAdd').classList.toggle('is-selected', selected === newId && newId !== null);
    if (focusedTask) [...document.querySelectorAll('.ne-note')].find(button => button.dataset.taskId === focusedTask)?.focus({ preventScroll: true });
    sidebar.scrollTop = scrollTop;
  }
  function renderStatus() {
    const status = conflict ? 'conflict' : state.status;
    let message = status === 'ready' && dirty ? t('unsaved') : t('status.' + status) + (dirty && ['offline', 'loading'].includes(status) ? ' · ' + t('unsaved') : '');
    if (state.error === 'body_too_large' || state.writeError === 'body_too_large') message = t('tooLarge');
    else if (state.writeError && state.status === 'ready') message += ' · ' + t('status.error');
    if (autoSave && !conflict && !saveBlocked) {
      const { unnamed, invalid, changed } = candidate();
      if (saving) message = t('status.saving');
      else if (status === 'ready' && invalid) message = t('invalid');
      else if (status === 'ready' && unnamed && !changed) message = t('autoTitle');
      else if (status === 'ready' && !dirty) message = t('autoSaved');
    }
    if (removed) message = t('removed') + ' ' + message;
    if (draftStore) {
      $('neStatus').dataset.draft = draftError ? 'error' : draftPending ? 'pending' : dirty ? 'saved' : 'clean';
      const detail = draftError ? 'draftError' : autoSave
        ? dirty && !draftPending && (saveBlocked || conflict || status === 'offline' || status === 'error') ? 'draftSaved' : null
        : draftPending ? 'draftWriting' : dirty ? 'draftSaved' : null;
      if (detail) message += ' · ' + t(detail);
    }
    if ($('neStatus').textContent !== message) $('neStatus').textContent = message;
    const locked = busy || closing;
    $('neStatus').classList.toggle('ne-warning', draftError || conflict || saveBlocked || ['error', 'offline'].includes(status));
    $('neSave').disabled = !dirty || locked || conflict || state.status !== 'ready';
    $('neReload').disabled = locked;
    $('neReload').hidden = autoSave ? !conflict : !conflict && !['error','offline','conflict'].includes(state.status);
    $('neRetrySave').hidden = !autoSave || !(draftWriteFailed ||
      !conflict && (saveBlocked || ['error','offline'].includes(state.status)));
    $('neRetrySave').disabled = locked || !!saving;
    $('neAdd').disabled = locked || baseRevision === null;
    const note = current();
    const deleteLabel = t(unnamedNew(note) ? 'discardNew' : 'moveToTrash');
    if ($('neDelete').textContent !== deleteLabel) $('neDelete').textContent = deleteLabel;
    $('neDelete').disabled = locked || !!saving && unnamedNew(note);
    for (const id of ['neReopen', 'neRestore', 'nePurge']) $(id).disabled = locked;
    for (const element of $('neForm').elements) if (element.id !== 'neSave') element.disabled = locked;
    if (note?.trashed) for (const trigger of $('neForm').querySelectorAll('.ntc-trigger')) trigger.disabled = true;
  }
  // Заполняет поля выбранным черновиком. Не вызывается при обычном poll того же документа, чтобы не сбрасывать ввод и курсор.
  function renderForm() {
    const note = current();
    $('neForm').hidden = !note; $('nePlaceholder').hidden = !!note; $('neTaskActions').hidden = !note;
    if (!note) return;
    const trashed = note.trashed === true;
    $('neDoneField').hidden = trashed || note.done;
    $('neReopen').hidden = trashed || !note.done;
    $('neDelete').hidden = trashed;
    $('neRestore').hidden = $('nePurge').hidden = !trashed;
    $('neTitle').readOnly = $('neBody').readOnly = trashed;
    if ($('neTitle').value !== note.title) $('neTitle').value = note.title;
    if ($('neBody').value !== note.body) $('neBody').value = note.body;
    calendars.planned.setValue(localTime(note.planned)); calendars.deadline.setValue(localTime(note.deadline)); $('neDone').checked = note.done;
    renderStatus();
  }
  // Обновляет подписи и список без повторной записи значений полей: язык не должен уничтожать черновик.
  function translate() {
    document.documentElement.lang = I.language;
    document.title = t('editorTitle');
    document.querySelectorAll('[data-notes-text]').forEach(node => { node.textContent = t(node.dataset.notesText); });
    $('neLanguageValue').textContent = I.languages().find(([code]) => code === I.language)?.[1];
    languageOptions.forEach(option => option.setAttribute('aria-checked', String(option.dataset.language === I.language)));
    renderList(); renderStatus();
  }
  const calendars = {
    planned: calendar.attach($('nePlanned'), { label: () => t('planned'), onChange: value => changeDate('planned', value) }),
    deadline: calendar.attach($('neDeadline'), { label: () => t('deadline'), onChange: value => changeDate('deadline', value) }),
  };
  function changeDate(key, value) {
    const note = current(); if (!note || note.trashed) return;
    // В повторяющемся часе DST неизменённое местное время сохраняет прежний абсолютный момент.
    if (value === localTime(note[key])) return;
    note[key] = isoTime(value); changed(0);
  }
  function changed(delay) {
    // Пока запись в пути, прежний текст тоже может стать новой правкой после подтверждения.
    dirty = !autoSave || !!saving || conflict || !state.hasSnapshot || hasLocalWork(state.document);
    if (autoSave) {
      saveBlocked = false;
      if (dirty) queueSave(delay);
      else { clearTimeout(saveTimer); saveDue = null; }
    }
    persist();
    renderStatus();
  }
  const languageOptions = [];
  // Меню меняет язык только после подтверждения; навигация не затрагивает черновик.
  function closeLanguage(focus = false) {
    $('neLanguageMenu').hidden = true;
    $('neLanguage').setAttribute('aria-expanded', 'false');
    if (focus) $('neLanguage').focus();
  }
  function openLanguage(last = false) {
    $('neLanguageMenu').hidden = false;
    $('neLanguage').setAttribute('aria-expanded', 'true');
    (last ? languageOptions.at(-1) : languageOptions.find(option => option.dataset.language === I.language)).focus();
  }
  for (const [code, label] of I.languages()) {
    const option = document.createElement('button');
    option.type = 'button'; option.setAttribute('role', 'menuitemradio'); option.tabIndex = -1;
    option.dataset.language = code; option.textContent = label;
    option.addEventListener('click', () => { I.setLanguage(code); closeLanguage(true); });
    languageOptions.push(option); $('neLanguageMenu').append(option);
  }
  $('neLanguage').addEventListener('click', () => $('neLanguageMenu').hidden ? openLanguage() : closeLanguage());
  $('neLanguage').addEventListener('keydown', event => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); openLanguage(event.key === 'ArrowUp'); }
  });
  $('neLanguageMenu').addEventListener('keydown', event => {
    const index = languageOptions.indexOf(document.activeElement);
    if (['Enter', ' '].includes(event.key) && index >= 0) { event.preventDefault(); languageOptions[index].click(); }
    if (event.key === 'Escape') { event.preventDefault(); closeLanguage(true); }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? languageOptions.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + languageOptions.length) % languageOptions.length;
      languageOptions[next].focus();
    }
  });
  document.addEventListener('pointerdown', event => { if (!event.target.closest('.ne-language')) closeLanguage(); });
  document.addEventListener('focusin', event => { if (!event.target.closest('.ne-language')) closeLanguage(); });
  I.subscribe(translate);
  $('neForm').addEventListener('input', event => {
    const note = current(); if (!note || note.trashed) return;
    if (event.target === $('neTitle')) note.title = $('neTitle').value;
    if (event.target === $('neBody')) note.body = $('neBody').value;
    if (event.target === $('neDone')) note.done = $('neDone').checked;
    if (event.target === $('neDone')) {
      changed(0); renderList(); renderForm(); focusSelected();
    } else {
      changed(typingPause); renderList();
    }
  });
  if (autoSave) {
    $('neForm').addEventListener('compositionstart', () => { composing = true; });
    $('neForm').addEventListener('compositionend', event => {
      composing = false;
      const note = current();
      const key = event.target.id === 'neTitle' ? 'title' : 'body';
      if (note && !note.trashed && note[key] !== event.target.value) {
        note[key] = event.target.value;
        changed(typingPause);
      }
      queueMicrotask(() => {
        if (!busy && !saving && state.hasSnapshot) {
          synchronize(state.document);
          renderForm();
        }
        armAutosave();
      });
    });
  }
  if (autoSave) $('neForm').addEventListener('focusout', event => {
    if (!composing && !closing && ['neTitle', 'neBody'].includes(event.target.id) && saveDue !== null) queueSave(0);
  });
  $('neAdd').addEventListener('click', () => {
    removed = false;
    if (newId && draft.some(note => note.id === newId)) {
      selected = newId; persist(); renderForm(); renderList(); $('neTitle').focus(); return;
    }
    const note = { id: crypto.randomUUID(), title: '', body: '', done: false, planned: '', deadline: '' };
    draft.unshift(note); selected = newId = note.id;
    if (!autoSave || dirty) { dirty = true; persist(); }
    renderList(); renderForm(); $('neTitle').focus();
  });
  function focusSelected() {
    (document.querySelector('.ne-note[aria-current="true"]') || $('neAdd')).focus();
  }
  function updateTaskLocation() {
    changed(0); renderList(); renderForm(); focusSelected();
  }
  function removeSelected() {
    draft = draft.filter(note => note.id !== selected);
    if (selected === newId) newId = null;
    selected = firstVisible();
  }
  $('neDelete').addEventListener('click', () => {
    const note = current();
    if (!note || note.trashed) return;
    if (unnamedNew(note)) {
      if (saving) return;
      removeSelected();
      if (!conflict && !hasLocalWork(state.document ?? { notes: [] })) {
        dirty = false;
        persist(); renderList(); renderForm(); renderStatus(); focusSelected();
        return;
      }
    } else {
      note.trashed = true;
      if (selected === newId) newId = null;
    }
    updateTaskLocation();
  });
  $('neReopen').addEventListener('click', () => {
    const note = current();
    if (!note || note.trashed || !note.done) return;
    note.done = false;
    updateTaskLocation();
  });
  $('neRestore').addEventListener('click', () => {
    const note = current();
    if (!note?.trashed) return;
    delete note.trashed;
    updateTaskLocation();
  });
  $('nePurge').addEventListener('click', async () => {
    const id = current()?.id;
    if (!current()?.trashed || !await confirmEditor('deletePermanentlyConfirm', 'deletePermanently')) return;
    if (current()?.id !== id || !current().trashed) return;
    removeSelected();
    selected = draft.find(note => note.trashed)?.id ?? selected;
    updateTaskLocation();
  });
  function acceptDocument(document) {
    const firstLoad = baseRevision === null;
    draft = clone(document.notes);
    baseRevision = document.revision;
    if (autoSave) { baseNotes = clone(document.notes); appliedRevision = baseRevision; }
    if (!current()) {
      if (selected !== null) removed = true;
      selected = firstLoad ? firstVisible() : null;
    }
  }

  function synchronize(document) {
    if (!document || composing || appliedRevision === document.revision) return;
    const wasDirty = dirty;
    const previous = current();
    if (!dirty && !(autoSave && newId && baseNotes)) {
      acceptDocument(document);
      conflict = false;
    } else if (!baseNotes) {
      // У прежних сохранённых черновиков была только ревизия.
      if (document.revision === baseRevision) baseNotes = clone(document.notes);
      else conflict = true;
    } else {
      const merged = mergeNotes(baseNotes, draft, document.notes);
      draft = merged.notes;
      baseNotes = merged.base;
      baseRevision = document.revision;
      conflict = merged.conflict;
      dirty = conflict || hasLocalWork(document);
      if (document.notes.some(note => note.id === newId) || !draft.some(note => note.id === newId)) newId = null;
      if (!current() && selected !== null) { removed = true; selected = null; }
    }
    appliedRevision = document.revision;
    const note = current();
    if (previous && (!note || note.trashed || previous.planned !== note.planned || previous.deadline !== note.deadline)) {
      Object.values(calendars).forEach(calendar => calendar.close());
    }
    if (wasDirty) persist();
    renderList(); renderForm(); renderStatus();
  }

  function armAutosave() {
    clearTimeout(saveTimer);
    if (saveDue === null || closing || composing || busy || saving || saveBlocked || conflict ||
        baseRevision === null || state.status !== 'ready') return;
    saveTimer = setTimeout(() => {
      saveDue = null;
      saveAutomatically();
    }, Math.max(0, saveDue - Date.now()));
  }

  function queueSave(delay) {
    saveDue = Date.now() + delay;
    armAutosave();
  }

  function saveAutomatically() {
    if (saving) return saving;
    if (!dirty || conflict || composing || baseRevision === null || state.status !== 'ready') return;
    const first = candidate();
    if (!first.changed || first.invalid) return;
    const save = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!dirty || conflict || composing) break;
        const next = candidate();
        if (!next.changed || next.invalid) break;
        const notes = clone(next.ready);
        try {
          const recorded = await client.save(notes, baseRevision);
          const merged = applySaveReceipt(notes, draft, recorded.notes);
          draft = merged.notes;
          baseNotes = merged.base;
          baseRevision = appliedRevision = recorded.revision;
          conflict = merged.conflict;
          dirty = merged.dirty && (conflict || !pristineNew() || hasLocalWork(recorded));
          if (recorded.notes.some(note => note.id === newId)) newId = null;
          saveBlocked = false;
          persist();
          break;
        } catch (error) {
          if (error.status !== 409 || attempt === 1) {
            saveBlocked = true;
            break;
          }
          await client.refresh();
          if (state.status !== 'ready') { saveBlocked = true; break; }
          synchronize(state.document);
        }
      }
    };
    saving = Promise.resolve().then(save).finally(() => {
      saving = null;
      if (!composing) {
        if (state.hasSnapshot) synchronize(state.document);
        renderList(); renderForm();
      }
      renderStatus();
      armAutosave();
    });
    renderStatus();
    return saving;
  }

  if (autoSave) $('neRetrySave').addEventListener('click', async () => {
    if (closing || saving || busy) return;
    saveBlocked = false;
    saveDue = null;
    clearTimeout(saveTimer);
    if (state.status !== 'ready') await client.refresh();
    if (dirty && state.status === 'ready') await saveAutomatically();
    if (draftWriteFailed) { persist(); await draftPending; }
    armAutosave();
  });

  // Записываем черновик с проверкой ревизии. При гонке один раз сверяемся со свежим снимком.
  $('neForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (autoSave) { queueSave(0); return; }
    if ($('neSave').disabled) return;
    // Новый пустой черновик не должен попадать в сохранённый документ.
    const blankNew = draft.find(note => note.id === newId && !note.title && !note.body && !note.planned && !note.deadline && !note.done);
    if (blankNew) {
      draft = draft.filter(note => note !== blankNew); newId = null;
      if (selected === blankNew.id) selected = firstVisible();
    }
    if (draft.some(note => !note.title.trim() || (note.planned && note.deadline && new Date(note.deadline) < new Date(note.planned)))) {
      $('neStatus').textContent = t('invalid'); return;
    }
    busy = true; renderStatus();
    try {
      const recorded = await client.save(clone(draft), baseRevision);
      dirty = false; conflict = false; newId = null;
      acceptDocument(recorded);
    } catch (_) {
      // Ошибка опубликована клиентом, правки остаются на экране.
    } finally { busy = false; renderList(); renderForm(); renderStatus(); }
  });
  // Явная загрузка актуального документа требует подтверждения потери dirty-черновика и не заменяет его при отказе сети.
  $('neReload').addEventListener('click', async () => {
    if (dirty && (draftStore ? !await confirmEditor('discardConfirm', 'reload') : !window.confirm(t('discardConfirm')))) return;
    busy = true; renderStatus();
    if (autoSave) { saveDue = null; clearTimeout(saveTimer); }
    try {
      await client.refresh();
      if (client.state.status === 'ready' && client.state.document) {
        acceptDocument(client.state.document); dirty = false; conflict = false; newId = null; saveBlocked = false;
        if (!current()) selected = firstVisible();
        persist();
        renderList(); renderForm();
      }
    } catch (_) {
      // При отказе обновления сохраняем последний документ.
    }
    finally { busy = false; renderStatus(); }
  });
  window.addEventListener('beforeunload', event => { if (dirty && !draftStore) { event.preventDefault(); event.returnValue = ''; } });
  // Опрос обновляет чистую форму при новой revision; изменённый черновик получает конфликт вместо подмены. Удаление выбранного ID закрывает старый календарь и не переносит его значение на соседнюю задачу.
  client.subscribe(next => {
    state = next;
    if (autoSave) {
      if (next.hasSnapshot && !busy && !saving) synchronize(next.document);
      renderStatus();
      armAutosave();
      return;
    }
    if (!busy && next.hasSnapshot && next.document) {
      if (!dirty && next.document.revision !== baseRevision) {
        Object.values(calendars).forEach(calendar => calendar.close());
        acceptDocument(next.document);
        renderList(); renderForm();
      } else if (next.document.revision !== baseRevision) conflict = true;
    }
    if (next.status === 'conflict') conflict = true;
    renderStatus();
  });
  translate();
  if (recovered) renderForm();
  return {
    async allowClose(onConfirm) {
      if (busy || closing || composing || document.querySelector('.ne-confirm[open]')) return false;
      closing = true;
      renderStatus();
      if (autoSave) {
        saveDue = null;
        clearTimeout(saveTimer);
        const inFlight = saving;
        await inFlight;
        // После уже начатой записи может остаться более свежий ввод.
        if (dirty && !conflict && !composing && !(inFlight && saveBlocked)) {
          if (state.status !== 'ready') await client.refresh();
          await saveAutomatically();
        }
      }
      await draftPending;
      if (draftWriteFailed) { persist(); await draftPending; }
      const confirm = draftError
        ? await confirmEditor('draftCloseConfirm', autoSave ? 'closeWithoutSave' : null, onConfirm)
        : !autoSave || !dirty || await confirmEditor('closeWithDraftConfirm', 'closeWithDraft', onConfirm);
      if (!confirm) {
        closing = false;
        renderStatus();
        if (autoSave && dirty && !saveBlocked) queueSave(typingPause);
        return false;
      }
      return true;
    },
  };
}
