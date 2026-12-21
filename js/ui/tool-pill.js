import { createElementFactory } from './element.js';
import { clamp, lerp, smooth } from '../core/math.js';
const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export function fromHTML(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function load(key, base) {
  try { return Object.assign(base, JSON.parse(localStorage.getItem(key) || '{}')); } catch (err) { return base; }
}
export function store(key, obj) {
  try { localStorage.setItem(key, JSON.stringify(obj)); } catch (err) { }
}

// Общий каркас карточек и локальные операции хранения; создание каркаса не запускает воду или Помодоро.
  export function createToolPill({ I, gear: createGear, Spring, units: scaleUnits, runtime: runtimeState, shot }) {
    const h = createElementFactory(I);

    // Общая раскрывающаяся карточка. Пружины размера и прозрачности позволяют сменить направление наведения без резкого скачка. Положение рассчитывает layout.js.

    class ToolPill {
      constructor({ kind, cardW, cardH, icon, page }) {
        this.kind = kind;
        this.cardW = cardW;
        this.cardH = cardH;
        this.wrap = h('div', 'tool-wrap', { 'data-pos': 'bottom' });
        this.el = h('div', 'tool-pill glass is-hidden', { 'data-kind': kind });
        this.halo = h('div', 'tp-halo');
        this.icon = h('div', 'tp-icon');
        this.icon.append(icon);
        this.value = h('span', 'tp-value');
        this.compact = h('div', 'tp-compact', null, this.value);
        this.card = h('div', 'tp-card');
        if (page) {
          this.card.append(createGear(page));
          this.card.classList.add('has-gear');
        }
        this.el.append(this.halo, this.icon, this.compact, this.card);
        this.wrap.append(this.el);
        document.body.insertBefore(this.wrap, document.getElementById('settingsWrap'));

        this.e = new Spring(0, 0.8, 0.4);
        // Высота меняется плавно при переключении внутреннего представления.
        this.ch = new Spring(cardH, 1, 0.42);
        this.oc = 1;
        this.ok = 0;
        this.cw = 84;
        this.shown = false;
        this.hovered = false;
        this.leaveDelay = 120;
        this.until = 0;
        this.sig = '';
        this.Wpx = 0;
        this.Hpx = 0;
        this.prepareCard = null;

        let out = 0;
        this.el.addEventListener('mouseenter', () => {
          clearTimeout(out);
          this.hovered = true;
          this.alert(false);
        });
        this.el.addEventListener('mouseleave', () => {
          clearTimeout(out);
          out = setTimeout(() => { this.hovered = false; }, this.leaveDelay);
        });
      }

      measure() {
        this.cw = Math.max(40, 36 + this.compact.offsetWidth / (scaleUnits.k || 1));
        this.sig = '';
      }

      show(v) {
        if (v === this.shown) return;
        this.shown = v;
        this.el.classList.toggle('is-hidden', !v);
        if (!v) this.hovered = false;
        else this.measure();
      }

      announce(ms) { this.until = performance.now() + ms; }

      // Ширины закрытого и раскрытого состояния нужны ряду для проверки вместимости.
      compactPx() { return this.cw * scaleUnits.k; }
      openPx() { return this.cardW * scaleUnits.k; }

      alert(on) { this.el.classList.toggle('is-alert', !!on); }

      // maxHeight ограничивает оболочку в единицах интерфейса, сохраняя масштаб её содержимого.
      layout(dt, maxHeight = this.cardH) {
        const k = scaleUnits.k;
        // В режиме перемещения все карточки удерживаются свёрнутыми.
        const target = this.shown && !runtimeState.editing && (this.hovered || performance.now() < this.until) ? 1 : 0;
        if (target && this.prepareCard) {
          const prepare = this.prepareCard;
          this.prepareCard = null;
          prepare();
        }
        this.e.target = target;
        const e = this.e.step(dt), ec = clamp(e, 0, 1);
        const cardH = Math.min(this.cardH, maxHeight);
        this.ch.target = cardH;
        if (!target && e < 0.01) this.ch.snap(cardH);
        const ch = Math.min(this.ch.step(dt), cardH);
        const opening = target > 0.5;
        const ease = (c, t) => (shot ? t : c + (t - c) * (1 - Math.exp(-dt * 22)));
        this.oc = ease(this.oc, opening ? 1 - smooth(0.02, 0.35, e) : 1 - smooth(0.3, 0.65, e));
        this.ok = ease(this.ok, opening ? smooth(0.35, 0.85, e) : smooth(0.66, 0.96, e));

        const sig = `${e.toFixed(4)}|${ch.toFixed(2)}|${this.cw.toFixed(1)}|${k}|${this.oc.toFixed(3)}|${this.ok.toFixed(3)}`;
        if (sig === this.sig) return;
        this.sig = sig;

        const W = lerp(this.cw, this.cardW, e) * k, H = lerp(40, ch, e) * k;
        const R = Math.min(H / 2, lerp(20, 26, ec) * k);
        const s = this.el.style;
        s.width = `${W.toFixed(2)}px`;
        s.height = `${H.toFixed(2)}px`;
        s.borderRadius = `${R.toFixed(2)}px`;
        this.Wpx = W;
        this.Hpx = H;

        const is = lerp(20, 30, e) * k, ip = lerp(10, 16, ec) * k;
        const i = this.icon.style;
        i.width = i.height = `${is.toFixed(2)}px`;
        i.transform = `translate(${ip.toFixed(2)}px, ${ip.toFixed(2)}px)`;

        const c = this.compact.style;
        c.opacity = this.oc.toFixed(3);
        c.visibility = this.oc < 0.01 ? 'hidden' : 'visible';
        c.transform = `translateX(${((1 - this.oc) * 6 * k).toFixed(2)}px)`;

        const d = this.card.style;
        d.opacity = this.ok.toFixed(3);
        d.visibility = this.ok < 0.01 ? 'hidden' : 'visible';
        d.pointerEvents = this.ok > 0.6 ? 'auto' : 'none';
        d.transform = `translateY(${((1 - this.ok) * 6 * k).toFixed(2)}px)`;
      }
    }

    return { ToolPill, h };
}
