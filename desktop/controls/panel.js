'use strict';

const byId = id => document.getElementById(id);
const cefPanel = typeof window.cefQuery === 'function' &&
  (location.href === 'https://day-on-display.invalid/controls/index.html' || location.protocol === 'file:');
function post(type, fields) {
  if (cefPanel) window.cefQuery({ request: JSON.stringify({ type, ...fields }) });
}
const entries = byId('entries');
const journal = byId('journal');
const splitter = byId('splitter');
const journalToggle = byId('journal-toggle');
const processToggle = byId('process-toggle');
const processTree = byId('process-tree');
let showingProcesses = false;
const copy = byId('copy');
const clear = byId('clear');
const monitor = byId('monitor');
const auto = byId('auto-pause');
const autostart = byId('autostart');
const autostartProgress = byId('autostart-progress');
const pause = byId('pause');
const empty = byId('empty');
const copyStatus = byId('copy-status');
let revision = -1;
let journalHeight = 164;
let expanded = true;
let follow = true;
let drag;
let feedbackTimer;
let awaitingAutostart = false;

function indicator(id, text, tone) {
  const element = byId(id);
  if (element.textContent !== text) element.textContent = text;
  element.dataset.tone = tone;
}

function notice(id, message) {
  const element = byId(id);
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
}

function renderAutostartProgress(working, backgroundPending = false) {
  autostart.disabled = backgroundPending;
  autostart.setAttribute('aria-busy', String(working));
  autostart.setAttribute('aria-disabled', String(working || backgroundPending));
  const message = working ? t('working') : '';
  if (autostartProgress.textContent !== message) autostartProgress.textContent = message;
}

const languages = ['ru', 'en', 'es'];
let languageIndex = -1;
const t = key => strings[key]?.[languageIndex] || '';

function updateCopyLabel() {
  copy.title = showingProcesses ? t('copyTree') : t('copyLog');
  copy.setAttribute('aria-label', copy.title);
}

function setLanguage(language) {
  const lang = languages.includes(language) ? language : 'en';
  const index = languages.indexOf(lang);
  if (index === languageIndex) return;
  languageIndex = index;
  document.documentElement.lang = lang;
  for (const el of document.querySelectorAll('[data-text]')) el.textContent = t(el.dataset.text);
  for (const el of document.querySelectorAll('[data-label]')) el.setAttribute('aria-label', t(el.dataset.label));
  clear.title = t('clear');
  updateCopyLabel();
  if (monitor.options.length) monitor.options[0].text = t('chooseMonitor');
}

function updateState(state) {
  setLanguage(state.updates?.language ?? document.documentElement.lang);
  const wallpaper = {
    starting: [t('starting'), 'wait'],
    active: [t('active'), 'ok'],
    paused: [t('paused'), 'warn'],
    automatic: [t('automatic'), 'warn'],
    recovering: [t('recovering'), 'wait'],
    profile: [t('profile'), 'warn'],
    error: [t('wallpaperError'), 'error'],
  };
  const api = {
    starting: [t('apiStarting'), 'wait'],
    ready: [t('apiReady'), 'ok'],
    offline: [t('apiOffline'), 'error'],
  };
  indicator('wallpaper', ...wallpaper[state.wallpaper]);
  notice('wallpaper-detail', state.wallpaperDetail || '');
  indicator('api', ...api[state.api]);
  pause.textContent = state.manualPause ? t('resume') : t('pause');
  pause.disabled = !state.sceneReady;
  auto.checked = state.autoPause;
  auto.disabled = !state.sceneReady;
  byId('autostart-row').hidden = !state.autostartAvailable;
  autostart.checked = state.autostart === 'Enabled';
  autostart.indeterminate = state.autostart === '';
  if (state.autostartPending || !state.autostartAvailable) awaitingAutostart = false;
  const autostartWorking = awaitingAutostart || !!state.autostartWorking;
  renderAutostartProgress(autostartWorking, state.autostartPending && !autostartWorking);
  if (revision !== state.monitorRevision) {
    revision = state.monitorRevision;
    monitor.replaceChildren(new Option(t('chooseMonitor'), '-1'));
    monitor.options[0].disabled = true;
    (state.monitors || []).forEach((name, index) => monitor.add(new Option(name, index)));
  }
  if (monitor.value !== String(state.monitor)) monitor.value = state.monitor;
  monitor.disabled = !state.sceneReady || monitor.options.length < 2;
  notice('monitor-status', state.monitorMessage);
  renderUpdates(state.updates);
}

