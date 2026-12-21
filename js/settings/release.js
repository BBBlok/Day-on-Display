// Метка принадлежит операции обновления. Обе поверхности получают подтверждение прочтения от хоста.
export function createReleaseNotice({ wrap, brand, readRelease, h, I, wake }) {
  const button = (cls, key) => h('button', cls, { type: 'button' }, I.message(key));
  const show = button('release-show', 'release.title');
  const dismiss = h('button', 'release-dismiss', { type: 'button', 'aria-label': I.message('release.dismiss') }, '×');
  const badge = h('div', 'release-badge', { hidden: '' }, [show, dismiss]);
  const again = button('s-reset release-again', 'release.title');
  again.hidden = true;
  brand.after(again);
  wrap.append(badge);
  const dialog = h('dialog', 'release-dialog', { 'aria-labelledby': 'release-title' });
  const title = h('h2', '', { id: 'release-title' }, I.message('release.title'));
  const version = h('strong');
  const notes = h('p');
  const close = button('s-reset', 'release.close');
  dialog.append(title, version, notes, close);
  document.body.append(dialog);
  let release;
  function translate() {
    if (!release) return;
    const { from, to, channel, downgrade } = release;
    const label = I.t(downgrade ? 'release.downgrade' : 'release.updated');
    version.textContent = label + ' ' + (downgrade ? from + ' → ' : '') + to +
      ' · ' + channel[0].toUpperCase() + channel.slice(1);
    notes.textContent = release.notes[I.language] || release.notes.en;
    show.title = version.textContent;
  }
  I.subscribe(translate);
  function markRead() {
    if (release?.unread) readRelease(release.operation);
  }
  function open() {
    dialog.showModal();
    markRead();
  }
  show.addEventListener('click', open);
  again.addEventListener('click', open);
  dismiss.addEventListener('click', markRead);
  close.addEventListener('click', () => dialog.close());
  return {
    unread: () => !!release?.unread,
    update(value) {
      if (!value?.operation || !value.channel || !value.notes) return;
      release = value;
      badge.hidden = !release.unread;
      brand.hidden = true;
      again.hidden = false;
      translate();
      wake();
    },
  };
}
