import { createElementFactory } from '../ui/element.js';
// Часы и дата сохраняют собственный DOM и положение; общий цикл приложения вызывает render/step, изменение геометрии передаётся lyrics через callback.
  export function createClock({ settings, runtime, params, reduceMotion, I, Spring, units, onMove }) {
    const $ = (id) => document.getElementById(id);
    const root = document.documentElement;
    const h = createElementFactory(I);

    const pad = (n) => String(n).padStart(2, '0');
    // Часы

    // У часов и даты по два слоя: обычный и смешиваемый с фоном.
    const block = $('focusBlock');
    const clock = { el: $('clock'), date: $('date').parentElement, key: '', hm: '', s: '', dateStr: '',
      els: [$('clockFace'), $('clockBlend')], faces: [] };

    const ROLL_MINUTE = { lift: 0.22, blur: 10, out: 650, in: 1100, gap: 140, stagger: 80 };
    const ROLL_SEC_FULL = { lift: 0.18, blur: 6, out: 360, in: 620, gap: 60, stagger: 60 };
    const ROLL_SEC_SMALL = { lift: 0.4, blur: 3, out: 320, in: 520, gap: 40, stagger: 50 };

    // ?time=HH:MM[:SS] фиксирует время для проверки геометрии цифр в превью.
    const pinned = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(params.get('time') || '');

    function timeParts(d) {
      let h = pinned ? Number(pinned[1]) : d.getHours();
      const m = pinned ? pinned[2] : pad(d.getMinutes());
      const s = pinned ? (pinned[3] || '00') : pad(d.getSeconds());
      if (settings.clock24) return { hm: `${pad(h)}:${m}`, s, suffix: '' };
      const suffix = I.dayPeriod(h >= 12);
      h = h % 12 || 12;
      return { hm: `${pad(h)}:${m}`, s, suffix };
    }

    // Слоты цифр имеют фиксированную ширину по скрытому нулю: смена цифры не сдвигает весь циферблат.
    function makeGroup(parent, str) {
      const slots = [];
      for (const ch of str) {
        if (ch === ':') {
          parent.appendChild(h('span', 'colon', null, ':'));
          slots.push(null);
          continue;
        }
        const slot = h('span', 'slot');
        slot.appendChild(h('span', 'ghost', null, '0'));
        const d = h('span', 'd', null, ch);
        slot.appendChild(d);
        parent.appendChild(slot);
        slots.push({ el: slot, cur: d, ch });
      }
      return slots;
    }

    function buildFace(el, t) {
      el.textContent = '';
      const face = { slots: makeGroup(el, t.hm), secSlots: [], suffix: h('span', 'suffix') };
      if (settings.seconds !== 'off') {
        const g = h('span', `secs ${settings.seconds}`);
        el.appendChild(g);
        face.secSlots = makeGroup(g, `:${t.s}`);
      }
      el.appendChild(face.suffix);
      return face;
    }

    function buildClock(t) {
      clock.faces = clock.els.map((el) => buildFace(el, t));
    }

    // Анимирует изменившиеся цифры с небольшой последовательной задержкой справа налево.
    function roll(slots, str, o) {
      let order = 0;
      const lift = reduceMotion ? 0 : o.lift, blur = reduceMotion ? 0 : o.blur;
      for (let i = str.length - 1; i >= 0; i--) {
        const slot = slots[i], ch = str[i];
        if (!slot || slot.ch === ch) continue;
        const old = slot.cur;
        const nu = h('span', 'd', null, ch);
        slot.el.appendChild(nu);
        slot.cur = nu;
        slot.ch = ch;
        const delay = order++ * o.stagger;
        old.animate(
          [{ transform: 'translateY(0)', opacity: 1, filter: 'blur(0px)' },
           { transform: `translateY(${-lift}em)`, opacity: 0, filter: `blur(${blur}px)` }],
          { duration: o.out, delay, easing: 'cubic-bezier(.55, 0, .7, .3)', fill: 'forwards' },
        ).onfinish = () => old.remove();
        nu.animate(
          [{ transform: `translateY(${lift}em)`, opacity: 0, filter: `blur(${blur}px)` },
           { transform: 'translateY(0)', opacity: 1, filter: 'blur(0px)' }],
          { duration: o.in, delay: delay + o.gap, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' },
        );
        // После замедления вкладки удаляем накопленные промежуточные элементы, оставляя только два актуальных.
        while (slot.el.querySelectorAll('.d').length > 2) slot.el.querySelector('.d').remove();
      }
    }

    function renderClock(force) {
      const now = new Date();
      const t = timeParts(now);
      const key = `${settings.clock24}|${settings.seconds}|${t.hm.length}`;
      if (force || key !== clock.key) {
        buildClock(t);
        clock.key = key;
      } else {
        for (const f of clock.faces) {
          if (t.hm !== clock.hm) roll(f.slots, t.hm, ROLL_MINUTE);
          if (settings.seconds !== 'off' && t.s !== clock.s) {
            roll(f.secSlots, `:${t.s}`, settings.seconds === 'full' ? ROLL_SEC_FULL : ROLL_SEC_SMALL);
          }
        }
      }
      clock.hm = t.hm;
      clock.s = t.s;
      for (const f of clock.faces) {
        f.suffix.textContent = t.suffix;
        f.suffix.classList.toggle('is-off', !t.suffix);
      }

      const ds = I.date(now, { weekday: 'long', day: 'numeric', month: 'long' });
      if (ds !== clock.dateStr) {
        for (const face of clock.date.children) face.textContent = ds;
        clock.dateStr = ds;
      }
    }

    // Параллакс и положение часов

    const par = { x: new Spring(0, 1, 1.6), y: new Spring(0, 1, 1.6), lx: 1, ly: 1 };
    const off = { x: new Spring(0, 1, 0.7), y: new Spring(0, 1, 0.7), lx: 1, ly: 1, set: false };
    // При перетаскивании часы следуют указателю с более быстрым сглаживанием.
    let clockDrag = null;
    window.addEventListener('mousemove', (e) => {
      if (!settings.parallax || runtime.editing) return;
      par.x.target = e.clientX / window.innerWidth - 0.5;
      par.y.target = e.clientY / window.innerHeight - 0.5;
    });

    function updateParallax(dt) {
      // Параллакс отключён в режиме перемещения, чтобы выбранное положение оставалось предсказуемым.
      if (!settings.parallax || runtime.editing) { par.x.target = 0; par.y.target = 0; }
      const x = par.x.step(dt), y = par.y.step(dt);
      // Общий масштаб карточек не меняет ни размер часов, ни амплитуду их параллакса.
      const base = units.k / settings.uiScale;
      const px = -x * 14 * base, py = -y * 10 * base;
      if (Math.abs(px - par.lx) > 0.05 || Math.abs(py - par.ly) > 0.05) {
        root.style.setProperty('--px', `${px.toFixed(2)}px`);
        root.style.setProperty('--py', `${py.toFixed(2)}px`);
        par.lx = px;
        par.ly = py;
      }

      // Настройка смещения ограничена 30% размера экрана в каждом направлении.
      if (clockDrag) {
        const f = 1 - Math.exp(-dt * 28);
        off.x.snap(off.x.x + (clockDrag.x * 0.3 * window.innerWidth - off.x.x) * f);
        off.y.snap(off.y.x + (clockDrag.y * 0.3 * window.innerHeight - off.y.x) * f);
      } else {
        off.x.target = settings.clockX * 0.3 * window.innerWidth;
        off.y.target = settings.clockY * 0.3 * window.innerHeight;
      }
      if (!off.set) { off.x.snap(off.x.target); off.y.snap(off.y.target); off.set = true; }
      const ox = off.x.step(dt), oy = off.y.step(dt);
      if (Math.abs(ox - off.lx) > 0.05 || Math.abs(oy - off.ly) > 0.05) {
        root.style.setProperty('--off-x', `${ox.toFixed(1)}px`);
        root.style.setProperty('--off-y', `${oy.toFixed(1)}px`);
        off.lx = ox;
        off.ly = oy;
        onMove();
      }
    }

    I.subscribe(() => renderClock(false));

    return {
      render: renderClock, step: updateParallax, drag: (p) => { clockDrag = p; },
      offsetX: () => off.x.x, fieldShift: () => [par.x.x * 0.02, -par.y.x * 0.02],
      applySettings() {
        clock.el.classList.toggle('is-off', !settings.showClock);
        block.classList.toggle('no-clock-blend', settings.clockBlend === 0);
        clock.date.classList.toggle('is-off', !settings.showDate);
      },
    };
  }