// Данные выпуска приходят только от хоста. В DOM они остаются обычным текстом.
const strings = {
  controls: ['Управление обоями', 'Wallpaper controls', 'Control del fondo'],
  wallpaper: ['Состояние обоев', 'Wallpaper status', 'Estado del fondo'],
  toggles: ['Настройки запуска и паузы', 'Startup and pause settings', 'Ajustes de inicio y pausa'],
  autoPause: ['Автоматическая пауза', 'Automatic pause', 'Pausa automática'],
  pauseHint: ['При полноэкранном приложении', 'When an app is full screen', 'Con una aplicación a pantalla completa'],
  autostart: ['Автозапуск', 'Start automatically', 'Inicio automático'],
  startHint: ['При входе в Windows', 'When you sign in to Windows', 'Al iniciar sesión en Windows'],
  monitor: ['Монитор обоев', 'Wallpaper monitor', 'Monitor del fondo'],
  height: ['Высота журнала', 'Log height', 'Altura del registro'],
  journal: ['Журнал событий', 'Event log', 'Registro'],
  processes: ['Процессы', 'Processes', 'Procesos'],
  clear: ['Очистить журнал', 'Clear log', 'Borrar registro'],
  entries: ['Записи журнала', 'Log entries', 'Entradas del registro'],
  noEntries: ['Записей пока нет', 'No entries yet', 'Aún no hay entradas'],
  tree: ['Процессы приложения', 'Application processes', 'Procesos de la aplicación'],
  working: ['Обновляю автозапуск. Подождите.', 'Updating startup settings. Please wait.', 'Actualizando el inicio automático. Espera.'],
  starting: ['Запускаются', 'Starting', 'Iniciando'],
  active: ['Активны', 'Active', 'Activo'],
  paused: ['Приостановлены', 'Paused', 'En pausa'],
  automatic: ['Автопауза', 'Auto-paused', 'Pausa automática'],
  recovering: ['Перезапуск обоев', 'Restarting wallpaper', 'Reiniciando el fondo'],
  profile: ['Восстановление профиля', 'Restoring profile', 'Restaurando el perfil'],
  wallpaperError: ['Ошибка обоев', 'Wallpaper error', 'Error del fondo'],
  apiStarting: ['Подключение локального API', 'Connecting to local API', 'Conectando con la API local'],
  apiReady: ['Локальный API подключён', 'Local API connected', 'API local conectada'],
  apiOffline: ['Локальный API недоступен', 'Local API unavailable', 'API local no disponible'],
  resume: ['Возобновить', 'Resume', 'Reanudar'],
  pause: ['Приостановить', 'Pause', 'Pausar'],
  chooseMonitor: ['Выбрать монитор', 'Select monitor', 'Elegir monitor'],
  copyTree: ['Копировать список процессов', 'Copy process list', 'Copiar procesos'],
  copyLog: ['Копировать журнал', 'Copy log', 'Copiar registro'],
  loadingTree: ['Получаю список процессов…', 'Loading processes…', 'Cargando procesos…'],
  copied: ['Скопировано', 'Copied', 'Copiado'],
  copyFailed: ['Не удалось скопировать', 'Copy failed', 'Error al copiar'],
  heading: ['Обновления', 'Updates', 'Actualizaciones'],
  label: ['Обновлять автоматически', 'Update automatically', 'Actualizar automáticamente'],
  check: ['Последняя успешная проверка', 'Last successful check', 'Última comprobación correcta'],
  attempt: ['Последняя попытка', 'Last attempt', 'Último intento'],
  never: ['Успешных проверок ещё не было', 'No successful checks yet', 'Aún no hay comprobaciones correctas'],
  local: ['Локальная сборка', 'Local build', 'Compilación local'],
  unavailable: ['Источник обновлений недоступен.', 'Update source unavailable.', 'La fuente de actualizaciones no está disponible.'],
  off: ['Автоматическая проверка выключена.', 'Automatic checks are off.', 'La comprobación automática está desactivada.'],
  installed: ['Установлено', 'Installed', 'Versión instalada'],
  channel: ['Канал обновлений', 'Update channel', 'Canal de actualizaciones'],
  notesInvalid: ['Проверьте формат и целостность notes.json. Задачи не изменены.', 'Check the format and integrity of notes.json. Tasks are unchanged.', 'Comprueba el formato y la integridad de notes.json. Las tareas no se han modificado.'],
  notesTooLarge: ['Список задач или его резервная копия превышает лимит выбранной версии. Сократите список и дождитесь сохранения. Задачи в корзине тоже занимают место.', 'The task list or its backup exceeds the selected version’s limit. Shorten the list and wait for it to save. Tasks in the trash also take up space.', 'La lista de tareas o su copia de seguridad supera el límite de la versión elegida. Reduce la lista y espera a que se guarde. Las tareas de la papelera también ocupan espacio.'],
  notesUnavailable: ['Нет доступа к задачам. Закройте другие копии приложения и повторите попытку.', 'Cannot access tasks. Close other copies of the app and try again.', 'No se puede acceder a las tareas. Cierra otras copias de la aplicación e inténtalo de nuevo.'],
  downloadFailed: ['Не удалось загрузить или проверить установщик. Попробуем снова автоматически.', 'Could not download or verify the installer. We’ll retry automatically.', 'No se pudo descargar o verificar el instalador. Se reintentará automáticamente.'],
  noSpace: ['Недостаточно места для обновления. Освободите место на диске.', 'Not enough space for the update. Free up disk space.', 'No hay espacio suficiente para actualizar. Libera espacio en el disco.'],
  stageFailed: ['Не удалось подготовить обновление. Попробуем снова автоматически.', 'Could not prepare the update. We’ll retry automatically.', 'No se pudo preparar la actualización. Se reintentará automáticamente.'],
  prepareFailed: ['Не удалось подготовить переход. Отмените выбор и повторите попытку.', 'Could not prepare the switch. Cancel the selection and try again.', 'No se pudo preparar el cambio. Cancela la selección y vuelve a intentarlo.'],
  manual: ['Проверка и загрузка включены. Установка вручную.', 'Checks and downloads are on. Install manually.', 'Comprobación y descarga activadas. Instalación manual.'],
  login: ['После подготовки установка возможна при следующем входе в Windows.', 'Once ready, the update can install at the next Windows sign-in.', 'Cuando esté lista, la actualización podrá instalarse al volver a iniciar sesión en Windows.'],
  dev: ['Новые функции появляются раньше всего. Риск сбоев выше.', 'Get new features first. Higher risk of crashes.', 'Recibe las novedades antes que nadie. Mayor riesgo de fallos.'],
  stable: ['Проверенные функции для повседневной работы.', 'Tested features for everyday use.', 'Funciones probadas para el uso diario.'],
  awaiting: ['Выбран канал', 'Channel selected', 'Canal seleccionado'],
  pendingChoice: ['Выбран переход', 'Switch pending', 'Cambio pendiente'],
  reset: ['Отменить переход', 'Cancel switch', 'Cancelar el cambio'],
  waiting: ['Проверяем и готовим переход…', 'Checking and preparing the switch…', 'Comprobando y preparando el cambio…'],
  toDev: ['В предварительных версиях новые функции появляются раньше. Возможны ошибки.', 'Preview releases get new features earlier and may contain bugs.', 'Las versiones preliminares reciben antes las novedades y pueden contener errores.'],
  toStable: ['Вы переходите на стабильный канал. Некоторые новые функции могут быть недоступны.', 'You are switching to Stable. Some new features may be unavailable.', 'Vas a cambiar al canal estable. Algunas funciones nuevas podrían no estar disponibles.'],
  cancel: ['Прервать проверку', 'Stop checking', 'Detener comprobación'],
  downloaded: ['Пакет загружен, но ещё не готов к установке.', 'Downloaded, not yet ready to install.', 'Descarga completa. Aún no está lista para instalarse.'],
  restart: ['Перезапустится только Day on Display.', 'Only Day on Display will restart.', 'Solo se reiniciará Day on Display.'],
  apply: ['Обновить сейчас', 'Update now', 'Actualizar ahora'],
  updated: ['Обновлено до', 'Updated to', 'Actualizado a'],
  news: ['Что нового', 'What’s new', 'Novedades'],
  dismiss: ['Убрать метку обновления', 'Dismiss update badge', 'Ocultar el aviso de actualización'],
  committing: ['Завершаем обновление…', 'Finishing the update…', 'Finalizando la actualización…'],
  recovery: ['Обновление прервано. Закройте приложение и откройте его снова для восстановления.', 'Update interrupted. Close and reopen the app to recover.', 'Actualización interrumpida. Cierra y vuelve a abrir la aplicación para recuperarla.'],
  repair: ['Не удалось проверить установку. Запустите установщик этой же сборки для восстановления.', 'Cannot verify the installation. Run Setup for this build to repair it.', 'No se ha podido verificar la instalación. Ejecuta el instalador de esta versión para repararla.'],
  offline: ['Не удалось проверить обновления.', 'Could not check for updates.', 'No se pudieron buscar actualizaciones.'],
  incompatible: ['Совместимость данных не подтверждена. Установленная версия сохранена. Скопируйте важные заметки в другое место. Отмените переход и проверьте формат профиля.', 'Data compatibility is unconfirmed. Your installed version is unchanged. Copy important notes elsewhere. Cancel the switch and check the profile format.', 'No se pudo confirmar la compatibilidad. Se conserva la versión instalada. Copia las notas importantes en otro lugar. Cancela el cambio y comprueba el formato del perfil.'],
  signature: ['Подпись списка обновлений не прошла проверку. Выпуск отклонён.', 'The update list signature could not be verified. Release rejected.', 'No se pudo verificar la firma de la lista de actualizaciones. Versión rechazada.'],
  stale: ['Выпуск изменился. Выберите версию заново.', 'Release changed. Select the version again.', 'La versión ha cambiado. Vuelve a elegir la versión.'],
  save: ['Не удалось сохранить выбор.', 'Could not save your choice.', 'No se pudo guardar tu selección.'],
  editor: ['Сохраните изменения и закройте редактор.', 'Save your changes and close the editor.', 'Guarda los cambios y cierra el editor.'],
  pending: ['Дождитесь сохранения изменений и повторите попытку.', 'Wait for changes to save and try again.', 'Espera a que se guarden los cambios y vuelve a intentarlo.'],
  empty: ['В этом канале пока нет выпусков.', 'No releases in this channel yet.', 'Aún no hay versiones en este canal.'],
};

