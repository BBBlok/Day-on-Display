import { createToolPill } from './ui/tool-pill.js';
import { initWater } from './widgets/water.js';
import { initPomodoro } from './widgets/pomodoro.js';
import { initTasksWidget } from './tasks/widget.js';
import { initSounds } from './audio/sounds.js';
import { initPlace } from './services/place.js';
import { initPrayer } from './widgets/prayer.js';
import { initWeather } from './widgets/weather.js';
import { initAlarms } from './widgets/alarms.js';
import { initSoundscape } from './soundscape/widget.js';
import { initGlass } from './effects/glass.js';
import { initLayout } from './ui/layout.js';
import { initSettingsPanel } from './settings/panel.js';
import { createTones } from './audio/tones.js';
import { messages as en } from './locales/en.js';
import { createI18n } from './i18n.js';
import { createTasksClient } from './tasks/client.js';
import { createField } from './effects/field.js';
import { createPlayer } from './music/player.js';
import { createMusicWidget } from './music/widget.js';
import { createLyrics } from './music/lyrics.js';
import { createAnalyser } from './audio/analyser.js';
import { createAudio } from './audio/context.js';
import { createPointerFlow } from './effects/pointer-flow.js';
import { createMetrics } from './ui/metrics.js';
import { createClock } from './widgets/clock.js';
import { createFocusLine } from './widgets/focus-line.js';
import { createDemo } from './preview/demo.js';
import { createSpring } from './core/motion.js';
import { createSettings, readSettings } from './core/settings.js';
import { createDiagnostics } from './core/diagnostics.js';
import { connectDesktopHost, createDesktopStartupTrace, desktopHostChannel } from './core/desktop-host.js';
import { applyPendingProfile, createProfileTransfer, profileSettled } from './core/profile-transfer.js';
import { createPalette, THEMES } from './appearance/palette.js';
import { createBackground } from './appearance/background.js';
import { createTypography, FONTS } from './appearance/typography.js';

const initialHost = desktopHostChannel(window, new URLSearchParams(location.search));
const startup = createDesktopStartupTrace(window, initialHost);

function connectDesktopPage(channel, options) {
  const ignore = () => {};
  connectDesktopHost({
    channel,
    visibility: () => document.hidden,
    subscribeVisibility: fn => document.addEventListener('visibilitychange', fn),
    pixelRatio: () => window.devicePixelRatio,
    matchMedia: query => window.matchMedia(query),
    scheduleFrame: fn => window.requestAnimationFrame(fn),
    startup,
    watchTasks: ignore, onMedia: ignore, onSpectrum: ignore,
    ...options,
  });
}

function showProfileRecovery({ t }, source) {
  startup?.event?.('profile.blocked');
  const panel = document.createElement('main');
  panel.className = 'profile-recovery';
  const title = document.createElement('h1');
  title.textContent = t(source ? 'backup.settingsTitle' : 'backup.title');
  const notice = document.createElement('p');
  notice.setAttribute('role', 'alert');
  notice.textContent = t(source?.error || 'backup.recoveryBlocked');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = t('backup.retryRecovery');
  retry.addEventListener('click', () => location.reload());
  panel.append(title, notice, retry);
  if (source?.recover) {
    const warning = document.createElement('p');
    warning.textContent = t('backup.settingsScope');
    if (source.replacing) warning.textContent += ' ' + t('backup.settingsReplace');
    panel.append(warning);
    for (const previous of source.available ? [true, false] : [false]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t(previous ? 'backup.settingsPrevious' : 'backup.settingsDefaults');
      button.addEventListener('click', () => {
        try {
          source.recover(previous);
          location.reload();
        } catch (_) {
          notice.textContent = t('backup.settingsFailed');
        }
      });
      panel.append(button);
    }
  }
  document.body.replaceChildren(panel);

  const channel = desktopHostChannel(window, new URLSearchParams(location.search));
  if (channel) {
    const runtime = { fps: 30, focus: '', settingsButton: 'auto', place: '' };
    connectDesktopPage(channel, { runtime, setPaused() {}, profileRecovery: true });
  }
}

