import { clamp, smooth } from '../core/math.js';
// Lyrics владеют запросами, кэшем, строками и поправкой; устаревшие ответы отсекаются, геометрия карточки и часов читается через callbacks.
  export function createLyrics({ settings, I, Spring, units, shot, player, typography, getCard, invalidateCard, clockX, getBottomRowHeight, emit }) {
    const $ = (id) => document.getElementById(id);
    const root = document.documentElement;

    const tr = I.t;
    function mk(tag, cls, text) {
      const e = document.createElement(tag);
      e.className = cls;
      if (text?.i18nKey) I.bind(e, 'textContent', text);
      else if (text != null) e.textContent = text;
      return e;
    }

    const { state: media, currentPosition, trackKey } = player;
    const { BANGLA, BANGLA_CSS, addFontCSS, markBangla } = typography;
    // Синхронный текст LRCLIB кэшируется по треку и показывается только при наличии временных меток и позиции плеера. Старый ответ не должен менять новый трек.

    const LRCLIB = 'https://lrclib.net/api';
    const LYRIC_CACHE = 'dod.lyrics.v1';
    const LYRIC_LEAD = 0.25;  // Визуальный переход начинается немного раньше метки, чтобы завершаться ближе к началу строки.

    const lyr = {
      stage: $('lyricsStage'), box: $('lyrics'),
      lines: [], key: '', shiftKey: '', request: null, status: 'idle',
      index: -2, past: null, cur: null, next: null, blockH: 0,
      base: new Spring(0, 1, 0.6), baseSet: false, lastY: -1, focusBase: 0, focusAt: -1e9,
      lift: new Spring(0, 1, 1.1), liftPx: -1,
      shown: false, demo: null, noHeader: false, lastError: '',
    };

    const lyricsVisible = () => settings.lyrics !== 'off' && lyr.status === 'found' && media.duration > 0
      && media.enabled && !!media.title && media.state !== 'stopped';
    function lyricsInCard() { return settings.lyrics === 'card' && lyricsVisible(); }

    function parseLRC(text) {
      let offset = 0;
      const out = [];
      for (const raw of String(text).split(/\r?\n/)) {
        const off = /^\[offset:\s*([+-]?\d+)\]/i.exec(raw);
        if (off) { offset = Number(off[1]) / 1000; continue; }
        const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
        if (!stamps.length) continue;
        const words = raw.replace(/\[[^\]]*\]/g, '').trim();
        for (const m of stamps) out.push({ t: Number(m[1]) * 60 + Number(m[2].replace(':', '.')) - offset, text: words });
      }
      return out.sort((a, b) => a.t - b.t);
    }

    // Убирает распространённые добавки из названия и исполнителя перед поиском, не меняя отображаемые пользовательские данные.
    const cleanTitle = (t) => t
      .replace(/\s*[([](official|lyrics?|audio|video|visuali[sz]er|hd|hq|4k|explicit|clean|remaster(ed)?|live)\b[^)\]]*[)\]]/gi, '')
      .replace(/\s*[([]?\s*\b(feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]?/gi, '')
      .replace(/\s+-\s+(\d{4}\s+)?remaster(ed)?.*$/i, '')
      .trim();
    const cleanArtist = (a) => a.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '')
      .split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?)\s*/i)[0].trim();

    let lyricRetryAt = 0;
    // Выполняет один запрос с ограниченным ожиданием; Retry-After блокирует последующие обращения между песнями. Ошибки сервиса не считаются отсутствием текста.
    async function lrclib(path, query, signal) {
      signal.throwIfAborted();
      if (Date.now() < lyricRetryAt) throw new Error('lyrics retry later');
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 7000);
      try {
        const r = await fetch(`${LRCLIB}/${path}?${new URLSearchParams(query)}`, {
          signal: AbortSignal.any([signal, ac.signal]),
          headers: lyr.noHeader ? {} : { 'Lrclib-Client': 'Day on Display wallpaper' },
        });
        signal.throwIfAborted();
        if (r.status === 404) return path === 'search' ? [] : null;
        if (r.status === 429 || r.status === 503) {
          const after = r.headers.get('Retry-After');
          const seconds = after && Number(after);
          const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Math.max(1000, Date.parse(after) - Date.now() || 60000);
          lyricRetryAt = Date.now() + wait * (1 + Math.random() * 0.3);
          throw new Error(`lyrics ${r.status}`);
        }
        if (!r.ok) throw new Error(String(r.status));
        return await r.json();
      } catch (err) {
        // После TypeError один раз повторяем запрос без идентифицирующего заголовка.
        if (!signal.aborted && !lyr.noHeader && err.name === 'TypeError') {
          lyr.noHeader = true;
          return lrclib(path, query, signal);
        }
        throw err;
      } finally {
        clearTimeout(t);
      }
    }

    // Из подходящих синхронных записей выбирает ближайшую по длительности. Слишком отличающаяся версия не используется.
    function pickSynced(list, dur) {
      if (!Array.isArray(list)) throw new Error('lyrics response');
      const synced = list.filter((x) => x && typeof x.syncedLyrics === 'string' && x.syncedLyrics && !x.instrumental && (!(dur > 0) || Number.isFinite(x.duration)));
      if (!synced.length) return null;
      if (dur > 0) synced.sort((a, b) => Math.abs(a.duration - dur) - Math.abs(b.duration - dur));
      if (dur > 0 && Math.abs(synced[0].duration - dur) > 6) return null;
      return synced[0].syncedLyrics;
    }

    // Поиск использует снимок трека: точное сопоставление сменяется нормализованным поиском без чтения изменившегося media после await.
    async function findLyrics(track, signal) {
      const dur = track.duration;
      if (dur >= 1 && dur <= 3600 && track.album && track.artist) {
        const exact = await lrclib('get', {
          track_name: track.title, artist_name: track.artist, album_name: track.album, duration: Math.round(dur),
        }, signal);
        if (exact && exact.instrumental) return null;
        if (exact && typeof exact.syncedLyrics === 'string' && exact.syncedLyrics) return exact.syncedLyrics;
      }
      const tries = [[cleanTitle(track.title), cleanArtist(track.artist)]];
      const dash = /^(.+?)\s+[-–—]\s+(.+)$/.exec(cleanTitle(track.title));
      if (dash) tries.push([cleanTitle(dash[2]), cleanArtist(dash[1])]);
      for (const [title, artist] of tries) {
        if (!title) continue;
        const list = await lrclib('search', artist ? { track_name: title, artist_name: artist } : { q: title }, signal);
        const lrc = pickSynced(list, dur);
        if (lrc) return lrc;
      }
      return null;
    }

    function cacheRead(key) {
      try {
        const e = JSON.parse(localStorage.getItem(LYRIC_CACHE) || '{}')[key];
        if (!e || !Number.isFinite(e.at) || (e.lrc !== null && typeof e.lrc !== 'string')) return undefined;
        // Старые soft-записи означали ошибку сервиса, а не отсутствие текста: проверяем заново.
        if (e.lrc === null && e.soft) return undefined;
        // Подтверждённое отсутствие текста повторно проверяется через сутки.
        if (e.lrc === null && Date.now() - e.at > 864e5) return undefined;
        return e.lrc;
      } catch (err) {
        return undefined;
      }
    }

    function cacheWrite(key, lrc) {
      try {
        let c = JSON.parse(localStorage.getItem(LYRIC_CACHE) || '{}');
        if (!c || typeof c !== 'object' || Array.isArray(c)) c = {};
        c[key] = { at: Date.now(), lrc };
        const keys = Object.keys(c);
        if (keys.length > 80) keys.sort((a, b) => (c[a]?.at || 0) - (c[b]?.at || 0)).slice(0, keys.length - 80).forEach((k) => delete c[k]);
        localStorage.setItem(LYRIC_CACHE, JSON.stringify(c));
      } catch (err) { }
    }

    function setLyrics(lines, status) {
      lyr.lines = lines;
      lyr.status = status;
      lyr.index = -2;
      invalidateCard();
      emit('lyrics');
    }

    // В поиске участвуют альбом и длительность. Ручная поправка остаётся на прежнем ключе песни.
    const lookupKey = () => JSON.stringify([media.artist, media.title, media.album || '', media.duration || 0]);
    async function loadLyrics(force) {
      const key = lookupKey();
      if (!force && key === lyr.key) return;
      lyr.key = key;
      lyr.request?.abort();
      lyr.request = null;
      lyr.shiftKey = trackKey();
      shift.off = shiftRead(lyr.shiftKey);
      renderShift(false);
      lyr.lastError = '';
      if (settings.lyrics === 'off' || !media.title) {
        setLyrics([], 'idle');
        return;
      }
      setLyrics([], 'loading');
      let lrc = lyr.demo ? lyr.demo(media.title) : cacheRead(key);
      if (lrc === undefined) {
        const request = lyr.request = new AbortController();
        const source = player.desktopTrackToken();
        const checkRequest = () => {
          if (request.signal.aborted) return false;
          if (settings.lyrics !== 'off' && source === player.desktopTrackToken() && key === lookupKey()) return true;
          // Плеер уже сменил трек, но мог ещё не вызвать syncTrack. При возврате нужен новый поиск.
          lyr.key = '';
          lyr.request = null;
          return false;
        };
        await new Promise((r) => setTimeout(r, 700));
        if (!checkRequest()) return;
        try {
          lrc = await findLyrics({ ...media }, request.signal);
          if (!checkRequest()) return;
          cacheWrite(key, lrc);
        } catch (err) {
          // При отказе сети не записываем отрицательный кэш и не уничтожаем состояние более нового трека.
          if (checkRequest()) {
            lyr.lastError = String(err && err.message || err);
            setLyrics([], 'unreachable');
          }
          return;
        }
      }
      const lines = lrc ? parseLRC(lrc) : [];
      if (lines.some((l) => BANGLA.test(l.text))) addFontCSS(BANGLA_CSS);
      setLyrics(lines, lines.length ? 'found' : 'missing');
    }

    // Анимация строки переносит следующую строку в текущее положение, а предыдущую выводит вверх. Узлы переиспользуются для плавной смены.

    const lineText = (i) => (i >= 0 && i < lyr.lines.length ? lyr.lines[i].text : null);

    function mkLine(text) {
      const el = mk('div', 'ly-line');
      if (text) {
        el.textContent = text;
        markBangla(el, text);
      } else {
        el.classList.add('ly-break');
        el._dots = [mk('i', ''), mk('i', ''), mk('i', '')];
        el._group = mk('span', 'ly-dots');
        el._group.append(...el._dots);
        el.append(el._group);
      }
      el._fresh = true;
      lyr.box.appendChild(el);
      return el;
    }

    function retire(el, ms) {
      if (!el) return;
      el.classList.remove('is-current');
      el.style.opacity = '0';
      el.style.filter = 'blur(6px)';
      setTimeout(() => el.remove(), ms || 900);
    }

    function setRole(el, y, scale, opacity, blur, current) {
      const apply = () => {
        el.style.transform = `translateY(${y.toFixed(1)}px) scale(${scale})`;
        el.style.opacity = String(opacity);
        el.style.filter = blur ? `blur(${blur}px)` : 'none';
      };
      if (el._fresh) {
        el._fresh = false;
        el.style.transition = 'none';
        el.style.transform = `translateY(${(y + 18 * units.k).toFixed(1)}px) scale(${scale * 0.96})`;
        el.style.opacity = '0';
        el.style.filter = 'blur(6px)';
        void el.offsetWidth;
        el.style.transition = '';
      }
      apply();
      el.classList.toggle('is-current', !!current);
    }

    function layoutLines() {
      const inCard = settings.lyrics === 'card';
      const S = inCard ? 0.84 : 0.7;
      const gap = (inCard ? 5 : 12) * units.k * settings.lyricsSize;
      const hN = lyr.next ? lyr.next.offsetHeight * S : 0;
      const hC = lyr.cur ? lyr.cur.offsetHeight : 0;
      const yCur = hN ? -(hN + gap) : 0;
      const B = settings.lyricsBright;
      if (lyr.next) setRole(lyr.next, 0, S, +(B * 0.45).toFixed(3), 0, false);
      if (lyr.cur) setRole(lyr.cur, yCur, 1, B, 0, true);
      if (lyr.past) setRole(lyr.past, yCur - hC - gap, 0.92, 0, 6, false);
      lyr.blockH = hC + (hN ? gap + hN : 0);
    }

    function showLine(idx) {
      const sequential = lyr.index !== -2 && idx === lyr.index + 1 && lyr.next;
      lyr.index = idx;
      const nextText = lineText(idx + 1);
      if (sequential) {
        retire(lyr.past);
        lyr.past = lyr.cur;
        lyr.cur = lyr.next;
        lyr.next = nextText != null ? mkLine(nextText) : null;
      } else {
        [lyr.past, lyr.cur, lyr.next].forEach((el) => retire(el, 700));
        lyr.past = null;
        lyr.cur = mkLine(idx >= 0 ? lineText(idx) : '');
        lyr.next = nextText != null ? mkLine(nextText) : null;
      }
      layoutLines();
    }

    // В паузе между строками три точки отсчитывают оставшийся интервал. Если следующей строки нет, остаётся только спокойная пульсация.
    function countdown(el, pos) {
      const i = lyr.index, next = lyr.lines[i + 1];
      const t0 = i >= 0 ? lyr.lines[i].t : 0;
      const p = next ? clamp((pos - t0) / Math.max(0.5, next.t - t0), 0, 1) : 0;
      const swell = next ? 0.2 * smooth(0.7, 0.05, next.t - pos) : 0;
      const breathe = media.state === 'playing' && !shot ? 0.05 * Math.sin((performance.now() / 1000) * Math.PI * 2 / 2.6) : 0;
      const f = el._dots.map((d, j) => smooth(j / 3, (j + 1) / 3, p).toFixed(3));
      const sig = `${f.join()}|${(swell + breathe).toFixed(4)}`;
      if (sig === el._sig) return;
      el._sig = sig;
      el._dots.forEach((d, j) => d.style.setProperty('--f', f[j]));
      el._group.style.transform = `scale(${(1 + swell + breathe * (1 - swell * 5)).toFixed(4)})`;
    }

    function clearLines() {
      [lyr.past, lyr.cur, lyr.next].forEach((el) => retire(el, 700));
      lyr.past = lyr.cur = lyr.next = null;
      lyr.blockH = 0;
    }

    // Загрузка шрифта может изменить высоту уже показанного текста; измерения нужно обновить.
    document.fonts.addEventListener('loadingdone', () => { if (lyr.cur) layoutLines(); });

    // Поправка синхронизации хранится отдельно по песне. Кнопки с шагом полсекунды доступны возле текста либо в настройках; сброс возвращает нулевое смещение.
    const LYRIC_SHIFT = 'dod.lyrics.shift.v1';
    const shift = { el: $('lyNudge'), val: $('lyNudgeVal'), off: 0, on: false, over: false, t: 0 };

    function shiftRead(key) {
      try {
        const e = JSON.parse(localStorage.getItem(LYRIC_SHIFT) || '{}')[key];
        return e ? Number(e.off) || 0 : 0;
      } catch (err) {
        return 0;
      }
    }

    function shiftWrite(key, off) {
      try {
        const c = JSON.parse(localStorage.getItem(LYRIC_SHIFT) || '{}');
        if (off) c[key] = { off, at: Date.now() };
        else delete c[key];
        const keys = Object.keys(c);
        if (keys.length > 200) keys.sort((a, b) => c[a].at - c[b].at).slice(0, keys.length - 200).forEach((k) => delete c[k]);
        localStorage.setItem(LYRIC_SHIFT, JSON.stringify(c));
      } catch (err) { }
    }

    const fmtShift = (v) => (v === 0 ? tr('lyrics.onTime') : tr(v < 0 ? 'lyrics.shiftEarlier' : 'lyrics.shiftLater', { seconds: I.number(Math.abs(v)) }));

    function renderShift(bump) {
      shift.val.textContent = fmtShift(shift.off);
      shift.val.classList.toggle('is-shifted', shift.off !== 0);
      if (bump) {
        shift.val.animate(
          [{ opacity: 0.35, transform: 'translateY(2px)' }, { opacity: 1, transform: 'none' }],
          { duration: 260, easing: 'ease-out' },
        );
      }
    }

    function setLyricsShift(v) {
      const off = clamp(Math.round(v * 2) / 2, -15, 15);
      if (off === shift.off || !lyr.key) return;
      shift.off = off;
      shiftWrite(lyr.shiftKey, off);
      renderShift(true);
      emit('lyricsShift');
    }

    function showShift(on) {
      if (on === shift.on) return;
      shift.on = on;
      shift.el.classList.toggle('is-on', on);
    }

    const textBox = (el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return r.getBoundingClientRect();
    };

    function overLyrics(x, y) {
      const pad = 18 * units.k;
      const hit = (r) => r.width > 0 && x > r.left - pad && x < r.right + pad && y > r.top - pad && y < r.bottom + pad;
      return (shift.on && hit(shift.el.getBoundingClientRect()))
        || [lyr.cur, lyr.next].some((el) => el && hit(textBox(el)));
    }

    // Капсула поправки появляется при движении указателя и удерживается, пока указатель находится на ней.
    window.addEventListener('mousemove', (e) => {
      if (!lyr.shown || settings.lyricsTiming !== 'hover') return;
      if (settings.lyrics === 'card' && getCard().opacity < 0.9) return;
      const over = overLyrics(e.clientX, e.clientY);
      if (!over && !shift.on) return;
      clearTimeout(shift.t);
      if (over) showShift(true);
      shift.t = setTimeout(() => { if (!shift.over) showShift(false); }, over ? 3500 : 600);
    }, { passive: true });
    shift.el.addEventListener('mouseenter', () => { shift.over = true; clearTimeout(shift.t); });
    shift.el.addEventListener('mouseleave', () => { shift.over = false; });
    shift.el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-d]');
      if (b) setLyricsShift(shift.off + Number(b.dataset.d) * 0.5);
      else if (e.target.closest('.ln-val')) setLyricsShift(0);
    });

    // Располагает текст между часами и нижним рядом карточек, учитывая раскрытие, смещение часов и капсулу поправки.
    function positionStage(dt) {
      const k = units.k, now = performance.now();
      if (now - lyr.focusAt > 1500) {
        // Исходную границу часов измеряем по их дочерним слоям без добавленного подъёма, иначе возникнет обратная связь измерения и смещения.
        const parts = document.querySelectorAll('#focusBlock > :not(.clock), #clockFace');
        const bottom = Math.max(0, ...Array.from(parts, (e) => e.getBoundingClientRect().bottom));
        lyr.focusBase = bottom ? bottom + Math.max(0, lyr.liftPx) : window.innerHeight * 0.45;
        lyr.focusAt = now;
      }
      const focusBottom = lyr.focusBase - Math.max(0, lyr.liftPx);
      // Нижнюю границу задаёт самая высокая из раскрытых нижних карточек.
      const rowH = getBottomRowHeight();
      const pillTop = rowH > 0
        ? window.innerHeight - 88 * k - rowH
        : window.innerHeight - 70 * k;
      const floor = pillTop - (shift.on ? 58 : 22) * k;
      const baseline = Math.min((focusBottom + pillTop) / 2 + lyr.blockH / 2, floor);
      lyr.base.target = baseline;
      if (!lyr.baseSet) { lyr.base.snap(baseline); lyr.baseSet = true; }
      const y = lyr.base.step(dt);
      // Горизонтальная позиция усредняет центр смещённых часов и центр нижнего ряда.
      const x = clockX() * 0.5;
      if (Math.abs(y - lyr.lastY) > 0.1 || Math.abs(x - (lyr.lastX || 0)) > 0.1) {
        lyr.stage.style.transform = `translate3d(calc(-50% + ${x.toFixed(1)}px), ${y.toFixed(1)}px, 0)`;
        lyr.lastY = y;
        lyr.lastX = x;
      }
    }

    function placeLyricsBox() {
      const inCard = settings.lyrics === 'card';
      const parent = inCard ? getCard().el : lyr.stage;
      if (lyr.box.parentNode === parent) return;
      parent.appendChild(lyr.box);
      lyr.box.classList.toggle('in-card', inCard);
      lyr.box.style.transform = '';
      lyr.box.style.opacity = '';
      lyr.box.style.visibility = '';
      clearLines();
      lyr.index = -2;
      invalidateCard();
    }

    function updateLyrics(dt) {
      placeLyricsBox();
      const show = lyricsVisible() && (settings.lyrics === 'stage' || getCard().shown);
      if (show !== lyr.shown) {
        lyr.shown = show;
        lyr.box.classList.toggle('is-shown', show);
        if (!show) {
          clearLines();
          lyr.index = -2;
        }
      }
      if (shift.on && (!show || settings.lyricsTiming !== 'hover')) showShift(false);
      lyr.box.classList.toggle('is-paused', media.state === 'paused');

      // Подъём часов сглаживается при появлении и исчезновении экранного текста песни.
      lyr.lift.target = show && settings.lyrics === 'stage' ? (48 + 24 * settings.lyricsSize) * units.k : 0;
      const lift = lyr.lift.step(dt);
      if (Math.abs(lift - lyr.liftPx) > 0.1) {
        root.style.setProperty('--lift', `${lift.toFixed(1)}px`);
        lyr.liftPx = lift;
      }

      if (settings.lyrics === 'stage') positionStage(dt);
      if (!show) return;

      const pos = currentPosition() + LYRIC_LEAD - shift.off;
      let idx = -1;
      for (let i = 0; i < lyr.lines.length && lyr.lines[i].t <= pos; i++) idx = i;
      if (idx !== lyr.index) showLine(idx);
      if (lyr.cur && lyr.cur._dots) countdown(lyr.cur, pos);
    }

    I.subscribe(() => renderShift(false));

    let desktopTrackToken = '';
    return {
      step: updateLyrics, load: loadLyrics, inCard: lyricsInCard,
      status: () => lyr.status, error: () => lyr.lastError || '',
      getShift: () => shift.off, setShift: setLyricsShift,
      syncTrack() {
        const token = player.desktopTrackToken();
        const changed = token !== desktopTrackToken;
        desktopTrackToken = token;
        if (changed || lookupKey() !== lyr.key) loadLyrics(changed);
      },
      invalidatePosition() { lyr.focusAt = -1e9; },
      setDemo(fn) { lyr.demo = fn; },
      applySettings(key) {
        if (key === 'lyricsBright' && lyr.cur) layoutLines();
        if (key === 'lyricsWeight' || key === 'lyrics' || key === 'lyricsSize' || key === 'font') lyr.index = -2;
        if (settings.lyrics === 'off' ? lyr.status !== 'idle' :
          media.title && (lyr.status === 'idle' || (key === 'lyrics' && lyr.status === 'unreachable'))) loadLyrics(true);
        lyr.focusAt = -1e9;
      },
      layoutInCard(parent, opacity, x, y) {
        if (lyr.box.parentNode !== parent) return;
        lyr.box.style.opacity = opacity.toFixed(3);
        lyr.box.style.visibility = opacity < 0.01 ? 'hidden' : 'visible';
        lyr.box.style.transform = 'translate(' + x.toFixed(2) + 'px, ' + y.toFixed(2) + 'px)';
      },
    };
  }