const updateElement = id => byId('update-' + id);
const channelNames = { dev: 'Dev', stable: 'Stable' };
let updates;
let sending = false;
let restoreFocus = false;

function renderUpdates(next) {
  byId('updates').hidden = !next;
  updateElement('open').hidden = !next;
  const focused = document.activeElement;
  const previous = updates;
  updates = next;
  sending = false;
  if (!next) { restoreFocus = false; return; }
  const lang = document.documentElement.lang;
  const text = (id, message) => notice('update-' + id, message);
  byId('updates').lang = lang;
  updateElement('open').lang = lang;
  text('open', t('heading'));
  for (const id of ['heading', 'label', 'cancel']) text(id, t(id));
  text('channel-label', t('channel'));
  const channel = updateElement('channel');
  const selected = next.channel || next.installed;
  const known = Object.hasOwn(channelNames, next.installed) && Object.hasOwn(channelNames, selected);
  const available = next.available && known;
  text('version', known ? [t('installed'), channelNames[next.installed], next.version].join(' · ') : next.version || t('local'));
  updateElement('setting').hidden = !next.configured;
  updateElement('auto').checked = !!next.automatic;
  updateElement('auto').disabled = !!next.busy;
  const success = Date.parse(next.success);
  const attempt = Date.parse(next.attempt);
  const when = time => new Date(time).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' });
  let checks = Number.isFinite(success) ? t('check') + ' · ' + when(success) : t('never');
  if (Number.isFinite(attempt) && (!Number.isFinite(success) || attempt > success)) {
    checks += '. ' + t('attempt') + ' · ' + when(attempt);
  }
  text('check', checks);

  const { previewing, release } = next;
  updateElement('channels').hidden = !known;
  channel.disabled = !available || !!(next.busy || previewing || next.pending);
  if (!previewing) channel.value = selected;
  text('stability', known ? t(channel.value) : '');
  for (const option of channel.options) option.disabled = [next.installed, next.channel].includes(option.value);
  updateElement('preview').hidden = !previewing;
  text('offer', previewing ? t('waiting') : '');
  const status = [];
  if (!next.configured) {
    if (!next.error) status.push(t(next.version ? 'local' : 'unavailable'));
  } else if (!available) status.push(t('unavailable'));
  else if (!previewing) {
    if (next.pending) {
      status.push([t(next.target ? 'pendingChoice' : 'awaiting'), channelNames[selected], next.target].filter(Boolean).join(' · '));
      status.push(t(selected === 'dev' ? 'toDev' : 'toStable'));
    }
    if (!next.autoCheck) {
      status.push(t('off'));
    } else if (!next.automatic) status.push(t('manual'));
    if (next.ready) {
      if (!next.pending && next.target) status.push(next.target);
      if (next.automatic) status.push(t('login'));
      status.push(t('restart'));
    } else if (next.downloaded) status.push(t('downloaded'));
  }
  text('status', status.join(' '));
  text('error', t(next.error));
  const canAct = available && !previewing;
  text('reset', canAct && next.pending ? t('reset') : '');
  text('apply', canAct && next.ready ? t('apply') : '');
  updateElement('apply').disabled = updateElement('reset').disabled = !!next.busy;

  // При отключении элемента Chromium сбрасывает фокус на body до следующего снимка.
  if (focused !== document.body) {
    restoreFocus = ['channel', 'cancel', 'reset'].some(id => focused === updateElement(id)) &&
      (focused.disabled || !!focused.closest('[hidden]'));
  }
  if (restoreFocus && (!next.busy || previewing)) {
    const target = previewing ? updateElement('cancel') : next.pending ? updateElement('reset') : channel;
    if (!target.disabled && !target.closest('[hidden]')) target.focus();
    restoreFocus = false;
  }
  updateElement('release').hidden = !release;
  const news = updateElement('news');
  if (previous?.release?.operation !== release?.operation) {
    news.setAttribute('aria-expanded', 'false');
    updateElement('notes').hidden = true;
  }
  if (!release) return;
  const title = release.downgrade ? release.from + ' → ' + release.to :
    t('updated') + ' ' + release.to;
  text('news', [title, channelNames[release.channel], t('news')].join(' · '));
  news.classList.toggle('unread', !!release.unread);
  const dismiss = updateElement('dismiss');
  dismiss.hidden = !release.unread;
  dismiss.title = t('dismiss');
  dismiss.setAttribute('aria-label', t('dismiss'));
  const notes = release.notes[lang] || release.notes.en || '';
  if (updateElement('notes').textContent !== notes) updateElement('notes').textContent = notes;
}

