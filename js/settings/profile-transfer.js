import { maxProfileLength, parseProfile } from '../core/profile-transfer.js';

export function profileTransferControls({ I, controls, profileTransfer, restoreStatus }) {
  const { h, syncers } = controls;
  const { t, message } = I;
  const file = h('input', null, { type: 'file', accept: '.json,application/json', hidden: '', 'data-profile-file': '' });
  const save = h('button', 's-mini', { type: 'button', 'data-profile-export': '' }, message('backup.export'));
  const load = h('button', 's-mini', { type: 'button' }, message('backup.choose'));
  const confirm = h('button', 's-mini', { type: 'button', hidden: '', 'data-profile-apply': '' }, message('backup.apply'));
  const notice = h('p', 's-note', { role: 'status' });
  const recovery = [];
  try {
    const undo = profileTransfer.settingsUndo?.();
    if (undo) {
      const button = h('button', 's-mini', { type: 'button' }, message('backup.settingsUndo'));
      button.addEventListener('click', () => {
        try { undo(); }
        catch (_) { status = 'backup.settingsFailed'; update(); }
      });
      recovery.push(h('p', 's-note', null, message('backup.settingsUndoHint')), button);
    }
  } catch (_) { /* Повреждённую копию не применяем. */ }
  let status = restoreStatus;
  let candidate = null;
  let generation = 0;
  let applying = false;

  function update() {
    if (recovery.length) {
      try {
        if (!profileTransfer.settingsUndo()) recovery.splice(0).forEach(el => el.remove());
      } catch (_) { recovery.splice(0).forEach(el => el.remove()); }
    }
    notice.textContent = applying ? t('backup.applying')
      : candidate ? t('backup.confirm', { name: candidate.name })
      : status ? t(status) : '';
    confirm.hidden = !candidate;
    confirm.disabled = load.disabled = applying;
  }
  if (recovery.length) window.addEventListener('dod-settings-saved', update);
  syncers.push(update);
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const blob = new Blob([await profileTransfer.export()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = h('a', null, { href: url, download: 'day-on-display-profile.json' });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      status = 'backup.download';
    } catch (_) {
      status = 'backup.failed';
    } finally {
      save.disabled = false;
      update();
    }
  });
  load.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const selected = file.files[0];
    file.value = '';
    if (!selected || applying) return;
    const current = ++generation;
    candidate = null;
    status = '';
    update();
    try {
      if (selected.size > maxProfileLength) throw Error('Profile too large');
      const text = await selected.text();
      if (current !== generation) return;
      parseProfile(text);
      candidate = { text, name: selected.name };
    } catch (_) {
      if (current !== generation) return;
      status = 'backup.invalid';
    }
    update();
  });
  confirm.addEventListener('click', async () => {
    if (!candidate || applying) return;
    applying = true;
    update();
    try {
      await profileTransfer.stage(candidate.text);
    } catch (_) {
      applying = false;
      candidate = null;
      status = 'backup.failed';
      update();
    }
  });
  return [
    h('div', 's-section', null, message('backup.title')),
    h('p', 's-note', null, message('backup.scope')),
    h('div', 's-inline', null, [save, load, confirm, file]),
    notice,
    ...recovery,
  ];
}
