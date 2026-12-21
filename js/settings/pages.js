import { THEMES } from '../appearance/palette.js';
import { createBackgroundPage } from './background.js';
import { profileTransferControls } from './profile-transfer.js';
import { createSupportPage } from './support.js';
import { taskStatusKey } from '../tasks/client.js';
// Содержание страниц настроек и предметные строки; состояние открытия и навигация принадлежат оболочке панели.
  export function createSettingsPages({ I, controls, closePanel, runtime: runtimeState, helper: mediaHelper, lyricsStatus: getLyricsStatus, settings: settingsState, hasTimeline, tint: themeTint, setLyricsShift, lyricsShift: getLyricsShift, flowSupported, choices: settingChoices, set: setSetting, prayer: prayerService, place: placeService, weather: weatherService, alarms: alarmService, water: waterTracker, timer: pomodoroTimer, taskClient, defaults, background, profileTransfer, restoreStatus, reveal, showSupportStatus }) {

    const tr = I.t, msg = I.message;
    const pct = (v) => I.number(v, { style: 'percent', maximumFractionDigits: 0 });
    const { h, syncers, sync, toggle, segmented, setting, slider, swatches, fontGrid, row, disclosure } = controls;
    function focusNote() {
      const n = h('p', 's-note');
      syncers.push(() => {
        const count = runtimeState.focus.split(/[;\n|]/).map((s) => s.trim()).filter(Boolean).length;
        n.textContent = count
          ? tr('tasks.listHint', { count: I.number(count) })
          : tr('tasks.emptyHint');
      });
      return n;
    }

    // Отображает доступность команд текущей медиасессии.
    function helperNote() {
      const n = h('p', 's-note s-status');
      syncers.push(() => {
        const ok = mediaHelper.available;
        n.classList.toggle('is-ok', ok);
        n.textContent = mediaHelper.demo
          ? msg('helper.demo')
          : ok
            ? msg('helper.connected')
            : msg('helper.missing');
      });
      return n;
    }

    function lyricsNote() {
      const n = h('p', 's-note s-status');
      syncers.push(() => {
        const st = getLyricsStatus();
        const off = settingsState.lyrics === 'off';
        n.classList.toggle('is-ok', !off && st === 'found' && hasTimeline());
        n.textContent = off
          ? msg('lyrics.source')
          : st === 'loading' ? msg('lyrics.loading')
            : st === 'found' ? (hasTimeline()
              ? msg('lyrics.found')
              : msg('lyrics.noTimeline'))
              : st === 'missing' ? msg('lyrics.missing')
                : st === 'unreachable' ? msg('lyrics.unreachable')
                : msg('lyrics.idle');
      });
      return n;
    }

    function paletteSource(label, getColors) {
      const samples = ['base', 'c0', 'c1', 'c2', 'c3'].map((key) => [key, h('span')]);
      const strip = h('div', 's-mix-samples', null, samples.map(([, sample]) => sample));
      const empty = h('span', 's-mix-empty', null, '—');
      syncers.push(() => {
        const colors = getColors();
        strip.hidden = !colors;
        empty.hidden = !!colors;
        if (!colors) return;
        samples.forEach(([key, sample]) => {
          const name = key === 'base' ? tr('tint.base') : key;
          sample.style.backgroundColor = colors[key];
          sample.title = `${name} · ${colors[key].toUpperCase()}`;
        });
      });
      return h('div', null, null, [h('span', null, null, label), strip, empty]);
    }

    function paletteGroup() {
      let tint;
      syncers.push(() => { tint = themeTint(); });
      const preset = row(msg('settings.palette'), swatches());
      const sources = h('div', 's-mix-sources', null, [
        paletteSource(msg('tint.palette'), () => THEMES[settingsState.theme]),
        paletteSource(msg('settings.albumTint'), () => tint.cover),
      ]);
      const follow = row(msg('settings.albumTint'), toggle('followAlbum'));
      const influence = slider('tintStrength', 0, 1, pct);
      const range = influence.querySelector('[role=slider]');
      const available = () => tint.status === 'active';
      const influenceRow = row(msg('settings.tintStrength'), influence, available);
      influenceRow.classList.add('s-mix-influence');
      const ends = h('div', 's-mix-ends', null, [
        h('span', null, null, msg('tint.paletteOnly')),
        h('span', null, null, msg('settings.albumTint')),
      ]);
      const note = h('p', 's-note s-mix-status', { id: 'palette-mix-status', role: 'status' });
      range.setAttribute('aria-describedby', note.id);
      const preview = h('div', 's-mix-preview', { 'aria-hidden': 'true' });
      const result = h('div', 's-mix-result', null, [msg('tint.result'), preview]);
      syncers.push(() => {
        const { base, c0, c1, c2, c3 } = tint.target;
        preview.style.backgroundImage = `linear-gradient(110deg, ${base}, ${c3}, ${c2}, ${c0}, ${c1})`;
        const key = available() && settingsState.tintStrength === 0 ? 'baseOnly' : tint.status;
        const reason = tr(`tint.${key}`);
        if (note.textContent !== reason) note.textContent = reason;
        range.setAttribute('aria-disabled', String(!available()));
      });
      return disclosure(msg('settings.interfaceColors'), [
        preset, sources, follow, influenceRow, ends, note, result,
      ], { 'data-group': 'interface-colors' });
    }

    // Значение параметра с отдельным сбросом к значению по умолчанию.
    function todayRow(label, value, reset) {
      const val = h('span', 's-today');
      const b = h('button', 's-mini', { type: 'button' }, msg('action.reset'));
      b.addEventListener('click', () => { reset(); sync(); });
      syncers.push(() => { val.textContent = value(); });
      return row(label, h('div', 's-inline', null, [val, b]));
    }

    const LEFT = 'M14.5 6.5 9 12l5.5 5.5', RIGHT = 'M9.5 6.5 15 12l-5.5 5.5';
    const MINUS = 'M6.5 12h11', PLUS = 'M12 6.5v11M6.5 12h11';
    function stepBtn(label, path, fn) {
      const b = h('button', 's-step', { type: 'button', 'aria-label': label });
      b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
      b.addEventListener('click', fn);
      return b;
    }

    // Управляет поправкой текста текущей песни, если кнопки размещены в настройках. Нажатие на значение сбрасывает поправку.
    function shiftRow() {
      const val = h('button', 's-today s-shift-val', { type: 'button' });
      val.addEventListener('click', () => setLyricsShift(0));
      const r = row(msg('lyrics.songTiming'), h('div', 's-inline s-stepper', null, [
        stepBtn(msg('lyrics.earlier'), LEFT, () => setLyricsShift(getLyricsShift() - 0.5)), val,
        stepBtn(msg('lyrics.later'), RIGHT, () => setLyricsShift(getLyricsShift() + 0.5)),
      ]));
      syncers.push(() => {
        const v = getLyricsShift();
        val.textContent = v === 0 ? tr('lyrics.onTime') : tr(v < 0 ? 'lyrics.shiftEarlier' : 'lyrics.shiftLater', { seconds: I.number(Math.abs(v)) });
        val.classList.toggle('is-shifted', v !== 0);
        r.classList.toggle('is-off', settingsState.lyricsTiming !== 'settings');
        r.classList.toggle('is-dim', settingsState.lyrics === 'off' || getLyricsStatus() !== 'found');
        r.inert = settingsState.lyrics === 'off' || getLyricsStatus() !== 'found';
        r.setAttribute('aria-disabled', String(r.inert));
      });
      return r;
    }

    const OZ = 29.5735;
    const fmtVol = (ml) => (settingsState.waterUnit === 'oz'
      ? tr('units.ounces', { value: I.number(Math.round(ml / OZ)) })
      : ml >= 1000 ? tr('units.litres', { value: I.number(ml / 1000, { maximumFractionDigits: 2 }) }) : tr('units.ml', { value: I.number(Math.round(ml)) }));
    const fmtMin = (v) => tr('units.minutes', { count: I.number(Math.round(v)) });
    const fmtX = (v) => (v === 0 ? tr('position.centre') : tr(v < 0 ? 'position.left' : 'position.right', { value: I.number(Math.round(Math.abs(v) * 100)) }));
    const fmtY = (v) => (v === 0 ? tr('position.middle') : tr(v < 0 ? 'position.up' : 'position.down', { value: I.number(Math.round(Math.abs(v) * 100)) }));
    const fmtHour = (v) => `${String(Math.round(v) % 24).padStart(2, '0')}:00`;

    function flowNote() {
      const n = h('p', 's-note');
      syncers.push(() => {
        const ok = flowSupported();
        n.textContent = ok
          ? msg('note.cursor')
          : msg('note.cursorUnsupported');
      });
      return n;
    }

    // Настройки молитв

    // Перебирает длинный список вариантов по одному шагу.
    function cycler(key, label) {
      const list = settingChoices[key];
      const go = (d) => setSetting(key, list[(list.indexOf(settingsState[key]) + d + list.length) % list.length]);
      const val = h('span', 's-today s-cycle-val');
      syncers.push(() => { val.textContent = label(settingsState[key]); });
      return h('div', 's-inline s-stepper', null, [stepBtn(msg('action.previous'), LEFT, () => go(-1)), val, stepBtn(msg('action.next'), RIGHT, () => go(1))]);
    }

    // Меняет целое значение; нажатие на изменённое значение возвращает его к нулю.
    function nudger(key, fmt) {
      const val = h('button', 's-today s-shift-val', { type: 'button' });
      val.addEventListener('click', () => setSetting(key, 0));
      syncers.push(() => {
        val.textContent = fmt(settingsState[key]);
        val.classList.toggle('is-shifted', settingsState[key] !== 0);
      });
      return h('div', 's-inline s-stepper', null, [
        stepBtn(msg('action.earlier'), MINUS, () => setSetting(key, settingsState[key] - 1)), val, stepBtn(msg('action.later'), PLUS, () => setSetting(key, settingsState[key] + 1)),
      ]);
    }

    // Показывает общее место погоды/молитв и состояние его определения.
    function placeNote(kind) {
      const n = h('p', 's-note s-status');
      syncers.push(() => {
        const st = kind === 'prayer' && prayerService ? prayerService.status() : placeService.status();
        const q = placeService.query(), pl = placeService.get();
        const where = pl.name ? `${pl.name}${pl.country ? `, ${pl.country}` : ''}` : msg('place.coordinates');
        let ok = st === 'ok', text;
        if (st === 'ok' && kind === 'prayer') {
          text = tr(pl.name ? 'place.prayerNamed' : 'place.prayerCoordinates', { where, lat: I.number(pl.lat, {maximumFractionDigits: 2}), lng: I.number(pl.lng, {maximumFractionDigits: 2}) });
        } else if (st === 'ok') {
          const w = weatherService ? weatherService.status() : 'loading';
          ok = w === 'ok';
          text = w === 'ok' ? tr('place.weatherReady', { where, summary: weatherService.summary(), ago: weatherService.updateAge() })
            : tr(w === 'failed' ? 'place.weatherFailed' : 'place.weatherLoading', { where });
        } else {
          text = st === 'looking' ? tr('place.lookup', { query: q })
            : st === 'notfound' ? tr('place.notFound', { query: q })
              : st === 'offline' ? tr('place.offline', { query: q })
                : st === 'polar' ? msg('place.polar')
                  : msg('place.setCity');
        }
        n.classList.toggle('is-ok', ok);
        n.textContent = text;
      });
      return n;
    }

    const PRAYERS = [['fajr', msg('prayer.fajr'), 'prayerAdjFajr'], ['dhuhr', msg('prayer.dhuhr'), 'prayerAdjDhuhr'], ['asr', msg('prayer.asr'), 'prayerAdjAsr'],
      ['maghrib', msg('prayer.maghrib'), 'prayerAdjMaghrib'], ['isha', msg('prayer.isha'), 'prayerAdjIsha']];
    const methodLabel = (v) => {
      return v === 'auto' ? tr('prayer.autoMethod', { method: prayerService ? tr('prayer.method.' + prayerService.method().method) : '' }) : tr('prayer.method.' + v);
    };
    const fmtAdj = (id) => (v) => {
      const t = prayerService ? prayerService.timeOf(id) : '—';
      return v ? `${t} (${v > 0 ? '+' : '−'}${Math.abs(v)})` : t;
    };

    function qadaRow() {
      const val = h('span', 's-today s-shift-val');
      const change = (d) => { prayerService.setQada(prayerService.qada() + d); sync(); };
      syncers.push(() => {
        const n = prayerService ? prayerService.qada() : 0;
        val.textContent = tr('count.prayers', { count: n });
      });
      return row(msg('prayer.makeUp'), h('div', 's-inline s-stepper', null, [stepBtn(msg('action.oneFewer'), MINUS, () => change(-1)), val, stepBtn(msg('action.oneMore'), PLUS, () => change(1))]));
    }

    // Очистка записей требует повторного подтверждения.
    function recordRow() {
      const val = h('span', 's-today');
      const b = h('button', 's-mini', { type: 'button' }, msg('action.reset'));
      let armed = 0;
      b.addEventListener('click', () => {
        if (armed) {
          clearTimeout(armed);
          armed = 0;
          b.textContent = msg('action.reset');
          prayerService.resetRecord();
          sync();
          return;
        }
        b.textContent = msg('action.confirmAgain');
        armed = setTimeout(() => { armed = 0; b.textContent = msg('action.reset'); }, 3000);
      });
      syncers.push(() => {
        b.textContent = tr(armed ? 'action.confirmAgain' : 'action.reset');
        const n = prayerService.streak(), best = prayerService.best();
        const streak = tr('count.days', { count: n });
        val.textContent = best > n ? tr('prayer.best', { streak, best: I.number(best) }) : streak;
      });
      return row(msg('prayer.streak'), h('div', 's-inline', null, [val, b]));
    }

    // Настройки будильников

    // Строка будильника объединяет время, дни, включение и удаление. Добавление и изменение времени используют общий циферблат.
    function alarmList() {
      const box = h('div', 's-alarms');
      let sig = '';
      const openDial = (id) => {
        closePanel();
        alarmService.open('alarm', id);
      };
      syncers.push(() => {
        const list = alarmService.list();
        const s = list.map((a) => `${a.id}|${a.h}|${a.m}|${a.days}|${a.on}`).join() + settingsState.clock24 + I.language;
        if (s === sig) return;
        sig = s;
        box.textContent = '';
        for (const a of list) {
          const time = h('button', 's-alarm-time', { type: 'button', 'aria-label': msg('alarm.changeTime') }, alarmService.fmt(a));
          time.addEventListener('click', () => openDial(a.id));
          const days = h('div', 's-alarm-days', null, [1, 2, 3, 4, 5, 6, 0].map((d) => {
            const date = new Date(2023, 0, 1 + d);
            const b = h('button', `s-day${a.days.includes(d) ? ' is-on' : ''}`, { type: 'button', 'aria-label': I.date(date, { weekday: 'long' }) }, I.date(date, { weekday: 'narrow' }));
            b.addEventListener('click', () => alarmService.setDays(a.id, a.days.includes(d) ? a.days.filter((x) => x !== d) : [...a.days, d]));
            return b;
          }));
          const sw = h('button', 'tg', { type: 'button', role: 'switch', 'aria-checked': String(a.on), 'aria-label': msg('alarm.toggle', { time: alarmService.fmt(a) }) }, h('span', 'tg-knob'));
          sw.addEventListener('click', () => alarmService.setOn(a.id, !a.on));
          const del = h('button', 's-alarm-del', { type: 'button', 'aria-label': msg('alarm.remove') });
          del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
          del.addEventListener('click', () => alarmService.remove(a.id));
          box.append(h('div', `s-alarm${a.on ? '' : ' is-dim'}`, null, [time, days, sw, del]));
        }
        const add = h('button', 's-mini', { type: 'button' }, msg('alarm.add'));
        add.disabled = list.length >= alarmService.max;
        add.addEventListener('click', () => openDial(0));
        const say = list.length >= alarmService.max ? tr('alarm.limit', { count: alarmService.max })
          : list.length ? msg('alarm.onceHint') : msg('alarm.empty');
        box.append(h('div', 's-alarm-foot', null, [h('span', null, null, say), add]));
      });
      return box;
    }

    // Страницы настроек

    // Карточка подключения показывает отдельно состояние данных и ошибку открытия редактора; чтение README не запускает установку.
    function tasksSetup() {
      const status = h('p', 's-note', { role: 'status' });
      const open = h('button', 's-mini', { type: 'button' }, msg('tasks.openEditor'));
      const retry = h('button', 's-mini', { type: 'button' }, msg('tasks.retry'));
      open.addEventListener('click', () => taskClient.launchEditor().catch(() => {}));
      retry.addEventListener('click', () => taskClient.refresh());
      const update = () => {
        const state = taskClient.state;
        status.textContent = tr('tasks.' + taskStatusKey(taskClient));
        open.disabled = !taskClient.openEditorOffline && state.status !== 'ready';
        open.hidden = retry.hidden = taskClient.available === false;
      };
      syncers.push(update);
      taskClient.subscribe(update);
      const help = h('a', 's-mini', { href: 'README.md', target: '_blank', rel: 'noopener' }, msg('tasks.readSetup'));
      return h('div', 's-block', null, [status, h('p', 's-note', null, msg('tasks.setup')), h('div', 'tp-actions', null, [open, retry, help])]);
    }

    let support;
    const PAGES = [
      ['look', msg('tabs.look'), () => [
        row(msg('settings.language'), segmented(I.languages(), () => I.language, (code) => I.setLanguage(code), 's-languages')),
        row(msg('settings.uiSize'), slider('uiScale', 0.7, 1.3, pct)),
        h('p', 's-note', null, msg('note.uiSizeBounds')),
        paletteGroup(),
        row(msg('settings.grain'), slider('grain', 0, 1, pct)),
        row(msg('settings.musicGlow'), slider('audioGlow', 0, 1, pct)),
        h('p', 's-note', null, msg('note.musicGlow')),
        row(msg('settings.cardShadow'), slider('cardShadow', 0, 1.5, pct)),
        row(msg('settings.cardColors'), toggle('cardColors')),
        h('p', 's-note', null, msg('note.cardColors')),
        row(msg('background.glassUi'), setting('glassUi', [['auto', msg('option.auto')], ['on', msg('background.glassUiOn')], ['off', msg('option.off')]])),
        h('p', 's-note', null, msg('background.glassUiHint')),
        row(msg('settings.quality'), setting('quality', [['low', msg('option.low')], ['balanced', msg('option.balanced')], ['high', msg('option.high')]])),
        ...profileTransferControls({ I, controls, profileTransfer, restoreStatus }),
      ]],
      ['background', msg('tabs.background'), createBackgroundPage({ I, controls, settings: settingsState, set: setSetting, defaults, background, reveal })],
      ['type', msg('tabs.type'), () => [
        h('div', 's-block', null, fontGrid()),
      ]],
      ['clock', msg('tabs.clock'), () => [
        row(msg('tabs.clock'), toggle('showClock')),
        row(msg('settings.format'), setting('clock24', [[true, msg('option.hour24')], [false, msg('option.hour12')]]), (s) => s.showClock),
        row(msg('settings.seconds'), setting('seconds', [['off', msg('option.off')], ['small', msg('option.small')], ['full', msg('option.full')]]), (s) => s.showClock),
        row(msg('clock.weightLabel'), setting('clockWeight', ['thin','light','regular','medium','bold'].map(value => [value, msg('fontWeight.' + value)]), 'seg-clock-weight'), (s) => s.showClock),
        row(msg('settings.clockSize'), slider('clockScale', 0.6, 1.4, pct)),
        row(msg('settings.clockBlend'), slider('clockBlend', 0, 1, pct), (s) => s.showClock || s.showDate),
        row(msg('settings.date'), toggle('showDate')),
        h('div', 's-section', null, msg('settings.position')),
        row(msg('settings.horizontal'), slider('clockX', -1, 1, fmtX, 0.01, true)),
        row(msg('settings.vertical'), slider('clockY', -1, 1, fmtY, 0.01, true)),
      ]],
      ['notes', msg('tasks.label'), () => [
        row(msg('tasks.label'), toggle('notes')),
        tasksSetup(),
        row(msg('settings.todayTasks'), toggle('showFocus')),
        row(msg('settings.celebrate'), toggle('celebrate'), (s) => s.showFocus),
        row(msg('settings.taskSound'), toggle('taskSound'), (s) => s.showFocus),
        focusNote(),
      ]],
      ['alarms', msg('tabs.alarms'), () => [
        row(msg('settings.clockTap'), toggle('clockTap')),
        row(msg('settings.timerSound'), setting('timerSound', [['glint', msg('preset.glint')], ['beacon', msg('preset.beacon')], ['dewdrop', msg('preset.dewdrop')], ['bamboo', msg('preset.bamboo')], ['off', msg('option.off')]], 'seg-tight')),
        row(msg('settings.alarmSound'), setting('alarmSound', [['horizon', msg('preset.horizon')], ['silk', msg('preset.silk')], ['rise', msg('preset.rise')], ['harbor', msg('preset.harbor')], ['off', msg('option.off')]], 'seg-tight')),
        row(msg('settings.snooze'), setting('snoozeMin', [[5, msg('option.fiveMin')], [9, msg('option.nineMin')], [10, msg('option.tenMin')]])),
        h('div', 's-section', null, msg('tabs.alarms')),
        alarmList(),
      ]],
      ['weather', msg('tabs.weather'), () => {
        const on = (s) => s.weather;
        return [
          row(msg('tabs.weather'), toggle('weather')),
          placeNote('weather'),
          row(msg('settings.position'), setting('weatherPos', [['beside', msg('option.weatherBeside')], ['above', msg('option.weatherAbove')]]), on),
          row(msg('settings.units'), setting('weatherUnit', [['auto', msg('option.auto')], ['c', '°C'], ['f', '°F']]), on),
          row(msg('settings.weatherMood'), toggle('weatherMood'), on),
        ];
      }],
      ['music', msg('tabs.music'), () => {
        const compact = (s) => s.showPill && s.pillStyle === 'compact';
        return [
          row(msg('settings.nowPlaying'), toggle('showPill')),
          row(msg('settings.style'), setting('pillStyle', [['compact', msg('option.compact')], ['expanded', msg('option.expanded')]]), (s) => s.showPill),
          row(msg('settings.hoverExpand'), toggle('hoverExpand'), compact),
          row(msg('settings.announce'), toggle('announce'), compact),
          row(msg('settings.visualizer'), toggle('visualizer'), (s) => s.showPill),
          row(msg('settings.playbackButtons'), toggle('showControls'), (s) => s.showPill),
          helperNote(),
          h('div', 's-section', null, msg('settings.lyrics')),
          row(msg('settings.showLyrics'), setting('lyrics', [['stage', msg('option.screen')], ['card', msg('option.card')], ['off', msg('option.off')]])),
          row(msg('settings.size'), slider('lyricsSize', 0.6, 1.6, pct), (s) => s.lyrics !== 'off'),
          row(msg('settings.weight'), setting('lyricsWeight', ['light','regular','medium','bold'].map(value => [value, msg('fontWeight.' + value)])), (s) => s.lyrics !== 'off'),
          row(msg('settings.brightness'), slider('lyricsBright', 0.3, 1, pct), (s) => s.lyrics !== 'off'),
          row(msg('settings.lyricsTiming'), setting('lyricsTiming', [['hover', msg('option.onLyrics')], ['settings', msg('option.inSettings')]]), (s) => s.lyrics !== 'off'),
          shiftRow(),
          lyricsNote(),
        ];
      }],
      ['hydrate', msg('tabs.hydrate'), () => {
        const on = (s) => s.hydrate;
        const remind = (s) => s.hydrate && s.waterRemind;
        return [
          row(msg('settings.waterPill'), toggle('hydrate')),
          row(msg('settings.dailyGoal'), slider('waterGoal', 1000, 5000, fmtVol, 250), on),
          row(msg('settings.cupSize'), slider('cupSize', 100, 1000, fmtVol, 50), on),
          row(msg('settings.units'), setting('waterUnit', [['ml', msg('option.litres')], ['oz', msg('option.ounces')]]), on),
          row(msg('settings.reminders'), toggle('waterRemind'), on),
          row(msg('settings.remindEvery'), slider('remindEvery', 15, 180, fmtMin, 15), remind),
          row(msg('settings.activeFrom'), slider('activeFrom', 0, 23, fmtHour, 1), remind),
          row(msg('settings.activeUntil'), slider('activeTo', 1, 24, fmtHour, 1), remind),
          row(msg('settings.chime'), toggle('waterChime'), remind),
          todayRow(msg('settings.today'), () => (waterTracker ? fmtVol(waterTracker.today()) : '—'), () => waterTracker && waterTracker.resetToday()),
        ];
      }],
      ['timer', msg('tabs.timer'), () => {
        const on = (s) => s.pomo;
        return [
          row(msg('settings.pomodoroPill'), toggle('pomo')),
          row(msg('settings.focus'), slider('focusMin', 5, 90, fmtMin, 5), on),
          row(msg('settings.shortBreak'), slider('shortMin', 1, 30, fmtMin, 1), on),
          row(msg('settings.longBreak'), slider('longMin', 5, 60, fmtMin, 5), on),
          row(msg('settings.longEvery'), slider('longEvery', 2, 8, (v) => tr('count.sessions', { count: Math.round(v) }), 1), on),
          row(msg('settings.autoBreaks'), toggle('autoBreaks'), on),
          row(msg('settings.autoFocus'), toggle('autoFocus'), on),
          row(msg('settings.dailyGoal'), slider('pomoGoal', 1, 16, (v) => tr('count.sessions', { count: Math.round(v) }), 1), on),
          row(msg('settings.chime'), toggle('pomoChime'), on),
          todayRow(msg('settings.doneToday'), () => (pomodoroTimer ? tr('count.sessions', { count: pomodoroTimer.today() }) : '—'), () => pomodoroTimer && pomodoroTimer.resetToday()),
        ];
      }],
      ['effects', msg('tabs.effects'), () => {
        const on = (s) => s.sounds && s.soundFx;
        const glass = (s) => on(s) && s.rainGlass;
        return [
          h('p', 's-note s-note-top', null, msg('note.effects')),
          row(msg('settings.screenEffects'), toggle('soundFx'), (s) => s.sounds),
          h('div', 's-section', null, msg('settings.glassRain')),
          row(msg('settings.glassDrops'), toggle('rainGlass'), on),
          row(msg('settings.amount'), slider('glassAmount', 0.25, 2, pct, 0.05), glass),
          row(msg('settings.intensity'), slider('glassLook', 0, 2, pct, 0.05), glass),
          h('p', 's-note', null, msg('note.rain')),
          h('div', 's-section', null, msg('settings.soundscapes')),
          row(msg('settings.soundscapesPill'), toggle('sounds')),
          row(msg('settings.whileMusic'), setting('soundDuck', [['quiet', msg('option.quieter')], ['pause', msg('option.pause')], ['keep', msg('option.keep')]]), (s) => s.sounds),
          h('p', 's-note', null, msg('note.soundscapes')),
        ];
      }],
      ['prayer', msg('tabs.prayer'), () => {
        const on = (s) => s.prayer;
        const tight = (r) => { r.classList.add('s-tight'); return r; };
        return [
          row(msg('settings.prayerTimes'), toggle('prayer')),
          placeNote('prayer'),
          row(msg('settings.method'), cycler('prayerMethod', methodLabel), on),
          row(msg('prayer.asr'), setting('prayerAsr', [['auto', msg('option.auto')], ['standard', msg('option.standard')], ['hanafi', msg('option.hanafi')]]), on),
          row(msg('settings.ishaEnds'), setting('prayerIsha', [['fajr', msg('option.atFajr')], ['midnight', msg('option.atMidnight')]]), on),
          h('div', 's-section', null, msg('settings.reminders')),
          row(msg('settings.prayerBegins'), toggle('prayerStart'), on),
          row(msg('settings.beforeEnd'), slider('prayerBefore', 0, 45, (v) => (v ? fmtMin(v) : tr('option.off')), 5), on),
          row(msg('settings.sound'), setting('prayerSound', [['glint', msg('preset.glint')], ['beacon', msg('preset.beacon')], ['dewdrop', msg('preset.dewdrop')], ['bamboo', msg('preset.bamboo')], ['off', msg('option.off')]], 'seg-tight'), on),
          h('div', 's-section', null, msg('settings.mosqueOffset')),
          ...PRAYERS.map(([id, label, key]) => tight(row(label, nudger(key, fmtAdj(id)), on))),
          tight(row(msg('settings.hijri'), nudger('hijriAdj', () => (prayerService ? prayerService.hijri() : '')), on)),
          h('div', 's-section', null, msg('settings.record')),
          recordRow(),
          qadaRow(),
        ];
      }],
      ['cursor', msg('tabs.cursor'), () => {
        const on = (s) => s.water;
        return [
          row(msg('settings.parallax'), toggle('parallax')),
          row(msg('settings.cursorLight'), toggle('water')),
          row(msg('settings.push'), slider('waterStrength', 0, 1, pct), on),
          row(msg('settings.glow'), slider('waterShine', 0, 1, pct), on),
          row(msg('settings.size'), slider('waterSize', 0, 1, pct), on),
          row(msg('settings.linger'), slider('waterDecay', 0, 1, pct), on),
          row(msg('settings.clickBloom'), toggle('waterClick'), on),
          flowNote(),
        ];
      }],
      ['support', msg('tabs.support'), () => {
        support = createSupportPage({ I, h, showStatus: showSupportStatus });
        return support.children;
      }],
    ];

    return { pages: PAGES, LEFT, RIGHT, updateSupport: (snapshot, enabled) => support.update(snapshot, enabled) };
}