function sendUpdate(type, fields) {
  if (!cefPanel || !updates || sending || (updates.busy && type !== 'update-cancel')) return;
  sending = true;
  post(type, fields);
}
updateElement('open').addEventListener('click', () => {
  const section = byId('updates');
  section.focus({ preventScroll: true });
  section.scrollIntoView({ block: 'start' });
});
updateElement('auto').addEventListener('click', event => {
  event.preventDefault();
  sendUpdate('update-automatic', { enabled: !updates.automatic });
});
updateElement('channel').addEventListener('change', event => {
  if (event.target.disabled) return;
  sendUpdate('update-switch', { channel: event.target.value });
});
updateElement('cancel').addEventListener('click', () => sendUpdate('update-cancel'));
updateElement('reset').addEventListener('click', () => sendUpdate('update-reset'));
updateElement('apply').addEventListener('click', () => {
  if (updates.ready) sendUpdate('update-apply', { token: updates.ready });
});
function markRead() {
  if (updates.release?.unread) post('update-read', { operation: updates.release.operation });
}
updateElement('dismiss').addEventListener('click', markRead);
updateElement('news').addEventListener('click', () => {
  const notes = updateElement('notes');
  notes.hidden = !notes.hidden;
  updateElement('news').setAttribute('aria-expanded', String(!notes.hidden));
  if (!notes.hidden) markRead();
});

