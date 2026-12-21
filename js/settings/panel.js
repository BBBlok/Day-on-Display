import { clamp, lerp, smooth } from '../core/math.js';
import { createReleaseNotice } from './release.js';
import { createSettingsControls } from './controls.js';
import { createSettingsPages } from './pages.js';
import { createSettingsScroll } from './scroll.js';
// Оболочка настроек владеет открытием, вкладками, переходами и подтверждением сброса; страницы собираются из одного контекста контролов.
  export function initSettingsPanel({ settings: settingsState, set: setSetting, defaults: settingDefaults, I, reset: resetSettings, layout: layoutController, Spring, units: scaleUnits, loadAllFonts, onFrame, runtime: runtimeState, subscribe: subscribeSettings, helper: mediaHelper, lyricsStatus: getLyricsStatus, hasTimeline, tint: themeTint, setLyricsShift, lyricsShift: getLyricsShift, flowSupported, choices: settingChoices, prayer: prayerService, place: placeService, weather: weatherService, alarms: alarmService, water: waterTracker, timer: pomodoroTimer, taskClient, background, profileTransfer, restoreStatus, readRelease, supportVisible }) {
    const tr = I.t, msg = I.message;
    const controls = createSettingsControls({ settings: settingsState, set: setSetting, defaults: settingDefaults, I });
    const { h, syncers, sync, segmented } = controls;
    const { pages: PAGES, LEFT, RIGHT, updateSupport } = createSettingsPages({ runtime: runtimeState, helper: mediaHelper, lyricsStatus: getLyricsStatus, settings: settingsState, defaults: settingDefaults, hasTimeline, tint: themeTint, setLyricsShift, lyricsShift: getLyricsShift, flowSupported, choices: settingChoices, set: setSetting, prayer: prayerService, place: placeService, weather: weatherService, alarms: alarmService, water: waterTracker, timer: pomodoroTimer, taskClient, background, profileTransfer, restoreStatus, I, controls, reveal: revealPanelElement, closePanel, showSupportStatus });
    // Сборка панели

    const wrap = document.getElementById('settingsWrap');
    const panel = h('div', 'settings glass');
    const bodyEl = h('div', 's-body');
    bodyEl.inert = true;

    let current = 'look';
    const builders = new Map(PAGES.map(([id, , build]) => [id, build]));
    const pages = new Map();
    const pagesBox = h('div', 's-pages');
    const pageScroll = createSettingsScroll(pagesBox, { h, msg, units: scaleUnits });

    function mountPage(id) {
      if (pages.has(id)) return pages.get(id);
      if (id === 'type') loadAllFonts();
      const page = h('div', 's-page', { 'data-page': id, hidden: '' }, builders.get(id)());
      pagesBox.append(page);
      pages.set(id, page);
      return page;
    }

    function refresh() {
      sync();
      if (open) pageScroll.update();
    }

    function revealPanelElement(element) {
      const change = pageChange;
      requestAnimationFrame(() => {
        if (open && change === pageChange && activePage?.dataset.page === current && activePage.contains(element)) {
          pageScroll.reveal(element);
        }
      });
    }

    const tabs = segmented(PAGES.map(([id, label]) => [id, label]), () => current, openSettings, 's-tabs');
    const tabbar = h('div', 's-tabbar', null, tabs);

    // Полоса вкладок прокручивается стрелками и перетаскиванием; выбранная вкладка должна оставаться видимой.
    const tabEdges = () => {
      const max = tabs.scrollWidth - tabs.clientWidth;
      tabbar.classList.toggle('can-l', tabs.scrollLeft > 1);
      tabbar.classList.toggle('can-r', tabs.scrollLeft < max - 1);
    };
    for (const [side, path, dir] of [['l', LEFT, -1], ['r', RIGHT, 1]]) {
      const b = h('button', `s-tab-arrow is-${side}`, { type: 'button', 'aria-label': dir < 0 ? msg('action.earlierTabs') : msg('action.moreTabs') });
      b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
      b.addEventListener('click', () => tabs.scrollBy({ left: dir * tabs.clientWidth * 0.6, behavior: 'smooth' }));
      tabbar.append(b);
    }
    function revealTab(smooth) {
      const on = tabs.querySelector('.seg-opt.is-on');
      if (!on) return;
      tabs.scrollTo({ left: on.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2, behavior: smooth ? 'smooth' : 'auto' });
    }
    tabs.addEventListener('scroll', tabEdges, { passive: true });
    let tabDrag = null;
    tabs.addEventListener('pointerdown', (e) => { tabDrag = { x: e.clientX, left: tabs.scrollLeft, moved: false }; });
    window.addEventListener('pointermove', (e) => {
      if (!tabDrag) return;
      const dx = e.clientX - tabDrag.x;
      if (Math.abs(dx) > 5) tabDrag.moved = true;
      if (tabDrag.moved) tabs.scrollLeft = tabDrag.left - dx;
    });
    // Завершение перетаскивания не должно выбирать вкладку, на которой оно началось.
    const swallow = (e) => e.stopPropagation();
    window.addEventListener('pointerup', () => {
      if (tabDrag && tabDrag.moved) {
        tabs.addEventListener('click', swallow, true);
        setTimeout(() => tabs.removeEventListener('click', swallow, true), 0);
      }
      tabDrag = null;
    });
    syncers.push(tabEdges);
    // После загрузки шрифтов ширина вкладок меняется: повторно измеряем фактический выбранный элемент.
    if (typeof ResizeObserver === 'function') {
      const tabSize = new ResizeObserver(() => { refresh(); if (open) revealTab(false); });
      tabSize.observe(tabs);
      tabs.querySelectorAll('.seg-opt').forEach(button => tabSize.observe(button, { box: 'border-box' }));
    }

    // Повторное нажатие сброса в течение трёх секунд подтверждает действие.
    const resetBtn = h('button', 's-reset', { type: 'button' }, msg('action.resetAll'));
    let resetArmed = 0;
    resetBtn.addEventListener('click', () => {
      if (resetArmed) {
        clearTimeout(resetArmed);
        resetArmed = 0;
        resetBtn.textContent = msg('action.resetAll');
        resetBtn.classList.remove('is-armed');
        resetSettings();
        return;
      }
      resetBtn.textContent = msg('action.confirmReset');
      resetBtn.classList.add('is-armed');
      resetArmed = setTimeout(() => {
        resetArmed = 0;
        resetBtn.textContent = msg('action.resetAll');
        resetBtn.classList.remove('is-armed');
      }, 3000);
    });

    // Редактор расположения открывается после закрытия панели, чтобы она не перекрывала перетаскивание.
    const editBtn = h('button', 's-mini s-edit', { type: 'button' }, msg('action.editLayout'));
    editBtn.addEventListener('click', () => {
      closePanel();
      if (layoutController) layoutController.edit(true);
    });

    const supportStatus = h('p', 's-copy-status', { role: 'status' });
    let statusTimer;
    let unbindStatus;

    function clearSupportStatus() {
      clearTimeout(statusTimer);
      unbindStatus?.();
      unbindStatus = undefined;
      supportStatus.textContent = '';
    }

    function showSupportStatus(message) {
      if (!open || current !== 'support') return;
      clearSupportStatus();
      unbindStatus = I.bind(supportStatus, 'textContent', msg(message));
      statusTimer = setTimeout(clearSupportStatus, 5000);
    }

    bodyEl.append(
      h('div', 's-head', null, tabbar),
      pageScroll.element,
      h('div', 's-foot', null, [h('span', 's-brand', null, 'Day on Display'), h('div', 's-foot-r', null, [editBtn, resetBtn])]),
      supportStatus,
    );

    const SLIDERS_ICON = '<svg class="ic ic-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2.2"/><circle cx="9" cy="16" r="2.2"/></svg>';
    const CLOSE_ICON = '<svg class="ic ic-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>';
    const trigger = h('button', 's-trigger', { type: 'button', 'aria-label': msg('action.settings') });
    trigger.innerHTML = SLIDERS_ICON + CLOSE_ICON;

    panel.append(bodyEl, trigger);
    wrap.append(panel);
    const notice = createReleaseNotice({ wrap, brand: bodyEl.querySelector('.s-brand'), readRelease, h, I, wake });

    // Открытие, закрытие и смена страницы

    const T = 40, PW = 508;
    const e = new Spring(0, 0.82, 0.5);
    const ph = new Spring(320, 1, 0.42);
    let open = false;
    let activePage = null;
    let savedScrollTop = 0;
    let sig = '';
    let pageChange = 0;
    let exitAnimation = null;
    let previewTimer = 0;
    let supportShow = 0;
    let showingSupport = false;

    function syncSupport() {
      const visible = open && current === 'support' && activePage?.dataset.page === 'support' && !document.hidden;
      // Двойной клик по открытой вкладке не должен отменять текущий GET.
      if (visible === showingSupport) return;
      showingSupport = visible;
      if (visible) {
        supportShow++;
        // До ответа хоста не показываем список предыдущего открытия.
        updateSupport(null, false);
      }
      supportVisible?.(visible, supportShow);
    }
    document.addEventListener('visibilitychange', () => syncSupport());

    function receiveSupport(show, snapshot, enabled) {
      if (!showingSupport || show !== supportShow) return;
      const previous = pagesBox.scrollTop;
      const box = pagesBox.getBoundingClientRect();
      const anchor = previous > 0 && [...activePage.querySelectorAll('.s-mini, .s-support-wallet, .s-support-platform')].find(node => {
        const bounds = node.getBoundingClientRect();
        return bounds.bottom > box.top && bounds.top < box.bottom;
      });
      const offset = anchor && anchor.getBoundingClientRect().top;
      updateSupport(snapshot, enabled);
      // Учитываем автоматическую привязку прокрутки браузера при изменении высоты топа.
      pagesBox.scrollTop = anchor ? pagesBox.scrollTop + anchor.getBoundingClientRect().top - offset : previous;
      pageScroll.update();
      measure();
    }

    function measure(snap = false) {
      const pk = scaleUnits.pk || 1;
      const measured = bodyEl.offsetHeight / pk;
      ph.target = measured;
      // У раскрываемой группы уже есть собственная анимация высоты: оболочка
      // следует за ней без второй пружины, иначе фон отставал бы от содержимого.
      if (snap || activePage?.querySelector('.s-group.is-animating')) ph.snap(measured);
    }

    function cancelPageChange() {
      pageChange++;
      clearSupportStatus();
      exitAnimation?.cancel();
      exitAnimation = null;
      pageScroll.cancel();
    }

    function closePanel() {
      if (!open) return;
      open = false;
      syncSupport();
      cancelPageChange();
      tabDrag = null;
      bodyEl.inert = true;
      panel.classList.remove('is-open');
      trigger.setAttribute('aria-label', msg('action.settings'));
      wake();
    }

    function presentPage(id, scrollTop, snapHeight = false) {
      const page = mountPage(id);
      if (activePage && activePage !== page) activePage.hidden = true;
      page.hidden = false;
      activePage = page;
      syncSupport();
      pageScroll.observePage(page);
      refresh();
      pagesBox.scrollTop = scrollTop;
      pageScroll.update();
      measure(snapHeight);
      return page;
    }

    function openSettings(id) {
      clearTimeout(previewTimer);
      const requested = builders.has(id);
      const next = requested ? id : current;
      if (open && next === current) return;
      cancelPageChange();
      current = next;
      syncSupport();
      if (!open) {
        let scrollTop = 0;
        if (!requested) {
          if (!activePage) scrollTop = savedScrollTop;
          else if (activePage.dataset.page === next) scrollTop = pagesBox.scrollTop;
        }
        open = true;
        bodyEl.inert = false;
        panel.classList.add('is-open');
        trigger.setAttribute('aria-label', msg('action.closeSettings'));
        presentPage(next, scrollTop, !activePage);
        revealTab(false);
        wake();
        return;
      }

      refresh();
      revealTab(true);
      // При быстрой смене исходящей остаётся фактически видимая страница.
      const from = activePage;
      if (from.dataset.page === next) return;
      const change = pageChange;
      exitAnimation = from.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, easing: 'ease-in', fill: 'forwards' });
      exitAnimation.finished.then(() => {
        if (change !== pageChange) return;
        pageScroll.cancel();
        const to = presentPage(next, 0);
        exitAnimation.cancel();
        exitAnimation = null;
        pageScroll.trackEntrance(to.animate(
          [{ opacity: 0, transform: 'translateY(6px)', filter: 'blur(4px)' },
           { opacity: 1, transform: 'none', filter: 'blur(0px)' }],
          { duration: 340, easing: 'cubic-bezier(.2, .8, .2, 1)' },
        ));
      }, () => {});
    }

    trigger.addEventListener('click', () => {
      if (runtimeState.editing) return;
      if (open) closePanel(); else openSettings();
    });
    window.addEventListener('pointerdown', (ev) => {
      if (open && !panel.contains(ev.target)) closePanel();
    }, true);

    // Размер панели растёт от кнопки; содержимое появляется только после освобождения места и скрывается перед обратным сжатием.
    onFrame((dt) => {
      const pk = scaleUnits.pk;
      const bottom = settingsState.settingsCorner.startsWith('bottom');
      const available = window.innerHeight - (bottom ? 112 : 48) * pk;
      e.target = open ? 1 : 0;
      const v = e.step(dt), hh = ph.step(dt), ec = clamp(v, 0, 1);
      const o = smooth(0.42, 0.92, v);
      if (!open && o < 0.01 && activePage) {
        savedScrollTop = activePage.dataset.page === current ? pagesBox.scrollTop : 0;
        activePage.hidden = true;
        activePage = null;
        pageScroll.observePage(null);
      }
      const s = `${v.toFixed(4)}|${hh.toFixed(2)}|${pk}|${available}|${window.innerWidth}`;
      if (s === sig) return;
      sig = s;
      // Ограничиваем высоту сразу, пока ResizeObserver ещё не измерил содержимое.
      const W = Math.min(lerp(T, PW, v) * pk, window.innerWidth - 48 * pk);
      const H = Math.min(lerp(T, hh, v) * pk, available);
      const R = Math.min(H / 2, W / 2, lerp(T / 2, 26, ec) * pk);
      panel.style.width = `${W.toFixed(2)}px`;
      panel.style.height = `${H.toFixed(2)}px`;
      panel.style.borderRadius = `${R.toFixed(2)}px`;

      const b = bodyEl.style;
      b.opacity = o.toFixed(3);
      b.visibility = o < 0.01 ? 'hidden' : 'visible';
      b.pointerEvents = o > 0.6 ? 'auto' : 'none';
      b.filter = o > 0.99 ? 'none' : `blur(${((1 - o) * 6).toFixed(2)}px)`;
      b.transform = `scale(${(0.96 + 0.04 * o).toFixed(4)})`;
    });

    // Наблюдает изменение размера содержимого из-за шрифтов и переносов переведённого текста.
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        refresh();
        if (open) measure();
      }).observe(bodyEl);
    }
    document.fonts?.addEventListener?.('loadingdone', () => {
      refresh();
      if (open) {
        revealTab(false);
        measure();
      }
    });

    // Отображение кнопки настроек

    let idleTimer = 0;
    let hovering = false;
    panel.addEventListener('mouseenter', () => { hovering = true; wake(); });
    panel.addEventListener('mouseleave', () => { hovering = false; wake(); });

    function wake() {
      const mode = runtimeState.settingsButton;
      // Скрытие общей кнопки не запрещает открытие панели шестерёнками карточек.
      wrap.classList.toggle('is-off', mode === 'hidden' && !open && !notice.unread());
      wrap.classList.remove('is-idle');
      clearTimeout(idleTimer);
      if (notice.unread() || mode !== 'auto' || runtimeState.editing) return;
      idleTimer = setTimeout(() => {
        if (!open && !hovering) wrap.classList.add('is-idle');
      }, 2600);
    }
    window.addEventListener('mousemove', wake);

    subscribeSettings((key) => {
      if (key === 'settingsButton') {
        if (runtimeState.settingsButton === 'hidden') closePanel();
        wake();
      }
      if (key === 'editing') {
        if (runtimeState.editing) closePanel();
        wake();
      }
      refresh();
    });

    refresh();
    wake();

    I.subscribe(() => {
      resetBtn.textContent = tr(resetArmed ? 'action.confirmReset' : 'action.resetAll');
      trigger.setAttribute('aria-label', tr(open ? 'action.closeSettings' : 'action.settings'));
      refresh();
      requestAnimationFrame(() => {
        refresh();
        if (open) {
          revealTab(false);
          measure();
        }
      });
    });

    // ?panel задаёт начальную страницу в браузерном превью; идентификаторы страниц остаются стабильными.
    const q = new URLSearchParams(location.search).get('panel');
    if (builders.has(q)) previewTimer = setTimeout(() => openSettings(q), 300);

    return { open: openSettings, release: notice.update, support: receiveSupport };
}
