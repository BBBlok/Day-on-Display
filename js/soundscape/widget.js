import { clamp } from '../core/math.js';
import { fromHTML, load, store } from '../ui/tool-pill.js';
import { createScapeAudio } from './audio.js';
import { scapeEngine } from './engine.js';
// Карточка звукового фона владеет миксом, solo и пользовательским выбором; аудиограф создаёт отдельный сервис.
  export function initSoundscape({ audio, I, settings: settingsState, pill: toolkit, weather: weatherService, set: setSetting, units: scaleUnits, defaults: settingDefaults, musicPlaying, timer: pomodoroTimer, onFrame, subscribe: subscribeSettings }) {

    const tr = I.t, msg = I.message;
    const set = settingsState;
    const { ToolPill, h } = toolkit;
    const output = createScapeAudio({ set, audio, levelsNow: () => levelsNow(), volGain: () => volGain() });
    const { graph, tunes, TUNE_KEYS } = output;
    // Карточка звукового фона

    const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
    const SOUNDS = [
      ['rain', msg('weather.rain'), '<path d="M7 14.2h9.6a3.6 3.6 0 0 0 .5-7.15 5.1 5.1 0 0 0-9.8-.85A4 4 0 0 0 7 14.2z"/><path d="M8.6 17.4l-.9 2.4M12.6 17.4l-.9 2.4M16.6 17.4l-.9 2.4"/>'],
      ['stream', msg('sound.stream'), '<path d="M3 8.2c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0M3 12.6c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0M3 17c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/>'],
      ['wind', msg('sound.wind'), '<path d="M3 9.2h10.6a2.9 2.9 0 1 0-2.9-2.9M3 13h14.6a2.9 2.9 0 1 1-2.9 2.9M3 16.8h6.4"/>'],
      ['waves', msg('sound.waves'), '<path d="M2.6 17.6c2.4 0 3.4-1.9 5.8-1.9s3.4 1.9 5.8 1.9 3.4-1.9 5.8-1.9"/><path d="M3.2 13.4c1.3-4.6 6.6-6.9 10.6-4.4-2.6.3-3.6 2.5-2.1 4 1.5 1.6 4.4 1 5.6-.9"/>'],
      ['fire', msg('sound.fire'), '<path d="M12 20.8c-3.5 0-5.9-2.4-5.9-5.6 0-3.4 2.6-5 3.6-8.4 2.2 1.6 3 3.6 2.8 5.4 1-.6 1.8-1.8 2-3.2 1.8 1.8 3.4 4 3.4 6.4 0 3-2.4 5.4-5.9 5.4z"/>'],
      ['brown', msg('sound.brown'), '<path d="M2.5 12h2.2l1.6-3.6 2.1 8.4 2.2-11.6 2.2 13.6 2.1-9.8 1.9 5.6 1.4-2.6h3.3"/>'],
    ];
    const CLOUD = '<path d="M7.2 18h9.9a3.9 3.9 0 0 0 .5-7.8 5.4 5.4 0 0 0-10.4-.9 4.4 4.4 0 0 0 0 8.7z"/>';
    const RING = '<circle cx="12" cy="12" r="8"/><path d="M12 7.6V12l2.8 1.8"/>';
    const SPARK = '<path d="M11 4.5l1.5 4.2 4.2 1.5-4.2 1.5L11 15.9l-1.5-4.2-4.2-1.5 4.2-1.5z"/><path d="M17.6 14.6l.7 1.7 1.7.7-1.7.7-.7 1.7-.7-1.7-1.7-.7 1.7-.7z"/>';
    const SLIDERS = '<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2.2"/><circle cx="9" cy="16" r="2.2"/>';
    const BACK = '<path d="M14.5 6.5 9 12l5.5 5.5"/>';
    const UNDO = '<path d="M4 12a8 8 0 1 0 2.35-5.65M4 4v4.5h4.5"/>';
    const PLAY = '<svg class="ic-play" viewBox="0 0 24 24"><path d="M8 5.6v12.8a1.1 1.1 0 0 0 1.7.93l10-6.4a1.1 1.1 0 0 0 0-1.86l-10-6.4A1.1 1.1 0 0 0 8 5.6z"/></svg>';
    const PAUSE = '<svg class="ic-pause" viewBox="0 0 24 24"><rect x="6.2" y="4.8" width="4.2" height="14.4" rx="1.4"/><rect x="13.6" y="4.8" width="4.2" height="14.4" rx="1.4"/></svg>';

    const barsIcon = fromHTML(`<svg viewBox="0 0 24 24" class="ic-bars">
    <rect x="4.6" y="5" width="3.2" height="14" rx="1.6"/><rect x="10.4" y="5" width="3.2" height="14" rx="1.6"/><rect x="16.2" y="5" width="3.2" height="14" rx="1.6"/>
  </svg>`);
    const bars = barsIcon.querySelectorAll('rect');

    // Основное представление показывает микс, второе — параметры выбранного звука. Высота пересчитывается по видимому содержимому и переводам.
    const HEAD = 54, FOOT = 16;
    const pill = new ToolPill({ kind: 'sound', cardW: 316, cardH: 342, icon: barsIcon, page: 'effects' });
    const el = {
      title: h('span', 'tp-title', null, msg('settings.soundscapes')),
      back: h('button', 'tp-title sc-back', { type: 'button', 'aria-label': msg('sound.back') }),
      meta: h('span', 'tp-meta'),
      grid: h('div', 'sc-grid'),
      play: h('button', 'tp-round tp-main sc-play', { type: 'button', 'aria-label': msg('action.play') }),
      vol: h('div', 'sc-vol', { role: 'slider', 'aria-label': msg('sound.volume') }, [h('div', 'sc-vol-fill'), h('div', 'sc-vol-knob')]),
      volVal: h('span', 'sc-vol-val'),
      chips: h('div', 'sc-chips'),
      rows: h('div', 'sc-rows'),
    };
    el.play.innerHTML = PLAY + PAUSE;
    el.back.innerHTML = `${svg(BACK)}<span></span>`;
    el.back.hidden = true;
    el.head = h('div', 'tp-head', null, [h('span', 'tp-head-l', null, [el.title, el.back]), el.meta]);
    el.main = h('div', 'sc-main', null, [el.grid, h('div', 'sc-controls', null, [el.play, el.vol, el.volVal]), el.chips]);
    el.tune = h('div', 'sc-tune', null, el.rows);
    pill.el.dataset.view = 'main';
    pill.compact.classList.add('is-empty');
    pill.card.append(el.head, el.main, el.tune);

    const KEY = 'dod.sounds.v1';
    const LEVEL = 0.75;
    const defaultLevel = (k) => k === 'fire' ? 0.5 : LEVEL;
    // mine отмечает уровни, явно изменённые пользователем: подбор по погоде не должен их переписывать.
    const saved = load(KEY, {});
    const st = { fireLevelScale: 2, levels: {}, on: {}, matched: '', mine: {} };
    if (saved && typeof saved === 'object') {
      SOUNDS.forEach(([k]) => {
        if (Number.isFinite(saved.levels?.[k])) st.levels[k] = clamp(saved.levels[k], 0, 1);
        st.on[k] = saved.on?.[k] === true;
        st.mine[k] = saved.mine?.[k] === true;
      });
      if (typeof saved.matched === 'string') st.matched = saved.matched;
    }
    SOUNDS.forEach(([k]) => { if (!(st.levels[k] >= (k === 'fire' ? 0 : 0.04))) st.levels[k] = defaultLevel(k); });
    // Старый немаркированный уровень относился к прежнему фиксированному огню: его сила теперь соответствует 50%, без неожиданного усиления при обновлении.
    if (saved?.fireLevelScale !== 2) { st.levels.fire = defaultLevel('fire'); delete st.mine.fire; }
    const save = () => store(KEY, st);

    // solo временно оставляет один настраиваемый звук вместо микса.
    let audioFailed = false;
    let playing = false, byFocus = false, solo = null, stopTimer = 0, lastDuck = 1, drags = 0;
    const volGain = () => set.soundVol * set.soundVol;
    const anyOn = () => SOUNDS.some(([k]) => st.on[k]);
    function levelsNow() {
      const m = {};
      SOUNDS.forEach(([k]) => { m[k] = solo ? (k === solo ? st.levels[k] : 0) : playing && st.on[k] ? st.levels[k] : 0; });
      return m;
    }

    // Запускает микс после подготовки графа и попытки resume. Отказ возвращает честное выключенное состояние; повторная проверка playing учитывает остановку пользователем во время ожидания.
    async function start(focus) {
      audioFailed = false;
      playing = true;
      byFocus = !!focus;
      clearTimeout(stopTimer);
      render();
      const ready = await output.ensure();
      if (!ready && playing) { audioFailed = true; playing = false; byFocus = false; render(); return; }
      if (!playing) return;
      try { await output.resume(); } catch (err) { audioFailed = true; stop(); return; }
      if (!playing) return;
      output.send(levelsNow());
      output.fade( 1, 0.6);
    }

    function stop() {
      playing = false;
      byFocus = false;
      render();
      if (!output.ready || solo) return;
      output.fade( 0, 0.45);
      // После затухания передаём нулевые уровни; пустой движок пропускает синтез, но граф остаётся доступным для следующего запуска.
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => { if (!playing && !solo) output.send(levelsNow()); }, 2600);
    }

    const update = () => { if (output.ready && (playing || solo)) output.send(levelsNow()); };

    // Временно заменяет микс выбранным звуком; после await проверяет, что пользователь ещё настраивает тот же звук.
    async function soloOn(k) {
      audioFailed = false;
      solo = k;
      clearTimeout(stopTimer);
      const ready = await output.ensure();
      if (!ready && solo === k) { audioFailed = true; solo = null; render(); return; }
      if (solo !== k) return;
      try { await output.resume(); } catch (err) { audioFailed = true; soloOff(); render(); return; }
      if (solo !== k) return;
      output.send(levelsNow());
      duckTo();
      output.fade( 1, 0.4);
    }

    // Возвращает предыдущий микс либо плавно убирает звук, если микс не был включён.
    function soloOff() {
      solo = null;
      if (!output.ready) return;
      duckTo();
      if (playing) { output.send(levelsNow()); return; }
      output.fade( 0, 0.45);
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => { if (!playing && !solo) output.send(levelsNow()); }, 2600);
    }

    // Подбор микса по погоде

    const FOR_WEATHER = {
      rain: { rain: 0.8 }, drizzle: { rain: 0.55 }, storm: { rain: 0.85, wind: 0.55 }, snow: { wind: 0.45, fire: 0.5 },
      fog: { waves: 0.6 }, cloudy: { wind: 0.45, stream: 0.4 }, partly: { stream: 0.65 }, clear: { stream: 0.6, wind: 0.25 },
    };
    const weatherKind = () => (weatherService && weatherService.kind ? weatherService.kind() : null);
    function useMix(m) {
      SOUNDS.forEach(([k]) => {
        st.on[k] = !!m[k];
        if (m[k] && !st.mine[k]) st.levels[k] = m[k];
      });
      st.matched = weatherKind() || '';
    }
    // Выбирает погодный микс только при включённой связи; иначе восстанавливает пользовательский набор или первый дождь.
    function chooseMix() {
      const m = set.soundMatch && FOR_WEATHER[weatherKind()];
      if (m) useMix(m);
      else if (!anyOn()) st.on.rain = true;
      save();
    }

    // Управление слайдером мышью

    // Один владелец временных слушателей завершает жест ровно один раз.
    // Отмена сохраняет уже выбранный уровень, но не считается нажатием плитки.
    function trackDrag(move, finish) {
      drags++;
      let active = true;
      const end = (event) => {
        if (!active) return;
        active = false;
        window.removeEventListener('pointermove', move);
        for (const type of ['pointerup', 'pointercancel', 'blur']) window.removeEventListener(type, end);
        drags--;
        // mouseleave мог уже пройти, пока кадровый цикл удерживал карточку.
        pill.hovered = pill.el.matches(':hover');
        finish(event.type !== 'pointerup');
      };
      window.addEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, end);
    }

    function drag(bar, to) {
      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        bar.classList.add('is-drag');
        const at = (x) => {
          const r = bar.getBoundingClientRect();
          to(clamp((x - r.left) / r.width, 0, 1));
        };
        at(e.clientX);
        const move = (ev) => at(ev.clientX);
        trackDrag(move, () => bar.classList.remove('is-drag'));
      });
    }

    // Плитки: включение и изменение уровня

    const tiles = {};
    let cardBuilt = false;
    function mountCard() {
      if (cardBuilt) return;
      cardBuilt = true;
      for (const [k, name, icon] of SOUNDS) {
        const t = h('div', 'sc-tile', { role: 'button', 'data-k': k, 'aria-label': name });
        t.innerHTML = `<span class="sc-fill"></span>${svg(icon)}`;
        t.append(h('span', 'sc-name', null, name));
        const tw = h('button', 'sc-tweak', { type: 'button', 'aria-label': msg('sound.settings', () => ({ name })), title: msg('sound.tuneHint') });
        tw.innerHTML = svg(SLIDERS);
        tw.addEventListener('click', () => openTune(k));
        t.append(tw);
        el.grid.append(t);
        tiles[k] = t;
        t.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || e.target.closest('.sc-tweak')) return;
          e.preventDefault();
          const r = t.getBoundingClientRect(), x0 = e.clientX;
          let moved = false;
          const move = (ev) => {
            if (!moved && Math.abs(ev.clientX - x0) < 5) return;
            if (!moved) { moved = true; t.classList.add('is-drag'); }
            setLevel(k, clamp((ev.clientX - r.left) / r.width, 0, 1));
          };
          trackDrag(move, (cancelled) => {
            t.classList.remove('is-drag');
            if (!cancelled && !moved) tap(k);
            save();
          });
        });
      }
      el.match = chip('soundMatch', msg('tabs.weather'), CLOUD, msg('sound.matchWeather'));
      el.focus = chip('soundFocus', msg('settings.focus'), RING, msg('sound.focusHint'));
      el.fx = chip('soundFx', msg('tabs.effects'), SPARK, msg('sound.effectsHint'));
      const sizeObserver = new ResizeObserver(fit);
      sizeObserver.observe(el.main);
      sizeObserver.observe(el.tune);
      render();
      fit();
    }
    pill.prepareCard = mountCard;

    function tap(k) {
      st.matched = '';
      if (!playing) {
        st.on[k] = true;
        start(false);
        return;
      }
      st.on[k] = !st.on[k];
      if (!anyOn()) stop();
      else { update(); render(); }
    }

    function setLevel(k, v) {
      st.matched = '';
      const on = k === 'fire' ? v > 0 : v >= 0.04;
      st.levels[k] = Math.max(k === 'fire' ? 0 : 0.04, v);
      st.mine[k] = true;
      st.on[k] = on;
      if (on && !playing) start(false);
      else if (!anyOn() && playing) stop();
      else update();
      render();
    }

    el.play.addEventListener('click', () => {
      if (playing) { stop(); return; }
      chooseMix();
      start(false);
    });

    drag(el.vol, (t) => setSetting('soundVol', Math.round(t * 100) / 100));

    const chip = (key, label, icon, title) => {
      const b = h('button', 'sc-chip', { type: 'button', title });
      b.innerHTML = svg(icon);
      b.append(h('span', '', null, label));
      b.addEventListener('click', () => setSetting(key, !set[key]));
      el.chips.append(b);
      return b;
    };

    // Индивидуальные настройки выбранного звука с отдельным сбросом.

    const pct = (v) => I.number(v, { style: 'percent', maximumFractionDigits: 0 });
    const kHzBelow = (v) => tr('sound.below', { value: I.number(v / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
    const nearOr = (v) => (v >= 7990 ? msg('sound.near') : kHzBelow(v));
    // Описание поля содержит ключ, подпись, диапазон, формат и шаг; отсутствие формата означает переключатель.
    const TUNE = {
      rain: [['rainIntensity', msg('sound.intensity'), 0, 1, pct], ['rainDynamic', msg('sound.dynamic')], ['rainMuffle', msg('sound.muffled'), 7000, 1200, kHzBelow, 50]],
      stream: [['streamIntensity', msg('sound.intensity'), 0, 1, pct], ['streamDistance', msg('sound.distance'), 8000, 1200, nearOr, 50]],
      wind: [['windIntensity', msg('sound.intensity'), 0, 1, pct]],
      waves: [['wavesIntensity', msg('sound.intensity'), 0, 1, pct], ['wavesDistance', msg('sound.distance'), 8000, 1200, nearOr, 50]],
      fire: [['fireIntensity', msg('sound.burnIntensity'), 0, 1, pct], ['fireCrackle', msg('sound.crackle'), 0, 1, pct]],
      brown: [['brownSoft', msg('sound.softness'), 0, 1, pct]],
    };

    function tuneSlider(label, get, put, def, from, to, fmt, step) {
      const fill = h('div', 'sc-vol-fill'), knob = h('div', 'sc-vol-knob');
      const bar = h('div', 'sc-vol sc-bar', { role: 'slider', 'aria-label': label }, [fill, knob]);
      const val = h('span', 'sc-val');
      const reset = h('button', 'sc-reset', { type: 'button', 'aria-label': msg('sound.reset', () => ({ label })), title: msg('sound.resetHint') });
      reset.innerHTML = svg(UNDO);
      reset.addEventListener('click', () => put(def));
      drag(bar, (t) => {
        const v = from + t * (to - from);
        put(step ? Math.round(v / step) * step : Math.round(v * 100) / 100);
      });
      const show = () => {
        const v = get(), t = clamp((v - from) / (to - from), 0, 1);
        fill.style.width = `${(t * 100).toFixed(2)}%`;
        knob.style.left = `${(t * 100).toFixed(2)}%`;
        val.textContent = fmt(v);
        reset.disabled = Math.abs(v - def) < 1e-6;
      };
      return { el: h('div', 'sc-row', null, [h('div', 'sc-row-top', null, [h('span', 'sc-label', null, label), val, reset]), bar]), show };
    }

    function tuneSwitch(label, key) {
      const b = h('button', 'sc-switch', { type: 'button', role: 'switch', 'aria-label': label }, h('span'));
      b.addEventListener('click', () => setSetting(key, !set[key]));
      return { el: h('div', 'sc-row is-switch', null, [h('span', 'sc-label', null, label), b]), show: () => b.setAttribute('aria-checked', String(!!set[key])) };
    }

    let tuning = null, tuneRows = [];

    // Рассчитывает высоту карточки по заголовку, видимому представлению и нижнему отступу.
    function fit() {
      if (!cardBuilt) return;
      const box = tuning ? el.tune : el.main;
      pill.cardH = Math.ceil(HEAD + box.offsetHeight / (scaleUnits.k || 1) + FOOT);
    }

    function swapHead() {
      el.title.hidden = !!tuning;
      el.back.hidden = !tuning;
      el.head.animate(
        [{ opacity: 0, transform: `translateX(${tuning ? 8 : -8}px)` }, { opacity: 1, transform: 'none' }],
        { duration: 320, easing: 'cubic-bezier(.2, .8, .2, 1)' },
      );
    }

    function openTune(k) {
      mountCard();
      tuning = k;
      // У нижних плиток при раскрытии настройки уходят из-под мыши: для них задержка закрытия увеличена.
      pill.leaveDelay = k === 'fire' || k === 'brown' ? 600 : 120;
      // Сброс уровня возвращает управление громкостью погодному миксу.
      const putLevel = (v) => {
        st.levels[k] = Math.max(k === 'fire' ? 0 : 0.04, v);
        if (v === defaultLevel(k)) delete st.mine[k];
        else st.mine[k] = true;
        save();
        update();
        render();
      };
      tuneRows = [tuneSlider(msg('sound.level'), () => st.levels[k], putLevel, defaultLevel(k), 0, 1, pct)].concat(TUNE[k].map(([key, label, from, to, fmt, step]) => (fmt
        ? tuneSlider(label, () => set[key], (v) => setSetting(key, v), settingDefaults[key], from, to, fmt, step)
        : tuneSwitch(label, key))));
      el.rows.replaceChildren(...tuneRows.map((r) => r.el));
      el.back.lastChild.textContent = SOUNDS.find(([id]) => id === k)[1];
      pill.el.dataset.view = 'tune';
      swapHead();
      soloOn(k);
      render();
      fit();
    }

    function closeTune() {
      if (!tuning) return;
      tuning = null;
      pill.leaveDelay = 120;
      pill.el.dataset.view = 'main';
      swapHead();
      soloOff();
      render();
      fit();
    }
    el.back.addEventListener('click', closeTune);

    // Отображение состояния

    const musicOn = () => !!(musicPlaying && musicPlaying());
    const duckFor = (music) => (music ? ({ quiet: 0.3, pause: 0, keep: 1 }[set.soundDuck] ?? 1) : 1);
    // При настройке звук учитывает приглушение музыкой. Если микс должен молчать, solo остаётся тихо слышимым для настройки.
    const duckNow = () => (solo ? Math.max(0.3, duckFor(musicOn())) : duckFor(musicOn()));

    function render() {
      pill.el.toggleAttribute('data-playing', playing);
      pill.el.toggleAttribute('data-solo', !!solo);
      const names = SOUNDS.filter(([k]) => st.on[k]).map(([, n]) => n);
      const value = playing ? (names.length > 2 ? `${names[0]} + ${names.length - 1}` : names.join(' + ')) : '';
      if (pill.value.textContent !== value) {
        pill.value.textContent = value;
        pill.compact.classList.toggle('is-empty', !value);
        pill.measure();
      }
      if (!cardBuilt) return;
      SOUNDS.forEach(([k]) => {
        const t = tiles[k], on = !!st.on[k];
        t.toggleAttribute('data-on', on);
        if (k === 'fire') t.setAttribute('aria-pressed', String(on));
        t.querySelector('.sc-fill').style.width = `${(st.levels[k] * 100).toFixed(1)}%`;
      });
      el.play.setAttribute('aria-label', playing ? msg('option.pause') : msg('action.play'));
      const duck = duckFor(musicOn());
      el.meta.textContent = audioFailed ? msg('sound.unavailable') : solo ? (duckNow() < 1 ? msg('sound.aloneQuiet') : msg('sound.alone'))
        : !playing ? msg('option.off')
          : duck === 0 ? msg('sound.pausedMusic')
            : duck < 1 ? msg('sound.quietMusic')
              : byFocus ? msg('sound.withFocus')
                : st.matched ? msg('sound.forWeather') : msg('sound.playing');
      const v = set.soundVol;
      el.vol.firstChild.style.width = `${v * 100}%`;
      el.vol.lastChild.style.left = `${v * 100}%`;
      el.volVal.textContent = pct(v);
      el.match.setAttribute('aria-pressed', String(set.soundMatch));
      el.focus.setAttribute('aria-pressed', String(set.soundFocus));
      el.fx.setAttribute('aria-pressed', String(set.soundFx));
      tuneRows.forEach((r) => r.show());
    }

    // Связь с музыкой, Помодоро и погодой

    const focusNow = () => {
      const t = pomodoroTimer && pomodoroTimer.state ? pomodoroTimer.state() : null;
      return !!t && t.status === 'running' && t.phase === 'focus';
    };
    let wasFocus = focusNow();

    // Плавно уменьшает уровень при начале музыки и медленнее возвращает его после окончания.
    function duckTo() {
      const duck = duckNow();
      if (!output.ready || duck === lastDuck) return;
      output.duck( duck, duck < lastDuck ? 0.5 : solo ? 0.25 : 1.2);
      lastDuck = duck;
    }

    function tick() {
      duckTo();
      const focus = focusNow();
      if (focus !== wasFocus) {
        wasFocus = focus;
        if (set.soundFocus && set.sounds) {
          if (focus && !playing) { chooseMix(); start(true); }
          else if (!focus && playing && byFocus) stop();
        }
      }
      if (playing && st.matched && set.soundMatch) {
        const k = weatherKind();
        if (k && k !== st.matched && FOR_WEATHER[k]) { useMix(FOR_WEATHER[k]); save(); update(); }
      }
      render();
    }
    setInterval(tick, 250);

    // Индикатор усредняет низкие, средние и высокие полосы, сглаживая движение.
    const IDLE = [0.42, 0.78, 0.58];
    const shown = [0.42, 0.78, 0.58];
    const BANDS = [[1, 5], [5, 31], [31, 120]];
    let barSig = '';
    onFrame((dt) => {
      pill.show(set.sounds);
      if (drags) pill.hovered = true;
      pill.layout(dt);
      // Закрытие настройки завершает solo и возвращает основное представление.
      if (tuning && pill.e.target < 0.5 && pill.ok < 0.05) closeTune();
      if (!pill.shown) return;
      let goal = IDLE;
      if (output.ready && (playing || solo)) {
        goal = output.bands(BANDS).map((v, i) => {
          return clamp(0.25 + (v - 0.3 - i * 0.04) * 2.2, 0.22, 1);
        });
      }
      const f = 1 - Math.exp(-dt * 12);
      let sig = '';
      for (let i = 0; i < 3; i++) {
        shown[i] += (goal[i] - shown[i]) * f;
        sig += shown[i].toFixed(3);
      }
      if (sig === barSig) return;
      barSig = sig;
      bars.forEach((b, i) => { b.style.transform = `scaleY(${shown[i].toFixed(3)})`; });
    });

    subscribeSettings((key) => {
      if (key === 'soundVol' && output.ready) output.volume( volGain(), 0.06);
      if ((TUNE_KEYS.has(key) || key === null) && output.ready) output.send({ tune: tunes() });
      if (!set.sounds) { closeTune(); if (playing) stop(); }
      render();
    });

    I.subscribe(() => {
      if (tuning) el.back.lastChild.textContent = SOUNDS.find(([id]) => id === tuning)[1];
      render();
      fit();
    });

    // Внешний интерфейс для превью и стекла: уровень дождя учитывает приглушение музыкой, surge передаёт динамический порыв.
    const rain = () => ({ level: (solo ? solo === 'rain' : playing && st.on.rain) ? st.levels.rain * duckNow() : 0, surge: output.surge() });
    const scapeApi = { engine: scapeEngine, worklet: output.worklet, graph, playing: () => playing, levels: levelsNow, tunes, rain, tune: (k) => (k ? openTune(k) : closeTune()) };
    render();


  return { api: scapeApi, widget: pill };
}