function updateJournal({ records, first, reset }) {
  if (reset) {
    for (const row of entries.querySelectorAll('.event')) row.remove();
    follow = true;
  }
  const selection = window.getSelection();
  const selected = selection && !selection.isCollapsed && entries.contains(selection.anchorNode);
  const pin = follow && !selected;
  const top = entries.scrollTop;
  let removedHeight = 0;
  for (let row = empty.nextElementSibling; row && Number(row.dataset.sequence) < first; row = empty.nextElementSibling) {
    removedHeight += row.getBoundingClientRect().height;
    row.remove();
  }
  const fragment = document.createDocumentFragment();
  for (const record of records || []) {
    const row = document.createElement('p');
    row.className = 'event';
    row.dataset.sequence = record.sequence;
    row.dataset.level = record.level;
    const time = document.createElement('time');
    time.textContent = record.time;
    const level = document.createElement('span');
    level.className = 'event-level';
    level.textContent = record.level;
    row.append(time, '  ', level, '  ', record.message);
    fragment.append(row);
  }
  entries.append(fragment);
  empty.hidden = entries.childElementCount > 1;
  clear.disabled = !empty.hidden;
  if (!showingProcesses) copy.disabled = clear.disabled;
  if (expanded && !showingProcesses) entries.scrollTop = pin ? entries.scrollHeight : Math.max(0, top - removedHeight);
}

