import { createScrollMotion } from '../core/motion.js';

const INTERACTIVE = 'button, input, a, label, summary, select, textarea, [contenteditable], [role="slider"], [role="switch"]';
const clamp = (value, max) => Math.max(0, Math.min(max, value));

export function createSettingsScroll(viewport, { h, msg, units }) {
  const thumb = h('i', 's-thumb');
  const bar = h('div', 's-bar', { 'aria-hidden': 'true' }, thumb);
  const edges = [
    [-1, 'top', 'action.scrollToTop', 'M6.5 14.5 12 9l5.5 5.5'],
    [1, 'bottom', 'action.scrollToBottom', 'M6.5 9.5 12 15l5.5-5.5'],
  ].map(([direction, side, key, path]) => {
    const button = h('button', `s-edge is-${side}`, { type: 'button', hidden: '', 'aria-label': msg(key), title: msg(key) });
    button.innerHTML = `<span class="s-edge-arrow"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg></span>`;
    return { direction, side, button };
  });
  const element = h('div', 's-scroll', null, [viewport, bar, ...edges.map(({ button }) => button)]);
  const motion = createScrollMotion(viewport);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const maxScroll = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  let glide = null;
  let drag = null;
  let entering = null;

  function stopGlide() {
    if (!glide) return;
    clearTimeout(glide.wait);
    cancelAnimationFrame(glide.frame);
    glide.edge.button.classList.remove('is-gliding');
    glide = null;
  }

  function update() {
    if (entering) return;
    // clientHeight оболочки включает место под стрелками, так что они сами не удерживают переполнение.
    const available = element.clientHeight;
    const overflow = available > 0 && viewport.scrollHeight - available > 1;
    element.classList.toggle('can-scroll', overflow);
    const height = viewport.clientHeight;
    const content = viewport.scrollHeight;
    const max = content - height;
    const position = viewport.scrollTop;
    for (const edge of edges) {
      const allowed = overflow && (edge.direction > 0 ? position < max - 1 : position > 1);
      edge.button.hidden = !allowed;
      element.classList.toggle(`can-${edge.side}`, allowed);
      if (!allowed && glide?.edge === edge) stopGlide();
    }
    if (!overflow) return;
    const track = bar.clientHeight;
    const thumbHeight = Math.min(track, Math.max(28 * (units.pk || 1), track * height / content));
    thumb.style.height = `${thumbHeight.toFixed(1)}px`;
    thumb.style.transform = `translateY(${(clamp(position / max, 1) * (track - thumbHeight)).toFixed(1)}px)`;
  }

  for (const edge of edges) {
    const { direction, button } = edge;
    function depthAt(y) {
      const rect = button.getBoundingClientRect();
      const fraction = clamp((y - rect.top) / Math.max(1, rect.height), 1);
      return direction > 0 ? fraction : 1 - fraction;
    }

    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'mouse' || drag || entering || button.hidden) return;
      stopGlide();
      const run = { edge, depth: depthAt(event.clientY), last: 0, elapsed: 0, position: 0, wait: 0, frame: 0 };
      glide = run;
      // Пауза отделяет намеренное наведение от движения курсора мимо края.
      run.wait = setTimeout(() => {
        motion.cancel();
        button.classList.add('is-gliding');
        run.position = viewport.scrollTop;
        run.frame = requestAnimationFrame(function step(now) {
          const dt = run.last ? Math.min(0.05, (now - run.last) / 1000) : 0;
          run.last = now;
          run.elapsed += dt;
          const acceleration = reduced.matches ? 1 : Math.min(1, run.elapsed / 0.5);
          const speed = (160 + 640 * run.depth ** 1.5) * acceleration * (units.pk || 1);
          const max = maxScroll();
          // Дробный остаток сохраняется между кадрами, иначе медленный старт округлится до нуля.
          run.position = clamp(run.position + direction * speed * dt, max);
          viewport.scrollTop = run.position;
          if (direction > 0 ? run.position >= max : run.position <= 0) stopGlide();
          else run.frame = requestAnimationFrame(step);
        });
      }, 220);
    });
    button.addEventListener('pointermove', (event) => {
      if (glide?.edge === edge) glide.depth = depthAt(event.clientY);
    });
    button.addEventListener('pointerleave', stopGlide);
    button.addEventListener('click', () => {
      stopGlide();
      motion.to(direction > 0 ? maxScroll() : 0);
    });
  }

  function endDrag() {
    const moved = drag?.moved;
    drag = null;
    bar.classList.remove('is-drag');
    element.classList.remove('is-dragging');
    return moved;
  }

  function scrollByThumb(y, grab) {
    const track = bar.getBoundingClientRect();
    const travel = track.height - thumb.getBoundingClientRect().height;
    viewport.scrollTop = clamp((y - track.top - grab) / Math.max(1, travel), 1) * maxScroll();
  }

  bar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    motion.cancel();
    stopGlide();
    const rect = thumb.getBoundingClientRect();
    const grab = event.clientY >= rect.top && event.clientY <= rect.bottom ? event.clientY - rect.top : rect.height / 2;
    drag = { id: event.pointerId, grab };
    bar.classList.add('is-drag');
    scrollByThumb(event.clientY, grab);
  });
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    motion.cancel();
    stopGlide();
    if (event.defaultPrevented || !element.classList.contains('can-scroll') || event.target.closest(INTERACTIVE)) return;
    drag = { id: event.pointerId, y: event.clientY, top: viewport.scrollTop, moved: false };
  });
  window.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    if (drag.grab !== undefined) {
      scrollByThumb(event.clientY, drag.grab);
      return;
    }
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dy) > 5) {
      drag.moved = true;
      element.classList.add('is-dragging');
    }
    if (drag.moved) viewport.scrollTop = drag.top - dy;
  });
  window.addEventListener('pointerup', (event) => {
    if (drag?.id !== event.pointerId || !endDrag()) return;
    function swallowClick(click) {
      click.stopPropagation();
      click.preventDefault();
    }
    viewport.addEventListener('click', swallowClick, true);
    setTimeout(() => viewport.removeEventListener('click', swallowClick, true), 0);
  });
  window.addEventListener('pointercancel', (event) => {
    if (drag?.id === event.pointerId) endDrag();
  });
  window.addEventListener('blur', () => {
    endDrag();
    stopGlide();
  });

  viewport.addEventListener('scroll', update, { passive: true });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
  observer?.observe(viewport);
  let page = null;
  function observePage(next) {
    if (!observer || page === next) return;
    if (page) observer.unobserve(page);
    page = next;
    if (page) observer.observe(page);
  }

  function reveal(child) {
    if (!viewport.contains(child) || !child.getClientRects().length || !viewport.clientHeight) return;
    const view = viewport.getBoundingClientRect();
    const rect = child.getBoundingClientRect();
    if (!view.height || rect.bottom <= view.bottom) return;
    stopGlide();
    const scale = view.height / viewport.clientHeight;
    const inset = 12 * (units.pk || 1);
    const offset = Math.min((rect.bottom - view.bottom) / scale + inset, (rect.top - view.top) / scale - inset);
    if (offset > 0) motion.by(offset);
  }

  function trackEntrance(animation) {
    entering = animation;
    // Смещение входящей вкладки не должно на миг показать полосу на короткой странице.
    const landed = () => {
      if (entering !== animation) return;
      entering = null;
      update();
    };
    animation.finished.then(landed, landed);
  }

  function cancel() {
    motion.cancel();
    stopGlide();
    endDrag();
    entering?.cancel();
    entering = null;
  }

  return { element, reveal, update, observePage, trackEntrance, cancel };
}
