import { cefSceneChannel } from './cef-scene.js';
import { cefCandidate } from './build-target.js';

// Канал автономного хоста доступен на локальной странице запуска.
export function desktopHostChannel(root, params) {
  const { protocol, hostname } = root.location;
  if (params.get('dod-host') !== '1') return null;
  if (!cefCandidate && protocol === 'http:' && hostname === '127.0.0.1') return root.dodPreviewHost ?? null;
  return cefSceneChannel(root);
}

export function createDesktopStartupTrace(root, channel, diagnostic = typeof DOD_STARTUP !== 'undefined' && DOD_STARTUP) {
  if (!channel) return null;
  let active = true;
  let previous = root.performance.now();
  const send = (stage, detail = '', late = false) => {
    if (!active && !late) return;
    try {
      const now = root.performance.now();
      channel.postMessage(JSON.stringify({
        type: late ? 'dod-scene-event' : 'dod-scene-startup',
        ...(diagnostic ? { origin: root.performance.timeOrigin, sample: now } : {}),
        stage, detail: String(detail).slice(0, 400),
        elapsedMs: Math.round(now), deltaMs: Math.round(now - previous),
      }));
      previous = now;
    } catch (_) {
      // Диагностика не должна прерывать запуск сцены.
    }
  };
  const mark = (stage, detail) => send(stage, diagnostic && /Ошибка|остановлено|Отклонено/.test(stage) ? '' : detail);
  const onError = event => mark('Ошибка JavaScript', event.message || event.target?.tagName || '');
  const onRejection = event => mark('Отклонено обещание JavaScript', event.reason?.message ?? event.reason);
  root.addEventListener('error', onError, true);
  root.addEventListener('unhandledrejection', onRejection);
  return {
    mark,
    measure: diagnostic ? mark : null,
    event: diagnostic ? (stage, detail) => send(stage, detail, true) : null,
    resources: diagnostic ? () => {
      try {
        const p = root.performance;
        const nav = p.getEntriesByType('navigation')[0];
        if (nav) {
          mark('html', JSON.stringify([nav.startTime, nav.requestStart, nav.responseStart, nav.responseEnd]));
          root.addEventListener('DOMContentLoaded', () => send('dom.interactive', nav.domInteractive, true), { once: true });
        }
        for (const item of p.getEntriesByType('resource')) {
          const file = new URL(item.name);
          if (file.origin === root.location.origin && ['/style.css', '/tasks.css', '/wallpaper.bundle.js'].includes(file.pathname)) {
            mark(file.pathname, JSON.stringify([item.startTime, item.requestStart, item.responseStart, item.responseEnd, item.transferSize]));
          }
        }
        const start = p.getEntriesByName('dod.bundle', 'mark')[0];
        if (start) mark('bundle.entry', start.startTime);
      } catch (_) { mark('resources.unavailable'); }
    } : null,
    stop() {
      active = false;
      root.removeEventListener('error', onError, true);
      root.removeEventListener('unhandledrejection', onRejection);
    },
  };
}