function scrollAtEnd() {
  return entries.scrollHeight - entries.scrollTop - entries.clientHeight <= 2;
}

function applyJournalHeight(value = journalHeight, remember = false) {
  const maximum = Math.max(96, innerHeight - 148);
  const height = Math.round(Math.min(maximum, Math.max(96, value)));
  if (remember) journalHeight = height;
  journal.style.setProperty('--journal-height', height + 'px');
  splitter.setAttribute('aria-valuemin', 96);
  splitter.setAttribute('aria-valuemax', maximum);
  splitter.setAttribute('aria-valuenow', height);
}

entries.addEventListener('scroll', () => { if (expanded && !showingProcesses) follow = scrollAtEnd(); });
function showJournalView() {
  entries.hidden = !expanded || showingProcesses;
  processTree.hidden = !expanded || !showingProcesses;
  splitter.hidden = !expanded;
  clear.hidden = showingProcesses;
  processToggle.setAttribute('aria-pressed', showingProcesses);
  updateCopyLabel();
  copy.disabled = showingProcesses || !empty.hidden;
  if (showingProcesses) processTree.textContent = t('loadingTree');
  post('processes', { enabled: showingProcesses && expanded });
  if (expanded && !showingProcesses && follow) entries.scrollTop = entries.scrollHeight;
}
processToggle.addEventListener('click', () => {
  showingProcesses = !showingProcesses;
  if (!expanded) journalToggle.click();
  else showJournalView();
});
journalToggle.addEventListener('click', () => {
  expanded = !expanded;
  journalToggle.setAttribute('aria-expanded', expanded);
  journal.classList.toggle('collapsed', !expanded);
  showJournalView();
  if (expanded) {
    applyJournalHeight();
    if (follow) entries.scrollTop = entries.scrollHeight;
  }
});
splitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  drag = { pointer: event.pointerId, y: event.clientY, height: journal.offsetHeight };
  splitter.setPointerCapture(event.pointerId);
});
splitter.addEventListener('pointermove', event => {
  if (drag?.pointer === event.pointerId) applyJournalHeight(drag.height + drag.y - event.clientY, true);
});
splitter.addEventListener('lostpointercapture', () => { drag = undefined; });
splitter.addEventListener('keydown', event => {
  const current = journal.offsetHeight;
  const values = { ArrowUp: current + 12, ArrowDown: current - 12, Home: 96, End: innerHeight };
  if (!(event.key in values)) return;
  event.preventDefault();
  applyJournalHeight(values[event.key], true);
});
window.addEventListener('resize', () => {
  applyJournalHeight();
  if (expanded && follow) entries.scrollTop = entries.scrollHeight;
});

pause.addEventListener('click', () => post('pause'));
auto.addEventListener('change', () => post('auto-pause', { enabled: auto.checked }));
autostart.addEventListener('click', event => {
  event.preventDefault();
  if (!cefPanel || autostart.disabled || autostart.getAttribute('aria-disabled') === 'true') return;
  awaitingAutostart = true;
  renderAutostartProgress(true);
  post('autostart');
});
monitor.addEventListener('change', () => post('monitor', { index: monitor.selectedIndex - 1, revision }));
copy.addEventListener('click', () => post('copy'));
clear.addEventListener('click', () => post('clear'));

window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
function receiveControl(data) {
  if (data.type === 'state') updateState(data.state);
  if (data.type === 'journal') updateJournal(data);
  if (data.type === 'processes' && showingProcesses && expanded) {
    const top = processTree.scrollTop;
    processTree.textContent = data.text;
    processTree.scrollTop = top;
    copy.disabled = !data.text;
  }
  if (data.type === 'copy-result') {
    copyStatus.textContent = data.ok ? t('copied') : t('copyFailed');
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => { copyStatus.textContent = ''; }, 2200);
  }
}
if (cefPanel) Object.defineProperty(window, 'dodCefControlReceive', { value: receiveControl });
applyJournalHeight();
post('ready');
