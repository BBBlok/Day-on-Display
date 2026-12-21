import { createElementFactory } from '../ui/element.js';
import { clamp } from '../core/math.js';
import { THEMES } from '../appearance/palette.js';
import { FONTS } from '../appearance/typography.js';
// Фабрики контролов одной панели; общий segmented сохраняет подвижный индикатор, syncers не разделяются между экземплярами.
  export function createSettingsControls({ I, set: setSetting, settings: settingsState, defaults: settingDefaults }) {

    const tr = I.t, msg = I.message;

    const h = createElementFactory(I);

    const syncers = [];
    const sync = () => syncers.forEach((fn) => fn());

    // Общие элементы управления

    function toggle(key) {
      const b = h('button', 'tg', { type: 'button', role: 'switch' }, h('span', 'tg-knob'));
      b.addEventListener('click', () => setSetting(key, !settingsState[key]));
      syncers.push(() => b.setAttribute('aria-checked', String(settingsState[key])));
      return b;
    }

    // Один перемещаемый индикатор используется и во вкладках, и в группах вариантов.
    function segmented(options, get, choose, cls) {
      const box = h('div', `seg ${cls || ''}`);
      const ind = h('span', 'seg-ind', { 'aria-hidden': 'true' });
      box.append(ind);
      const btns = options.map(([v, label]) => {
        const b = h('button', 'seg-opt', { type: 'button' }, label);
        b.addEventListener('click', () => choose(v));
        box.append(b);
        return [v, b];
      });
      let lastOn = null;
      const refreshSelection = () => {
        let on = null;
        btns.forEach(([v, b]) => {
          const active = get() === v;
          b.classList.toggle('is-on', active);
          b.setAttribute('aria-pressed', String(active));
          if (active) on = b;
        });
        if (on && on.offsetWidth) {
          const width = `${on.offsetWidth}px`, transform = `translateX(${on.offsetLeft}px)`;
          const reflow = lastOn === on && (ind.style.width !== width || ind.style.transform !== transform);
          // Перерасчёт геометрии прежнего выбора выполняется сразу; анимируется только переход к другому варианту.
          if (reflow) ind.style.transition = 'none';
          ind.style.width = width;
          ind.style.transform = transform;
          ind.style.opacity = '1';
          if (reflow) { void ind.offsetWidth; ind.style.transition = ''; }
          lastOn = on;
        }
      };
      syncers.push(refreshSelection);
      return box;
    }

    const setting = (key, options, cls) => {
      const control = segmented(options, () => settingsState[key], (v) => setSetting(key, v), cls);
      control.dataset.setting = key;
      return control;
    };

    function slider(key, min, max, fmt, step, snapZero) {
      const track = h('div', 'sl-track', null, h('div', 'sl-fill'));
      const knob = h('div', 'sl-knob');
      const box = h('div', 'sl', { role: 'slider', 'aria-valuemin': min, 'aria-valuemax': max }, [track, knob]);
      const val = h('span', 'sl-val');
      const fill = track.firstChild;
      // Сброс касается только этого параметра, а не всей панели.
      const reset = h('button', 'sl-reset', { type: 'button', 'aria-label': msg('action.resetDefault'), title: msg('action.resetDefault') });
      reset.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.35-5.65M4 4v4.5h4.5"/></svg>';
      reset.addEventListener('click', () => setSetting(key, settingDefaults[key]));

      const setFrom = (x, r) => {
        if (box.closest('[inert]')) return;
        const t = clamp((x - r.left) / r.width, 0, 1);
        let raw = min + t * (max - min);
        // Около середины шкалы значение фиксируется на центре.
        if (snapZero && Math.abs(raw) < (max - min) * 0.035) raw = 0;
        setSetting(key, step ? +(Math.round(raw / step) * step).toFixed(4) : Math.round(raw * 100) / 100);
      };
      box.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        box.classList.add('is-drag');
        // Масштаб меняет и собственную шкалу: на весь жест сохраняем геометрию до первой записи.
        const { left, width } = track.getBoundingClientRect();
        const bounds = { left, width };
        setFrom(e.clientX, bounds);
        const move = (ev) => setFrom(ev.clientX, bounds);
        const up = () => {
          box.classList.remove('is-drag');
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          window.removeEventListener('blur', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        window.addEventListener('blur', up);
      });
      syncers.push(() => {
        const t = (settingsState[key] - min) / (max - min);
        fill.style.width = `${t * 100}%`;
        knob.style.left = `calc(var(--sl-pad) + ${t} * (100% - 2 * var(--sl-pad)))`;
        val.textContent = fmt(settingsState[key]);
        box.setAttribute('aria-valuenow', settingsState[key]);
        box.setAttribute('aria-valuetext', val.textContent);
        reset.disabled = Math.abs(settingsState[key] - settingDefaults[key]) < 1e-6;
      });
      const wrapper = h('div', 'sl-wrap', null, [box, val, reset]);
      wrapper.dataset.setting = key;
      return wrapper;
    }

    function swatches() {
      const box = h('div', 'sw-row');
      for (const [id, t] of Object.entries(THEMES)) {
        const b = h('button', 'sw', { type: 'button', title: msg(`palette.${id}`), 'aria-label': msg(`palette.${id}`) });
        b.style.background = `radial-gradient(circle at 32% 28%, ${t.accent} 0, transparent 58%),
        radial-gradient(circle at 76% 74%, ${t.c1} 0, transparent 70%),
        linear-gradient(140deg, ${t.c0}, ${t.c2})`;
        b.addEventListener('click', () => setSetting('theme', id));
        box.append(b);
        syncers.push(() => {
          const active = settingsState.theme === id;
          b.classList.toggle('is-on', active);
          b.setAttribute('aria-pressed', String(active));
        });
      }
      const name = h('span', 'sw-name');
      syncers.push(() => { name.textContent = tr(`palette.${settingsState.theme}`); });
      return h('div', 'sw-picker', null, [box, name]);
    }

    function fontGrid() {
      const grid = h('div', 'fonts');
      for (const [id, f] of Object.entries(FONTS)) {
        const aa = h('span', 'fc-aa', null, 'Aa');
        aa.style.fontFamily = f.display;
        aa.style.fontWeight = String(Math.min(400, f.weight + 100));
        const b = h('button', 'font-card', { type: 'button' }, [aa, h('span', 'fc-name', null, f.label)]);
        b.addEventListener('click', () => setSetting('font', id));
        grid.append(b);
        syncers.push(() => b.classList.toggle('is-on', settingsState.font === id));
      }
      return grid;
    }

    const scrollUpdates = new Map();
    const scrollSizes = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
        new Set(entries.map(({ target }) => scrollUpdates.get(target))).forEach((update) => update());
      })
      : null;

    function scrollArrows(viewport) {
      const directions = [['left', 'scrollLeft', 90], ['right', 'scrollRight', -90]];
      const nav = h('div', 's-scroll-nav s-option-nav', { hidden: '' });
      const buttons = directions.map(([side, label, angle], i) => {
        const button = h('button', `s-scroll-arrow is-${side}`, { type: 'button', 'aria-label': msg(`action.${label}`) });
        button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" transform="rotate(${angle} 12 12)"/></svg>`;
        button.addEventListener('click', () => {
          const direction = i ? 1 : -1;
          viewport.scrollLeft += direction * viewport.clientWidth * 0.8;
          update();
        });
        nav.append(button);
        return button;
      });
      function update() {
        // Учитываем место под стрелками, чтобы они исчезали, когда содержимое снова помещается.
        const max = viewport.scrollWidth - viewport.clientWidth;
        nav.hidden = !viewport.clientWidth || max <= nav.offsetWidth + 1;
        buttons[0].disabled = viewport.scrollLeft <= 1;
        buttons[1].disabled = viewport.scrollLeft >= max - 1;
      }
      viewport.addEventListener('scroll', update, { passive: true });
      syncers.push(update);
      if (scrollSizes) {
        for (const node of [viewport, ...viewport.children]) {
          if (node.classList.contains('seg-ind')) continue;
          scrollUpdates.set(node, update);
          scrollSizes.observe(node, { box: 'border-box' });
        }
      }
      return nav;
    }

    let labelId = 0;
    function row(label, control, when) {
      const title = h('span', 's-label', { id: `setting-label-${++labelId}` }, label);
      const content = control.matches('.seg')
        ? h('div', 's-options', null, [control, scrollArrows(control)])
        : control;
      const r = h('div', 's-row', null, [title, content]);
      // Имя читает тот же переведённый узел; смена языка не пересоздаёт контрол.
      const named = control.matches('[role=switch],[role=slider]') ? [control]
        : control.querySelectorAll('[role=switch],[role=slider]');
      named.forEach(element => element.setAttribute('aria-labelledby', title.id));
      if (when) syncers.push(() => {
        const disabled = !when(settingsState);
        r.classList.toggle('is-dim', disabled);
        r.inert = disabled;
        r.setAttribute('aria-disabled', String(disabled));
      });
      return r;
    }

    // Группа сохраняет нативные summary/details и узлы контролов. Высота временная:
    // после перехода её снова определяет содержимое, включая новый язык и масштаб.
    function disclosure(label, children, attrs) {
      const title = h('summary', 's-group-title', null, label);
      const content = h('div', 's-group-content', null, children);
      const group = h('details', 's-group', attrs, [title, content]);
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      let expanded = false, animation = null, revision = 0;

      function finish() {
        revision++;
        animation?.cancel();
        animation = null;
        group.open = expanded;
        group.classList.toggle('is-expanded', expanded);
        group.classList.remove('is-animating');
        group.style.height = group.style.overflow = '';
      }

      function transition() {
        // Сначала берём отображаемую высоту: быстрый повторный клик разворачивает
        // движение с текущего положения, а не с начала предыдущего перехода.
        const from = group.getBoundingClientRect().height;
        const current = ++revision;
        animation?.cancel();
        animation = null;
        if (reduced.matches || !group.animate || !from) { finish(); return; }
        group.open = true;
        group.style.height = 'auto';
        const style = getComputedStyle(group);
        const to = expanded ? group.getBoundingClientRect().height
          : title.getBoundingClientRect().height + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
        const duration = parseFloat(style.getPropertyValue('--disclosure-duration')) * 1000;
        const easing = style.getPropertyValue('--ease-out').trim();
        group.style.height = `${from}px`;
        group.style.overflow = 'hidden';
        group.classList.add('is-animating');
        group.classList.toggle('is-expanded', expanded);
        animation = group.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration, easing, fill: 'both' });
        animation.finished.then(() => { if (current === revision) finish(); }, () => {});
      }

      title.addEventListener('click', event => {
        event.preventDefault();
        expanded = !expanded;
        transition();
      });
      // Наблюдаем детей, а не анимируемую высоту группы: иначе каждый кадр
      // запускал бы новый переход. Перевод и масштаб могут изменить конечную высоту.
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => { if (animation) transition(); });
        observer.observe(title);
        observer.observe(content);
      }
      reduced.addEventListener('change', () => { if (reduced.matches && animation) finish(); });
      return group;
    }

    return { h, syncers, sync, toggle, segmented, setting, slider, swatches, fontGrid, row, disclosure };
}