// Точка сборки Day on Display: зависимости компонентов, применение настроек и один общий кадровый/секундный цикл.
export function startApp(I, restoreStatus = '') {
  let source;
  try { source = readSettings(window.localStorage); }
  catch (_) { source = { error: 'backup.settingsUnavailable' }; }
  if (source.error) return showProfileRecovery(I, source);
  startup?.mark('Начинаю инициализацию сцены');
  const root = document.documentElement;
  const body = document.body;
  const params = new URLSearchParams(location.search);
  const desktopChannel = desktopHostChannel(window, params);
  if (desktopChannel) root.classList.add('desktop-host');

  // Управление Day on Display остаётся на левой кнопке. В браузерном превью сохраняем
  // системное меню правого клика для «Просмотреть код» и DevTools.
  function blockInput(event) {
    // Для уведомления о выпуске разрешаем только навигацию и активацию кнопок.
    if (event.type === 'wheel' && event.target.closest?.('.release-dialog')) return;
    if (event.type.startsWith('key') && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === 'Tab' && document.querySelector('.release-badge:not([hidden]), .release-dialog[open], .settings.is-open .release-again:not([hidden])')) return;
      if (event.target.closest?.('.release-badge, .release-again, .release-dialog') &&
          ['Enter', ' ', 'Escape', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)) return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  const capture = { capture: true, passive: false };
  for (const type of ['keydown', 'keypress', 'keyup', 'wheel', 'auxclick']) {
    window.addEventListener(type, blockInput, capture);
  }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick']) {
    window.addEventListener(type, (event) => {
      if (event.button !== 0 || (event.pointerType && event.pointerType !== 'mouse')) blockInput(event);
    }, capture);
  }
  startup?.measure?.('dom.begin');
  const taskClient = createTasksClient({ getLanguage: () => I.language, host: window, transport: desktopChannel?.tasks });
  // Только диагностические ссылки, граф приложения связывается локально.
  window.dodI18n = I;
  window.dodTasksClient = taskClient;
  taskClient.start();
  for (const [selector, key] of [
    ['[data-cmd="prev"]', 'media.previous'], ['[data-cmd="playpause"]', 'media.playPause'],
    ['[data-cmd="next"]', 'media.next'], ['[data-d="-1"]', 'lyrics.earlier'], ['[data-d="1"]', 'lyrics.later'],
  ]) I.bind(document.querySelector(selector), 'aria-label', I.message(key));
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const shot = params.has('shot');

  const Field = createField();
  let layout, openSettings;
  const Spring = createSpring(shot);
  startup?.mark('Чтение настроек сцены');
  let saveFailed = false;
  const store = createSettings({ params, source, onChange: applySettings,
    onFailure() {
      saveFailed = true;
      initialHost?.postMessage('dod-profile-writing');
    },
    onSaved() {
      if (saveFailed && profileSettled()) initialHost?.postMessage('dod-profile-settled');
      saveFailed = false;
      window.dispatchEvent(new Event('dod-settings-saved'));
    },
    onReset(fontChanged) { applySettings(fontChanged ? 'font' : 'reset'); clock.render(true); } });
  if (profileSettled()) initialHost?.postMessage('dod-profile-settled');
  startup?.mark('Настройки сцены прочитаны');
  const { settings, emit } = store;
  const runtime = { focus: params.get('focus') || '', settingsButton: 'auto', fps: desktopChannel ? 30 : 60, place: params.get('city') || '' };
  const { counters: diag, note } = createDiagnostics();
  const metrics = createMetrics({ I, openSettings: (page) => openSettings?.(page) });
  const { units, gear } = metrics;
  const player = createPlayer({
    settings, emit, onCommit: commitMusic, onCover: src => palette.updateAlbumColors(src), onControlsChange: () => music.invalidate(),
    sendDesktopCommand: desktopChannel ? command => desktopChannel.postMessage(JSON.stringify({ type: 'dod-host-media-command', ...command })) : undefined,
  });
  const palette = createPalette({ settings, shot, emit, wantVisible: player.wantVisible, getCover: () => player.state.thumb });
  let lastEditorAppearance, sendingEditorAppearance = false;
  async function reportEditorAppearance() {
    if (!desktopChannel?.setAppearance || sendingEditorAppearance) return;
    sendingEditorAppearance = true;
    try {
      for (;;) {
        const appearance = { language: I.language, light: palette.isLight() };
        const key = JSON.stringify(appearance);
        if (key === lastEditorAppearance) break;
        await desktopChannel.setAppearance(appearance);
        lastEditorAppearance = key;
      }
    } catch (_) {
      // Мост может завершиться вместе со сценой.
    } finally { sendingEditorAppearance = false; }
  }
  I.subscribe(reportEditorAppearance);
  let fontApplied = false, hostApplied = false, cefFrameScheduled = false;
  function reportCEFFrame() {
    if (!fontApplied || !hostApplied || cefFrameScheduled) return;
    cefFrameScheduled = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      desktopChannel.postMessage('dod-cef-frame');
      const button = document.querySelector('#settingsWrap .s-trigger')?.getBoundingClientRect();
      if (button?.width && button.height) {
        desktopChannel.postMessage(JSON.stringify({
          type: 'dod-cef-button', x: Math.round(button.x + button.width / 2), y: Math.round(button.y + button.height / 2),
        }));
      }
    }));
  }
  const typography = createTypography({
    settings, reduceMotion, renderClock: (force) => clock.render(force), refreshMetrics,
    onFontApplied: desktopChannel?.tasks && ((id, status) => {
      desktopChannel.postMessage(JSON.stringify({ type: 'dod-cef-font', id, status }));
      fontApplied = true;
      reportCEFFrame();
    }),
  });
  const clock = createClock({ settings, runtime, params, reduceMotion, I, Spring, units, onMove: () => lyrics.invalidatePosition() });
  const analyser = createAnalyser({ media: player.state, decorativeFallback: !desktopChannel });
  const music = createMusicWidget({ settings, runtime, Spring, units, shot, player, audio: analyser.state, typography, gear, lyrics: {
    inCard: () => lyrics.inCard(), layoutInCard: (...args) => lyrics.layoutInCard(...args),
  } });
  const lyrics = createLyrics({ settings, I, Spring, units, shot, player, typography, getCard: music.placement, invalidateCard: music.invalidate, clockX: clock.offsetX, getBottomRowHeight: () => layout?.edgeH('bottom') || 0, emit });
  const pointer = createPointerFlow({ settings, shot, Field });
  const flow = pointer.state, audio = analyser.state;
  const focus = createFocusLine({ settings, runtime, I, units, reduceMotion, flowBloom: pointer.bloom, playChime: (notes) => audioService.chime(notes) });

  function commitMusic() { lyrics.syncTrack(); palette.rebuildTarget(); emit('tint'); music.commit(); }

  function refreshMetrics() { metrics.refresh(); music.invalidate(); }
  // Зерно

  let grainGenerated = false;
  let grainUnavailable = false;
  function makeGrain() {
    const S = 256;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    let x;
    try { x = c.getContext('2d'); }
    catch { x = null; }
    if (!x) {
      grainUnavailable = true;
      return;
    }
    const img = x.createImageData(S, S);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      // Сумма двух равномерных случайных значений даёт более мягкое распределение шума, чем одно равномерное.
      const v = (Math.random() + Math.random()) * 127.5;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    const g = document.getElementById('grain');
    g.style.backgroundImage = `url(${c.toDataURL('image/png')})`;
    g.style.backgroundSize = `${S / (window.devicePixelRatio || 1)}px`;
    grainGenerated = true;
  }

  function applySettings(key) {
    const all = key == null;
    const light = palette.isLight();
    body.classList.toggle('light', light);
    reportEditorAppearance();
    body.classList.toggle('mono-cards', !settings.cardColors);
    root.style.setProperty('--ui', settings.uiScale);
    root.style.setProperty('--clock-scale', settings.clockScale);
    if (key === 'clockWeight') root.style.setProperty('--clock-weight', typography.clockWeight());
    root.style.setProperty('--clock-blend', settings.clockBlend);
    root.style.setProperty('--glass-shadow', settings.cardShadow);
    root.style.setProperty('--ly-size', settings.lyricsSize);
    root.style.setProperty('--ly-weight', { light: 300, regular: 400, medium: 500, bold: 650 }[settings.lyricsWeight]);
    root.style.setProperty('--ly-bright', settings.lyricsBright);
    lyrics.applySettings(key);
    if (settings.grain > 0 && !grainGenerated && !grainUnavailable) makeGrain();
    if (all) startup?.measure?.('grain.ready', grainGenerated ? 'generated' : grainUnavailable ? 'unavailable' : 'off');
    root.style.setProperty('--grain-opacity', (settings.grain * (light ? 0.75 : 0.5)).toFixed(3));
    clock.applySettings();
    focus.apply();
    background.apply();

    if (all || key === 'font') typography.applyFont(settings.font, !all);
    if (key === 'clock24' || key === 'seconds') clock.render(true);
    refreshMetrics();
    palette.rebuildTarget();
    player.queueCommit(0);
  }

  // Следующий tick привязывается к границе секунды, а не к длительности предыдущего callback.
  let beats = 0;
  function tick() {
    kick();
    if (++beats % 120 === 0) {
      if (startup?.event) note(`beat frames=${diag.frames} input=${diag.input} paused=${paused} hidden=${document.hidden} lastFrame=${Math.round((performance.now() - lastFrameAt) / 1000)}s light=${Field.status()}`);
      diag.frames = diag.input = 0;
    }
    clock.render(false);
    focus.rollover();
    player.followLoop();
    setTimeout(tick, 1000 - (Date.now() % 1000) + 8);
  }

  // Кадровый цикл

  const frameHooks = [];
  let raf = 0;
  let last = 0;
  let paused = false, lastFrameAt = 0;
  let lastField = -1e9;
  let fieldTime = params.has('t') ? Number(params.get('t')) : Math.random() * 600;
  const background = createBackground({ settings, palette, runtime, shot, fieldTime, Field, root, body });

  function renderField() {
    const flowOn = flow.active || flow.dirty;
    if (flow.dirty) {
      Field.uploadFlow(flow.f);
      flow.dirty = false;
    }
    return Field.render({
      time: fieldTime,
      // Нелинейная шкала связывает музыку со свечением: нижняя часть диапазона меняет эффект мягче, верхняя усиливает пульсацию.
      energy: Math.min(3, (audio.energy * 2 + audio.kick * 3) * Math.pow(settings.audioGlow, 1.8)),
      light: palette.light,
      shift: clock.fieldShift(),
      pal: palette.field,
      flow: flowOn ? 1 : 0,
      flowGlow: settings.waterShine * 2.6,
      look: background.renderState(),
    });
  }

  function reportMissingRenderer() {
    startup?.mark('Сцена не смогла отправить рисунок', Field.status());
    console.error('[dod] Сцена не смогла отправить рисунок');
    desktopChannel?.postMessage('dod-scene-render-failed');
  }

  function reportCanvasFallback() {
    startup?.mark('Сцена работает в резервном режиме Canvas 2D');
    desktopChannel?.postMessage('dod-scene-render-2d');
  }

  let firstFrame = startup?.event;
  function frame() {
    if (paused) return;
    raf = requestAnimationFrame(frame);
    // Интервалы считаются по performance.now страницы. Внешняя временная метка requestAnimationFrame после сна или сброса GPU может измениться несогласованно и не должна останавливать внутренний цикл.
    const now = performance.now();
    if (last && now - last < 1000 / runtime.fps - 1.5) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
    last = now;
    // Метка активности обновляется только после фактической обработки кадра.
    lastFrameAt = now;
    diag.frames++;

    // Изменение DPR не всегда сопровождается resize. Сравнение дешёвое;
    // Стили и контрольные размеры перечитываются только при изменении плотности.
    if (metrics.densityChanged()) refreshMetrics();

    analyser.step(dt, now);
    palette.step(dt);
    fieldTime += dt * settings.motion * palette.mood.speed * (runtime.editing ? 0.3 : 1);
    background.step(dt);
    clock.step(dt);
    music.step(dt);
    lyrics.step(dt);
    pointer.step(dt);
    for (const fn of frameHooks) fn(dt);

    // Фон ограничивается более низкой частотой обновления; активный след курсора требует более частого рендера.
    const fieldFps = flow.active || flow.dirty ? runtime.fps : Math.min(runtime.fps, 30);
    if (now - lastField >= 1000 / fieldFps - 1.5) {
      lastField = now;
      renderField();
    } else {
      // Стекло может перерисовываться поверх последнего света чаще, чем обновляется сам фон.
      Field.compose();
    }
    if (firstFrame) {
      firstFrame('frame.processed', Field.status());
      firstFrame = null;
    }
  }

  function setPaused(p) {
    if (!!p !== paused) note(`paused ${!!p}`);
    paused = !!p;
    body.classList.toggle('paused', paused);
    if (paused) {
      cancelAnimationFrame(raf);
      raf = 0;
    } else {
      kick();
    }
  }

  // Возвращает requestAnimationFrame, если неприостановленный цикл не работал более двух секунд.
  function kick() {
    if (paused || (raf && performance.now() - lastFrameAt < 2000)) return;
    if (raf) note(`loop restarted after ${Math.round((performance.now() - lastFrameAt) / 1000)}s without a frame`);
    cancelAnimationFrame(raf);
    last = 0;
    raf = requestAnimationFrame(frame);
  }
  ['pointerdown', 'pointermove'].forEach((type) => window.addEventListener(type, () => {
    diag.input++;
    kick();
  }, { capture: true, passive: true }));

  startup?.mark('Инициализация графического поля Field');
  Field.init(startup?.mark, startup?.measure, startup?.event);
  startup?.mark('Поле Field инициализировано, рисую начальную сцену');
  pointer.resize();
  startup?.measure?.('pointer.resized');
  clock.render(true);
  startup?.measure?.('settings.apply');
  applySettings();
  startup?.measure?.('render.begin');
  let drawn = false;
  try {
    drawn = renderField();
  } catch (error) {
    console.error('[dod] Начальная отрисовка завершилась ошибкой', error);
  }
  startup?.measure?.('render.return', Field.status());
  startup?.measure?.('gpu.ms', Field.finishStartup());
  if (!drawn) {
    reportMissingRenderer();
    return;
  }
  if (Field.status() === '2d') reportCanvasFallback();
  else if (desktopChannel?.tasks) desktopChannel.postMessage('dod-scene-render-webgl');
  startup?.mark('Завершена начальная отрисовка сцены', Field.status());
  if (!desktopChannel && ['1', 'hold'].includes(params.get('demo'))) createDemo({ params, runtime, player, setDemoLyrics: lyrics.setDemo, applyFocus: focus.apply }).start();
  // ?stir создаёт движение и вспышку для снимков превью.
  if (params.has('stir')) {
    const W = window.innerWidth, H = window.innerHeight;
    for (let i = 0; i <= 24; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: W * (0.18 + i * 0.022), clientY: H * (0.62 - i * 0.008) }));
    }
    pointer.stir();
  }

  // ?shot ускоряет завершение переходов для проверочных снимков.
  if (shot) {
    setInterval(() => {
      document.getAnimations().forEach((a) => {
        try { if (a.effect.getComputedTiming().iterations !== Infinity) a.finish(); } catch (err) { }
      });
    }, 250);
  }

  tick();
  window.addEventListener('resize', () => {
    refreshMetrics();
    pointer.resize();
  });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(refreshMetrics);
  if (!desktopChannel) document.addEventListener('visibilitychange', () => setPaused(document.hidden));
  document.addEventListener('visibilitychange', () => note(`visible ${!document.hidden}`));
  Field.onEvent = (what) => {
    note(`light ${what}`);
    if (what === 'fallback 2d') {
      if (renderField()) reportCanvasFallback();
      else reportMissingRenderer();
    } else if (what === 'no renderer') {
      reportMissingRenderer();
    }
  };
  note(`load ${desktopChannel ? 'Day on Display' : 'browser'} ${window.innerWidth}x${window.innerHeight} light=${Field.status ? Field.status() : '?'}`);
  // Компоненты получают конкретные зависимости; их API не регистрируются в общем объекте.
  const audioService = createAudio();
  const tones = createTones();
  const tools = createToolPill({ I, gear, Spring, units, runtime, shot });
  const onFrame = fn => frameHooks.push(fn);

  startup?.mark('Инициализация виджетов');
  const water = initWater({
    I,
    pill: tools,
    chime: audioService.chime,
    onFrame,
    subscribe: store.subscribe,
    settings,
  });
  startup?.measure?.('widget.water');
  const pomodoro = initPomodoro({
    I,
    pill: tools,
    chime: audioService.chime,
    onFrame,
    subscribe: store.subscribe,
    settings,
  });
  startup?.measure?.('widget.timer');
  const tasks = initTasksWidget({
    C: taskClient,
    I,
    pill: tools,
    units,
    onFrame,
    settings,
    runtime,
    subscribe: store.subscribe,
  });
  startup?.measure?.('widget.tasks');
  let alarms;
  const sounds = initSounds({
    T: tones,
    settings,
    audio: audioService.audio,
    getAlarms: () => alarms,
    subscribe: store.subscribe,
  });
  const place = initPlace({
    settings,
    runtime,
    emit,
    subscribe: store.subscribe,
  });
  const prayer = initPrayer({
    I,
    pill: tools,
    settings,
    place,
    sounds,
    bloom: pointer.bloom,
    units,
    onFrame,
    subscribe: store.subscribe,
  });
  startup?.measure?.('widget.prayer');
  const weather = initWeather({
    I,
    pill: tools,
    settings,
    place,
    emit,
    gear,
    setMood: palette.setMood,
    subscribe: store.subscribe,
  });
  startup?.measure?.('widget.weather');
  alarms = initAlarms({
    I,
    pill: tools,
    settings,
    Spring,
    emit,
    gear,
    sounds,
    onFrame,
    subscribe: store.subscribe,
  });
  startup?.measure?.('widget.alarms');
  const soundscape = initSoundscape({
    audio: audioService.audio,
    I,
    settings,
    pill: tools,
    weather,
    set: store.set,
    units,
    defaults: store.defaults,
    musicPlaying: () => player.state.state === 'playing',
    timer: pomodoro.api,
    onFrame,
    subscribe: store.subscribe,
  });
  startup?.measure?.('widget.soundscape');
  const glass = initGlass({
    Field,
    settings,
    scape: soundscape.api,
    onFrame,
    runtime,
  });
  startup?.measure?.('glass.init');
  const widgets = { music: music.widget, water: water.widget, timer: pomodoro.widget, notes: tasks.widget, prayer: prayer.widget, sound: soundscape.widget };
  startup?.mark('Виджеты созданы, собираю раскладку');
  layout = initLayout({
    I,
    settings,
    pill: tools,
    widgets,
    Spring,
    units,
    set: store.set,
    defaults: store.defaults,
    dragClock: clock.drag,
    onFrame,
    runtime,
    emit,
    bloom: pointer.bloom,
    subscribe: store.subscribe,
  });
  window.addEventListener('pagehide', () => {
    try { store.flush(); } catch (_) { initialHost?.postMessage('dod-profile-writing'); }
  });
  const profileTransfer = createProfileTransfer(window, runtime, store.flush, store.defaults);
  startup?.mark('Раскладка создана, инициализирую настройки');
  const panel = initSettingsPanel({
    profileTransfer,
    restoreStatus,
    settings,
    set: store.set,
    defaults: store.defaults,
    I,
    reset: store.reset,
    layout,
    Spring,
    units,
    loadAllFonts: typography.loadAllFonts,
    onFrame,
    runtime,
    subscribe: store.subscribe,
    helper: player.control,
    lyricsStatus: lyrics.status,
    hasTimeline: () => player.state.duration > 0,
    tint: palette.tint,
    setLyricsShift: lyrics.setShift,
    lyricsShift: lyrics.getShift,
    flowSupported: () => Field.flowSupported,
    background,
    choices: store.choices,
    prayer: prayer.api,
    place,
    weather,
    alarms,
    water: water.api,
    timer: pomodoro.api,
    taskClient,
    readRelease: id => desktopChannel?.postMessage(JSON.stringify({ type: 'dod-release-read', id })),
    supportVisible: (visible, show) => desktopChannel?.postMessage(JSON.stringify({ type: 'dod-support-visible', visible, show })),
  });
  openSettings = panel.open;
  startup?.mark('Интерфейс настроек инициализирован');
  // Внешняя диагностика существующих browser-стендов. Ни один компонент не читает этот объект и не получает его аргументом.
  window.dod = {
    profileTransfer,
    settings, runtime, defaults: store.defaults, choices: store.choices, themes: THEMES, fonts: FONTS, shot,
    set: store.set, reset: store.reset, subscribe: store.subscribe, emit, Spring,
    loadAllFonts: typography.loadAllFonts, gear, helper: player.control,
    flowSupported: () => Field.flowSupported, fieldStatus: Field.status, background,
    lyricsStatus: lyrics.status, lyricsError: lyrics.error, hasTimeline: () => player.state.duration > 0,
    lyricsShift: lyrics.getShift, setLyricsShift: lyrics.setShift, tint: palette.tint, bloom: pointer.bloom,
    setMood: palette.setMood, dragClock: clock.drag, musicPlaying: () => player.state.state === 'playing',
    widgets, units, chime: audioService.chime,
    water: water.api, timer: pomodoro.api, place, prayer: prayer.api, weather, alarms,
    sounds, scape: soundscape.api, glass, layout, openSettings,
  };
  startup?.measure?.('dom.end');
  if (desktopChannel) {
    connectDesktopPage(desktopChannel, {
      runtime, setPaused,
      onProperty(key) {
        if (key === 'focus') focus.apply();
        emit(key);
      },
      watchTasks: taskClient.subscribe,
      onRelease: panel.release,
      onSupport: panel.support,
      onMedia: player.desktopSnapshot,
      onSpectrum: bins => bins === null ? analyser.unavailable() : analyser.receive(bins),
      afterHostApplied: desktopChannel.tasks && (() => {
        hostApplied = true;
        reportCEFFrame();
      }),
    });
    if (desktopChannel.tasks) {
      window.addEventListener('click', event => {
        if (event.isTrusted && event.button === 0 && event.target.closest?.('#settingsWrap .s-trigger')) {
          requestAnimationFrame(() => {
            if (document.querySelector('#settingsWrap .settings.is-open')) desktopChannel.postMessage('dod-cef-click');
          });
        }
      });
    }
  }
}

initialHost?.postMessage('dod-scene-starting');
window.addEventListener('dod-profile-writing', () => initialHost?.postMessage('dod-profile-writing'));
startup?.mark('Основной скрипт сцены начал выполняться');
startup?.resources?.();
const pendingProfile = applyPendingProfile(window, startup?.mark, startup?.measure);
startup?.measure?.('bundle.sync.end');
Promise.resolve(pendingProfile).then(async status => {
  startup?.mark('Проверка профиля завершена', status);
  const I = createI18n(window, {
    en,
    ru: () => import(/* webpackChunkName: "locale-ru" */ './locales/ru.js'),
    es: () => import(/* webpackChunkName: "locale-es" */ './locales/es.js'),
  });
  await I.ready;
  if (status === 'backup.recoveryBlocked') showProfileRecovery(I);
  else startApp(I, status || '');
});
