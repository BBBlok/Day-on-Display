import { clamp, lerp, smooth } from '../core/math.js';
// Музыкальная карточка владеет DOM и анимациями; плеер передаёт состояние, lyrics получают только параметры размещения.
  export function createMusicWidget({ settings, runtime, Spring, units, shot, player, audio, lyrics, typography, gear }) {
    const $ = (id) => document.getElementById(id);

    const pad = (n) => String(n).padStart(2, '0');
    const { state: media, control, wantVisible, barsMode, currentPosition } = player;
    const { markBangla } = typography;
    // Музыкальная карточка

    // Геометрия задана в единицах интерфейса; итоговый размер определяется масштабом --k.
    const C = { h: 40, art: 28, inset: 6, barsW: 21, barsH: 16, w: 84 };
    const X = { w: 400, h: 160, pad: 18, art: 115, artR: 12, r: 30, gap: 15, toolsW: 80, ctlY: 78, progY: 124 };

    const controlsOn = () => settings.showControls && control.available;

    const isl = {
      wrap: $('islandWrap'), el: $('island'), glow: $('iGlow'), ring: $('iRing'),
      artBox: $('iArt'), art: $('iArtImg'), barsBox: $('iBars'), bars: Array.from($('iBars').children),
      info: $('iInfo'), infoInner: $('iInfoInner'), title: $('iTitle'), artist: $('iArtist'), album: $('iAlbum'),
      progress: $('iProgress'), fill: $('iFill'), elapsed: $('iElapsed'), remain: $('iRemain'),
      controls: $('iControls'),
      e: new Spring(0, 0.8, 0.4),
      wc: new Spring(C.w, 1, 0.4),
      hl: new Spring(0, 1, 0.4),
      oi: 0, op: 0, oc: 0, ol: 0, Hpx: 40,
      shown: false, hovered: false, announceUntil: 0, swapping: false,
      sig: '', lastPct: -1, lastElapsed: -1, lastRemaining: -1, ringStart: 0,
      rendered: { title: null, artist: null, album: null, thumb: null },
    };

    const mediaButtons = isl.controls.querySelectorAll('[data-cmd]');
    isl.gear = gear('music', 'i-gear');
    isl.el.append(isl.gear);
    function syncControls() {
      for (const button of mediaButtons) button.disabled = !player.canCommand(button.dataset.cmd);
    }
    function refreshMetrics() {
      isl.sig = '';
      isl.bars.forEach((b) => { b._h = -1; });
      syncControls();
    }

    function islandTarget() {
      if (!isl.shown || runtime.editing) return 0;
      if (settings.pillStyle === 'expanded') return 1;
      if (settings.hoverExpand && isl.hovered) return 1;
      return performance.now() < isl.announceUntil ? 1 : 0;
    }

    function announce() {
      if (settings.announce && settings.pillStyle === 'compact') isl.announceUntil = performance.now() + 4200;
    }

    // Небольшая задержка ухода указателя предотвращает случайное закрытие на границе карточки.
    let hoverOut = 0;
    isl.el.addEventListener('mouseenter', () => {
      clearTimeout(hoverOut);
      isl.hovered = true;
    });
    isl.el.addEventListener('mouseleave', () => {
      hoverOut = setTimeout(() => { isl.hovered = false; }, 120);
    });

    function applyText() {
      const r = isl.rendered;
      let artist = media.artist ?? '';
      let album = media.album ?? '';
      if (!album.trim()) {
        album = '';
        const separator = ' — ';
        const splitAt = artist.indexOf(separator);
        if (splitAt >= 0 && splitAt === artist.lastIndexOf(separator)) {
          const artistPart = artist.slice(0, splitAt).trim();
          const albumPart = artist.slice(splitAt + separator.length).trim();
          if (artistPart && albumPart) {
            artist = artistPart;
            album = albumPart;
          }
        }
      } else if (album === media.title) {
        album = '';
      }
      isl.title.textContent = media.title;
      isl.artist.textContent = artist;
      isl.artist.classList.toggle('is-off', !artist);
      isl.album.textContent = album;
      isl.album.classList.toggle('is-off', !album);
      markBangla(isl.title, media.title);
      markBangla(isl.artist, artist);
      markBangla(isl.album, album);
      r.title = media.title;
      r.artist = media.artist;
      r.album = media.album;
    }

    let pendingArt = null;
    let artTransition = false;

    async function applyArt(fade) {
      if (artTransition) return;
      const cover = player.displayCover();
      if (cover === isl.rendered.thumb) {
        pendingArt = null;
        return;
      }
      if (!cover) {
        pendingArt = null;
        isl.artBox.classList.add('empty');
        isl.art.removeAttribute('src');
        isl.glow.style.backgroundImage = 'radial-gradient(circle, rgb(var(--accent)), transparent 70%)';
        isl.rendered.thumb = '';
        return;
      }
      if (pendingArt?.cover === cover) return;
      const request = { cover };
      pendingArt = request;
      const image = new Image();
      image.alt = '';
      image.src = cover;
      try { await image.decode(); }
      catch { return; }
      if (pendingArt !== request) return;
      pendingArt = null;
      if (!wantVisible() || player.displayCover() !== cover) return;

      const background = `url("${cover}")`;
      const crossfade = fade && !!isl.rendered.thumb;
      let glow;
      if (crossfade) {
        artTransition = true;
        glow = document.createElement('div');
        glow.className = 'i-cover-in';
        glow.style.backgroundImage = background;
        image.classList.add('i-cover-in');
        isl.artBox.append(image);
        isl.glow.append(glow);
        await Promise.allSettled([...image.getAnimations(), ...glow.getAnimations()].map(animation => animation.finished));
        image.classList.remove('i-cover-in');
      }
      isl.glow.style.backgroundImage = background;
      glow?.remove();
      image.id = 'iArtImg';
      isl.art.replaceWith(image);
      isl.art = image;
      isl.artBox.classList.remove('empty');
      isl.rendered.thumb = cover;
      artTransition = false;
      // При быстрой смене треков берём последнюю обложку после текущего наложения.
      if (crossfade && wantVisible()) applyArt(true);
    }

    function swapInfo() {
      if (isl.swapping) return;
      isl.swapping = true;
      const out = isl.infoInner.animate(
        [{ opacity: 0, filter: 'blur(5px)', transform: 'translateY(-4px)' }],
        { duration: 200, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' },
      );
      out.finished.then(() => {
        isl.swapping = false;
        applyText();
        applyArt(true);
        isl.infoInner.getAnimations().forEach((a) => a.cancel());
        isl.infoInner.animate(
          [{ opacity: 0, filter: 'blur(5px)', transform: 'translateY(4px)' },
           { opacity: 1, filter: 'blur(0px)', transform: 'translateY(0px)' }],
          { duration: 480, delay: 60, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'backwards' },
        );
      }).catch(() => { isl.swapping = false; });
    }

    function showIsland() {
      isl.shown = true;
      isl.e.snap(0);
      isl.el.classList.remove('is-hidden');
    }

    function hideIsland() {
      if (!isl.shown) return;
      pendingArt = null;
      isl.shown = false;
      isl.hovered = false;
      isl.announceUntil = 0;
      isl.el.classList.add('is-hidden');
      isl.rendered.title = null;
    }

    function commit() {
      syncControls();
      if (!wantVisible()) {
        hideIsland();
        return;
      }
      isl.el.classList.toggle('is-paused', media.state === 'paused');
      isl.el.dataset.bars = barsMode();
      const r = isl.rendered;
      const textChanged = media.title !== r.title || media.artist !== r.artist || media.album !== r.album;
      if (!isl.shown) {
        applyText();
        applyArt(false);
        showIsland();
        announce();
      } else if (textChanged) {
        swapInfo();
        announce();
      } else {
        applyArt(true);
      }
    }

    // Вычисляет геометрию индикатора прогресса по скруглённому периметру компактной карточки.
    function layoutRing(W, H, R) {
      const sw = Math.max(1.25, 1.5 * units.k), x = sw / 2;
      const w = Math.max(0, W - sw), h = Math.max(0, H - sw), r = Math.max(0, Math.min(R - x, w / 2, h / 2));
      const ring = isl.ring;
      ring.setAttribute('x', x);
      ring.setAttribute('y', x);
      ring.setAttribute('width', w);
      ring.setAttribute('height', h);
      ring.setAttribute('rx', r);
      ring.setAttribute('ry', r);
      ring.style.strokeWidth = sw;
      const sx = Math.max(0, w - 2 * r), sy = Math.max(0, h - 2 * r);
      const perimeter = 2 * sx + 2 * sy + 2 * Math.PI * r;
      isl.ringStart = perimeter > 0 ? (sx / 2 / perimeter) * 100 : 0;
      isl.lastPct = -1;
    }

    const fmtTime = seconds => `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;

    function layoutIsland(dt) {
      const k = units.k;
      isl.e.target = islandTarget();
      isl.wc.target = barsMode() === 'none' ? C.h : C.w;
      // Резерв зависит от настроек, поэтому смена трека и наведение на текст не меняют высоту.
      const lyricsH = 58 * settings.lyricsSize;
      const lyricsY = X.h - X.pad + 14 + lyricsH;
      const timingH = settings.lyricsTiming === 'hover' ? 40 : 0;
      isl.hl.target = settings.lyrics === 'card' ? lyricsY + timingH + 16 - X.h : 0;
      const e = isl.e.step(dt), wc = isl.wc.step(dt), hl = isl.hl.step(dt);
      const ec = clamp(e, 0, 1);

      // Порядок появления содержимого связан с раскрытием рамки: оно появляется после освобождения места и исчезает до сжатия.
      const opening = isl.e.target > 0.5;
      const ease = (cur, target) => (shot ? target : cur + (target - cur) * (1 - Math.exp(-dt * 22)));
      isl.oi = ease(isl.oi, opening ? smooth(0.25, 0.8, e) : smooth(0.62, 0.95, e));
      isl.op = ease(isl.op, media.duration > 0 ? (opening ? smooth(0.4, 0.88, e) : smooth(0.7, 0.97, e)) : 0);
      isl.oc = ease(isl.oc, controlsOn() ? (opening ? smooth(0.5, 0.95, e) : smooth(0.75, 1, e)) : 0);
      isl.ol = ease(isl.ol, lyrics.inCard() ? (opening ? smooth(0.55, 1, e) : smooth(0.78, 1, e)) : 0);

      const sig = `${e.toFixed(4)}|${wc.toFixed(2)}|${hl.toFixed(2)}|${lyricsY}|${k}|${isl.oi.toFixed(3)}|${isl.op.toFixed(3)}|${isl.oc.toFixed(3)}|${isl.ol.toFixed(3)}`;
      if (sig !== isl.sig) {
        isl.sig = sig;
        const W = lerp(wc, X.w, e) * k, H = lerp(C.h, X.h + Math.max(0, hl), e) * k;
        isl.Hpx = H;
        isl.Wpx = W;
        const R = Math.min(H / 2, lerp(C.h / 2, X.r, ec) * k);
        const s = isl.el.style;
        s.width = `${W.toFixed(2)}px`;
        s.height = `${H.toFixed(2)}px`;
        s.borderRadius = `${R.toFixed(2)}px`;

        const as = lerp(C.art, X.art, ec) * k;
        const ap = lerp(C.inset, X.pad, ec) * k;
        const ay = lerp(C.inset, (X.h - X.art) / 2, ec) * k;
        const contentX = ap + as + X.gap * k;
        const contentW = Math.max(0, W - contentX - X.pad * k);
        const ar = lerp(C.art / 2, X.artR, ec) * k;
        const a = isl.artBox.style;
        a.width = a.height = `${as.toFixed(2)}px`;
        a.borderRadius = `${ar.toFixed(2)}px`;
        a.transform = `translate(${ap.toFixed(2)}px, ${ay.toFixed(2)}px)`;

        const gs = as * 2.4;
        const g = isl.glow.style;
        g.width = g.height = `${gs.toFixed(1)}px`;
        g.transform = `translate(${(ap + as / 2 - gs / 2).toFixed(1)}px, ${(ay + as / 2 - gs / 2).toFixed(1)}px)`;

        const bx = W - lerp(14, X.pad + 32, ec) * k - C.barsW * k;
        const by = lerp((C.h - C.barsH) / 2, X.pad + 4, ec) * k;
        isl.barsBox.style.transform = `translate(${bx.toFixed(2)}px, ${by.toFixed(2)}px)`;

        const oi = isl.oi;
        const gr = isl.gear.style;
        gr.opacity = oi.toFixed(3);
        gr.visibility = oi < 0.01 ? 'hidden' : 'visible';
        gr.pointerEvents = oi > 0.6 ? 'auto' : 'none';
        const i = isl.info.style;
        i.opacity = oi.toFixed(3);
        i.visibility = oi < 0.01 ? 'hidden' : 'visible';
        i.filter = oi > 0.99 ? 'none' : `blur(${((1 - oi) * 6 * k).toFixed(2)}px)`;
        i.width = `${Math.max(0, W - contentX - X.toolsW * k).toFixed(2)}px`;
        i.transform = `translate(${contentX.toFixed(2)}px, ${((X.pad + 2 + (1 - oi) * 6) * k).toFixed(2)}px)`;

        const op = isl.op;
        const p = isl.progress.style;
        p.opacity = op.toFixed(3);
        p.visibility = op < 0.01 ? 'hidden' : 'visible';
        p.width = `${contentW.toFixed(2)}px`;
        p.transform = `translate(${contentX.toFixed(2)}px, ${((X.progY + (1 - op) * 6) * k).toFixed(2)}px)`;

        const oc = isl.oc;
        const c = isl.controls.style;
        c.opacity = oc.toFixed(3);
        c.visibility = oc < 0.01 ? 'hidden' : 'visible';
        c.pointerEvents = oc > 0.6 ? 'auto' : 'none';
        c.width = `${contentW.toFixed(2)}px`;
        c.transform = `translate(${contentX.toFixed(2)}px, ${((X.ctlY + (1 - oc) * 8) * k).toFixed(2)}px) scale(${(0.94 + 0.06 * oc).toFixed(4)})`;

        lyrics.layoutInCard(isl.el, isl.ol, X.pad * k, (lyricsY + (1 - isl.ol) * 8) * k);

        isl.ring.style.opacity = media.duration > 0 ? (1 - smooth(0, 0.3, e)).toFixed(3) : '0';
        layoutRing(W, H, R);
      }

      if (media.duration > 0) {
        const pos = currentPosition();
        const pct = clamp(pos / media.duration, 0, 1) * 100;
        if (Math.abs(pct - isl.lastPct) > 0.02) {
          isl.ring.style.strokeDasharray = `${pct.toFixed(3)} ${(100 - pct).toFixed(3)}`;
          isl.ring.style.strokeDashoffset = (-isl.ringStart).toFixed(3);
          isl.fill.style.width = `${pct.toFixed(2)}%`;
          isl.lastPct = pct;
        }
        // При дробной позиции подписи меняются в разные моменты.
        const elapsed = Math.max(0, Math.floor(pos));
        const remaining = Math.max(0, Math.floor(media.duration - pos));
        if (elapsed !== isl.lastElapsed) {
          isl.elapsed.textContent = fmtTime(elapsed);
          isl.lastElapsed = elapsed;
        }
        if (remaining !== isl.lastRemaining) {
          isl.remain.textContent = `-${fmtTime(remaining)}`;
          isl.lastRemaining = remaining;
        }
      }

      updateBars(dt);
    }

    const barLv = [0, 0, 0, 0];
    function updateBars(dt) {
      const mode = isl.el.dataset.bars;
      if (mode === 'none' || !isl.shown) return;
      const k = units.k, minH = 3 * k, maxH = C.barsH * k;
      for (let i = 0; i < 4; i++) {
        const target = mode === 'pause' ? (i === 1 || i === 2 ? 0.7 : 0) : audio.bands[i];
        const rate = target > barLv[i] ? 30 : 10;
        barLv[i] += (target - barLv[i]) * (1 - Math.exp(-dt * rate));
        const h = minH + (maxH - minH) * barLv[i];
        const el = isl.bars[i];
        if (Math.abs(h - el._h) > 0.1) {
          el.style.height = `${h.toFixed(2)}px`;
          el._h = h;
        }
      }
    }

    isl.controls.addEventListener('click', (ev) => {
      const b = ev.target.closest('.i-btn');
      if (!b || !player.canCommand(b.dataset.cmd)) return;
      player.command(b.dataset.cmd);
    });

    return {
      commit, step: layoutIsland, invalidate: refreshMetrics,
      syncPlayback() {
        isl.el.classList.toggle('is-paused', media.state === 'paused');
        isl.el.dataset.bars = barsMode();
      },
      placement: () => ({ el: isl.el, shown: isl.shown, opacity: isl.ol }),
      widget: {
        wrap: isl.wrap, el: isl.el,
        get shown() { return isl.shown; },
        get Wpx() { return isl.Wpx || 0; },
        get Hpx() { return isl.Hpx; },
        compactPx: () => (barsMode() === 'none' ? C.h : C.w) * units.k,
        openPx: () => X.w * units.k,
      },
    };
  }
