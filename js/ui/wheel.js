import { clamp } from '../core/math.js';
// Колесо для выбора значения мышью с инерцией и фиксацией на ближайшем делении.
export function createWheel({ h, I, Spring }) {
  const mod = (a, n) => ((a % n) + n) % n;

  return class Wheel {
    constructor(values, { wrap = true, cls = '', ghost = '00' } = {}) {
      this.values = values;
      this.n = values.length;
      this.wrap = wrap;
      this.el = h('div', `wheel ${cls}`, null, h('span', 'wheel-ghost', null, ghost));
      this.rows = [-2, -1, 0, 1, 2].map(() => this.el.appendChild(h('span', 'wheel-row')));
      this.pos = new Spring(0, 1, 0.3);
      this.onChange = null;
      this.sig = '';
      this.el.addEventListener('pointerdown', (e) => this.down(e));
    }

    get index() { return this.wrap ? mod(Math.round(this.pos.target), this.n) : clamp(Math.round(this.pos.target), 0, this.n - 1); }
    get value() { return this.values[this.index]; }

    // Выбирает кратчайшее смещение по циклической шкале.
    to(i, snap) {
      let t = i;
      if (this.wrap) t = Math.round(this.pos.target) + mod(i - Math.round(this.pos.target) + this.n / 2, this.n) - this.n / 2;
      if (snap) this.pos.snap(t);
      else this.pos.target = t;
      this.changed();
    }

    nudge(d) {
      let t = Math.round(this.pos.target) + d;
      if (!this.wrap) t = clamp(t, 0, this.n - 1);
      this.pos.target = t;
      this.changed();
    }

    changed() { if (this.onChange) this.onChange(); }

    rowPx() { return parseFloat(getComputedStyle(this.el).fontSize) * 0.9; }

    down(e) {
      e.preventDefault();
      const y0 = e.clientY, p0 = this.pos.x, px = this.rowPx();
      let moved = false, lastY = y0, lastT = performance.now(), v = 0;
      const move = (ev) => {
        if (Math.abs(ev.clientY - y0) > 4) moved = true;
        if (!moved) return;
        const t = performance.now(), dt = Math.max(1, t - lastT) / 1000;
        v = 0.7 * v + 0.3 * (-(ev.clientY - lastY) / px / dt);
        lastY = ev.clientY;
        lastT = t;
        let p = p0 - (ev.clientY - y0) / px;
        if (!this.wrap) p = clamp(p, -0.4, this.n - 0.6);
        this.pos.snap(p);
      };
      const up = (ev) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        if (!moved) {
          const r = this.el.getBoundingClientRect(), dy = ev.clientY - (r.top + r.height / 2);
          if (Math.abs(dy) > px * 0.45) this.nudge(Math.sign(dy));
          return;
        }
        // Инерция зависит от скорости отпускания; остановленное перетаскивание только выравнивается по делению.
        if (performance.now() - lastT > 90) v = 0;
        let t = Math.round(this.pos.x + clamp(v, -24, 24) * 0.1);
        if (!this.wrap) t = clamp(t, 0, this.n - 1);
        this.pos.target = t;
        this.changed();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    }

    step(dt) {
      const p = this.pos.step(dt);
      // Периодическая нормализация индекса предотвращает рост значений после многих оборотов.
      if (this.wrap && Math.abs(this.pos.target) > this.n * 4 && Math.abs(p - this.pos.target) < 0.001) {
        const shift = this.n * Math.round(this.pos.target / this.n);
        this.pos.x -= shift;
        this.pos.target -= shift;
      }
      this.render();
    }

    render() {
      const p = this.pos.x, base = Math.round(p);
      const sig = `${p.toFixed(4)}|${I.language}`;
      if (sig === this.sig) return;
      this.sig = sig;
      this.rows.forEach((r, j) => {
        const i = base + j - 2, off = i - p, a = Math.abs(off);
        const v = this.wrap ? this.values[mod(i, this.n)] : i >= 0 && i < this.n ? this.values[i] : '';
        const label = v === 'AM' || v === 'PM' ? I.dayPeriod(v === 'PM') : String(v);
        if (r.textContent !== label) r.textContent = label;
        const y = Math.sign(off) * (0.9 * Math.min(a, 1) + 0.62 * Math.max(a - 1, 0));
        const s = 1 - 0.4 * Math.min(a, 1) - 0.14 * Math.max(a - 1, 0);
        const o = a <= 1 ? 1 - 0.66 * a : Math.max(0, 0.34 * (2 - a));
        r.style.transform = `translateY(${y.toFixed(3)}em) scale(${s.toFixed(3)})`;
        r.style.opacity = o.toFixed(3);
        r.style.filter = a < 0.05 ? 'none' : `blur(${(Math.min(a, 1.6) * 2.2).toFixed(2)}px)`;
      });
    }
  };
}