export function connectDesktopHost({ channel, setPaused, onProperty = () => {}, afterHostApplied, visibility, runtime, subscribeVisibility, watchTasks, pixelRatio, matchMedia, scheduleFrame, onMedia, onSpectrum, onRelease, onSupport, startup, profileRecovery = false }) {
  let pausedByHost = false;
  let geometry = 0;
  let focusApplied = false;
  let buttonApplied = false;
  const updatePause = () => setPaused(pausedByHost || visibility());
  subscribeVisibility(updatePause);

  const reportScale = () => {
    const scale = pixelRatio();
    channel.postMessage(JSON.stringify({ type: 'dod-host-input-geometry', geometry, pixelRatio: scale }));
  };
  let scaleQuery;
  const watchScale = () => {
    scaleQuery?.removeEventListener('change', watchScale);
    scaleQuery = matchMedia(`(resolution: ${pixelRatio()}dppx)`);
    scaleQuery.addEventListener('change', watchScale);
    reportScale();
  };

  channel.addEventListener('message', ({ data: raw }) => {
    let data;
    try { data = JSON.parse(raw); } catch (_) { return; }
    if (data?.type === 'dod-host-release') {
      onRelease?.(data.release);
      return;
    }
    if (data?.type === 'dod-host-support') {
      const { support, show } = data;
      if (!Number.isSafeInteger(show) || show < 1) return;
      if (support === null) onSupport?.(show, null, false);
      else if (Number.isSafeInteger(support?.totalSupporters) && support.totalSupporters >= 0 &&
          Array.isArray(support.nicknames) && support.nicknames.length <= Math.min(500, support.totalSupporters) &&
          support.nicknames.every(name => typeof name === 'string')) {
        onSupport?.(show, support, data.enabled !== false);
      }
      return;
    }
    if (data?.type === 'dod-host-media' && data.snapshot && typeof data.snapshot === 'object') {
      onMedia(data.snapshot);
      return;
    }
    if (data?.type === 'dod-host-spectrum') {
      const bins = data.bins;
      if (bins === null || (Array.isArray(bins) && bins.length === 128 && bins.every(value => Number.isFinite(value) && value >= 0))) onSpectrum(bins);
      return;
    }
    if (data?.type === 'dod-host-input-geometry' && Number.isSafeInteger(data.geometry) && data.geometry > geometry) {
      geometry = data.geometry;
      scheduleFrame(() => {
        if (geometry === data.geometry) watchScale();
      });
      return;
    }
    if (data?.type !== 'dod-host-state') return;
    startup?.mark('Получены настройки Go-хоста, начинаю применение');
    const { user, fps, paused } = data;
    if (Number.isFinite(fps) && fps > 0) runtime.fps = fps;
    if (user && typeof user === 'object') {
      if (typeof user.focus === 'string' && (!focusApplied || runtime.focus !== user.focus)) {
        focusApplied = true;
        runtime.focus = user.focus;
        onProperty('focus');
      }
      if (typeof user.settingsbutton === 'string') {
        const next = ['auto', 'always', 'hidden'].includes(user.settingsbutton) ? user.settingsbutton : 'auto';
        if (!buttonApplied || runtime.settingsButton !== next) {
          buttonApplied = true;
          runtime.settingsButton = next;
          onProperty('settingsButton');
        }
      }
      if (typeof user.prayerplace === 'string') {
        runtime.place = user.prayerplace.trim();
        onProperty('place');
      }
    }
    if (typeof paused === 'boolean') pausedByHost = paused;
    updatePause();
    startup?.mark('Отправляю подтверждение настроек Go-хосту');
    channel.postMessage(JSON.stringify({
      type: 'dod-host-applied',
      fps: runtime.fps,
      user: { focus: runtime.focus, settingsbutton: runtime.settingsButton, prayerplace: runtime.place },
      paused: pausedByHost,
      effectivePaused: pausedByHost || visibility(),
      pixelRatio: pixelRatio(),
    }));
    startup?.stop();
    startup = null;
    afterHostApplied?.();
    if (!scaleQuery) watchScale();
  });
  updatePause();
  startup?.mark('Отправляю готовность интерфейса Go-хосту');
  channel.postMessage(profileRecovery ? 'dod-profile-recovery-ready' : 'dod-scene-ready');
  let lastTasksState;
  watchTasks(({ status, hasSnapshot, document }) => {
    // Браузерный стенд ждёт однократную готовность. CEF получает состояние с ревизией.
    if (!channel.tasks && status !== 'ready') return;
    const value = channel.tasks
      ? JSON.stringify({ type: 'dod-cef-tasks-state', status, hasSnapshot, revision: hasSnapshot ? document.revision : null })
      : 'dod-tasks-ready';
    if (value !== lastTasksState) channel.postMessage(value);
    lastTasksState = value;
  });
}
