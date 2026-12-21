// Установка добавляет оболочку к существующему редактору. Service Worker и отдельное хранилище задач не нужны. Маркер связывает установку с профилем, открытым сервером; он не заменяет session cookie/token API.
export function initTaskPwa({ I, client }) {
  const panel = document.getElementById('neInstallPanel');
  const hint = document.getElementById('neInstallHint'), button = document.getElementById('neInstall');
  const displayMode = matchMedia('(display-mode: standalone)');
  let prompt = null, registrationError = '', receipt = null;
  const key = 'dod.pwa.setup.v1';
  const url = new URL(location.href);
  const setup = url.searchParams.get('setup');
  try {
    if (setup && /^[a-f0-9]{64}$/.test(setup)) localStorage.setItem(key, setup);
    receipt = localStorage.getItem(key);
  } catch (_) {
    // Без хранилища связь установки с отдельным профилем не подтверждается.
  }
  if (setup) { url.searchParams.delete('setup'); history.replaceState(null, '', url); }
  function render() {
    // Установка из произвольной вкладки не связывает профиль с сервером. Подсказку показываем только в подготовленном Day on Display профиле; обычный веб-редактор сохраняет прежнюю геометрию.
    panel.hidden = displayMode.matches ? !registrationError : !receipt;
    hint.textContent = I.t('tasks.' + (registrationError || 'pwaInstallHint'));
    button.textContent = I.t('tasks.pwaInstall');
    button.hidden = !prompt || displayMode.matches;
  }
  // Повторный запуск передаёт язык без навигации: изменённая форма и исходная revision остаются в памяти.
  async function acknowledge(target) {
    const mode = displayMode.matches ? 'pwa' : 'setup';
    if (mode === 'setup' && !target.searchParams.get('launch')) return;
    const language = target.searchParams.get('lang');
    if (['en', 'ru', 'es'].includes(language)) I.setLanguage(language);
    try {
      // Setup-вкладка может восстановить receipt, пока изменённый редактор остаётся открытым.
      try { receipt = localStorage.getItem(key); } catch (_) { receipt = null; }
      if (!receipt) throw Error('profile_not_registered');
      await client.acknowledgeEditor({ setup: receipt, launch: target.searchParams.get('launch') || '', mode });
      registrationError = '';
    } catch (error) {
      registrationError = ['profile_not_registered', 'pwa_profile_mismatch'].includes(error.message) ? 'pwaRegistrationError' : 'pwaReconnectError';
    }
    render();
  }
  window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); prompt = event; render(); });
  window.addEventListener('appinstalled', () => { prompt = null; render(); });
  button.addEventListener('click', async () => {
    const pending = prompt; if (!pending) return;
    prompt = null; render();
    try { await pending.prompt(); await pending.userChoice; } catch (_) {
      // Повторная установка доступна через меню браузера.
    }
  });
  I.subscribe(render);
  // Повторяем подтверждение после восстановления связи, а не при каждом неизменившемся poll.
  let previousStatus = client.state.status;
  client.subscribe(state => {
    const recovered = state.status === 'ready' && previousStatus !== 'ready';
    previousStatus = state.status;
    if (recovered && registrationError === 'pwaReconnectError') acknowledge(new URL(location.href));
  });
  displayMode.addEventListener('change', () => { acknowledge(new URL(location.href)); render(); });
  // Просим активировать окно только по явному запуску. Опрос/восстановление связи не должны перехватывать фокус; текущие поле, выделение и черновик при этом не меняются.
  if ('launchQueue' in window) launchQueue.setConsumer(params => {
    window.focus();
    acknowledge(new URL(params.targetURL || location.href));
  });
  acknowledge(new URL(location.href));
  render();
}
