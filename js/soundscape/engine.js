// Самодостаточный синтезатор: функция сериализуется в AudioWorklet и не должна замыкаться на внешние helpers.
  export function scapeEngine(sr) {
    const TAU = Math.PI * 2;
    let seed = (Math.random() * 4294967295) >>> 0 || 1;
    const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
    const wn = () => rnd() * 2 - 1;
    const range = (a, b) => a + (b - a) * rnd();
    const logr = (a, b) => a * Math.pow(b / a, rnd());
    const db = (d) => Math.pow(10, d / 20);
    const panL = (p) => Math.cos((p + 1) * Math.PI / 4);
    const panR = (p) => Math.sin((p + 1) * Math.PI / 4);
    // Интервал пуассоновского потока: -ln(U)/rate секунд переводится в число отсчётов.
    const wait = (rate) => (rate > 1e-6 ? (-Math.log(1 - rnd()) / rate) * sr : 1e12);

    // Базовые фильтры и шумы

    // Биквад по формулам RBJ: низко-, высокочастотный или полосовой фильтр с единичным пиком.
    class BQ {
      constructor(type, f, q) { this.type = type; this.z1 = 0; this.z2 = 0; this.tune(f, q); }
      tune(f, q) {
        const w = TAU * Math.min(f, sr * 0.45) / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * q), a0 = 1 + al;
        if (this.type === 'lp') { this.b1 = (1 - cs) / a0; this.b0 = this.b2 = this.b1 / 2; }
        else if (this.type === 'hp') { this.b1 = -(1 + cs) / a0; this.b0 = this.b2 = -this.b1 / 2; }
        else { this.b0 = al / a0; this.b1 = 0; this.b2 = -this.b0; }
        this.a1 = -2 * cs / a0;
        this.a2 = (1 - al) / a0;
      }
      run(x) {
        const y = this.b0 * x + this.z1;
        this.z1 = this.b1 * x - this.a1 * y + this.z2;
        this.z2 = this.b2 * x - this.a2 * y;
        return y;
      }
    }

    // Розовый шум по фильтру Paul Kellet: несколько рекурсивных звеньев приближают спектр 1/f.
    class Pink {
      constructor() { this.b0 = this.b1 = this.b2 = this.b3 = this.b4 = this.b5 = this.b6 = 0; }
      run() {
        const w = wn();
        this.b0 = 0.99886 * this.b0 + w * 0.0555179;
        this.b1 = 0.99332 * this.b1 + w * 0.0750759;
        this.b2 = 0.969 * this.b2 + w * 0.153852;
        this.b3 = 0.8665 * this.b3 + w * 0.3104856;
        this.b4 = 0.55 * this.b4 + w * 0.5329522;
        this.b5 = -0.7616 * this.b5 - w * 0.016898;
        const y = this.b0 + this.b1 + this.b2 + this.b3 + this.b4 + this.b5 + this.b6 + w * 0.5362;
        this.b6 = w * 0.115926;
        return y * 0.11;
      }
    }

    // Броуновский шум — случайное блуждание с утечкой, ограничивающей накопление постоянной составляющей.
    class Brown {
      constructor() { this.y = 0; }
      run() { this.y = (this.y + 0.02 * wn()) / 1.02; return this.y * 3.5; }
    }

    // Генерирует плавный случайный модулятор 0–1 с заданной средней скоростью изменения.
    class Drift {
      constructor(rate) { this.rate = rate; this.a = rnd(); this.b = rnd(); this.t = rnd(); }
      step(dt) {
        this.t += dt * this.rate;
        while (this.t >= 1) { this.t -= 1; this.a = this.b; this.b = rnd(); }
        const s = this.t * this.t * (3 - 2 * this.t);
        return this.a + (this.b - this.a) * s;
      }
    }

    // Плотную россыпь мелких ударов моделируют случайные импульсы, возбуждающие несколько резонансов.
    class Patter {
      constructor(freqs, qs) { this.f = freqs.map((f, i) => new BQ('bp', f, qs[i])); }
      run(p) {
        const n = this.f.length;
        let hit = -1, a = 0;
        if (rnd() < p) { hit = Math.floor(rnd() * n); const m = rnd(); a = (rnd() < 0.5 ? -1 : 1) * m * m; }
        let y = 0;
        for (let j = 0; j < n; j++) y += this.f[j].run(j === hit ? a : 0);
        return y;
      }
    }

    // Короткие звуковые события

    // Импульс шума возбуждает затухающий резонанс: общий примитив капли, треска и камешка.
    class Tick {
      start(at, f, q, decay, amp, p) {
        const w = TAU * Math.min(f, sr * 0.45) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al;
        this.b0 = al / a0; this.a1 = -2 * Math.cos(w) / a0; this.a2 = (1 - al) / a0;
        this.z1 = this.z2 = 0;
        this.env = amp;
        this.k = Math.exp(-1 / (decay * sr));
        this.n = Math.ceil((7 * decay + (7 * q) / (Math.PI * f)) * sr);
        this.gl = panL(p); this.gr = panR(p);
        this.at = at;
      }
    }

    // Пузырёк по van den Doel (2005), Moss и др. (2010): частота Миннарта f0 приблизительно равна 3/r при r в метрах; затухание β = 0.043f0 + 0.0014f0^1.5, частота повышается как f0(1+ξβt).
    class Bubble {
      start(at, f0, amp, xi, p) {
        f0 = Math.min(f0, sr * 0.42);
        const beta = 0.043 * f0 + 0.0014 * Math.pow(f0, 1.5);
        this.ph = 0;
        this.w = TAU * f0 / sr;
        this.dw = (TAU * f0 * xi * beta) / (sr * sr);
        this.amp = amp;
        this.k = Math.exp(-beta / sr);
        this.n = Math.ceil((6.9 / beta) * sr);
        this.gl = panL(p); this.gr = panR(p);
        this.at = at;
      }
    }

    class Pool {
      constructor(Kind, max) { this.act = []; this.free = []; for (let i = 0; i < max; i++) this.free.push(new Kind()); }
      get() { const v = this.free.pop(); if (v) this.act.push(v); return v; }
      done(j) { const A = this.act, v = A[j]; A[j] = A[A.length - 1]; A.pop(); this.free.push(v); }
    }

    // Очередь голосов поддерживает задержку до начала события, включая следующие аудиоблоки.
    function runTicks(P, L, R, n) {
      const A = P.act;
      for (let j = A.length - 1; j >= 0; j--) {
        const v = A[j];
        if (v.at >= n) { v.at -= n; continue; }
        const b0 = v.b0, a1 = v.a1, a2 = v.a2, k = v.k, gl = v.gl, gr = v.gr;
        let env = v.env, z1 = v.z1, z2 = v.z2;
        const s = v.at, e = Math.min(n, s + v.n);
        for (let i = s; i < e; i++) {
          const x = wn() * env;
          env *= k;
          const y = b0 * x + z1;
          z1 = -a1 * y + z2;
          z2 = -b0 * x - a2 * y;
          L[i] += y * gl;
          R[i] += y * gr;
        }
        v.n -= e - s; v.at = 0; v.env = env; v.z1 = z1; v.z2 = z2;
        if (v.n <= 0) P.done(j);
      }
    }

    function runBubbles(P, L, R, n) {
      const A = P.act;
      for (let j = A.length - 1; j >= 0; j--) {
        const v = A[j];
        if (v.at >= n) { v.at -= n; continue; }
        const k = v.k, dw = v.dw, gl = v.gl, gr = v.gr;
        let ph = v.ph, w = v.w, amp = v.amp;
        const s = v.at, e = Math.min(n, s + v.n);
        for (let i = s; i < e; i++) {
          const y = Math.sin(ph) * amp;
          ph += w; w += dw; amp *= k;
          L[i] += y * gl;
          R[i] += y * gr;
        }
        v.n -= e - s; v.at = 0; v.ph = ph; v.w = w; v.amp = amp;
        if (v.n <= 0) P.done(j);
      }
    }

    // Вызывает все события пуассоновского потока, попавшие в текущий блок.
    function events(o, key, rate, n, fire) {
      let t = o[key] || 0;
      if (t > 1e11) t = wait(rate);
      while (t < n) { fire(Math.max(0, Math.floor(t))); t += wait(rate); }
      o[key] = t - n;
    }

    // Модель дождя

    // Наборы параметров одной модели дождя: дальний шум, плотный стук, отдельные капли, пузырьки, близкие потёки и фильтрация стеной. gain выравнивает относительный уровень пресетов.
    const RAIN = {
      // Основной пресет Day on Display; интенсивность и приглушение меняются настройками интерфейса.
      dodDefault: {
        swell: 0.25, bedF: 1200, bedQ: 0.45, bed: 0.9, airF: 7000, air: 0.05, lowF: 170, low: 0,
        patF: [1200, 1884, 2916], patQ: [2.85, 3.05, 2.85], patRate: 2810, patter: 1.75,
        dropRate: 79, dropF: [800, 4750], dropQ: [0.7, 5], dropDecay: [0.0015, 0.006], dropDb: [3, 29], drops: 4.45,
        dropBubble: 0, bubR: [0.9, 1.8], plinkRate: 0, plinkR: [0.9, 4], plinks: 0.4,
        drips: [{ f: 1690, every: 3, jit: [0.91, 1.2], p: -0.55 }, { f: 1318, every: 4.35, jit: [0.91, 1.2], p: 0.5 }], drip: 0.74,
        muffle: 5474, gain: 1.514,
      },
      a: {
        swell: 0.4, bedF: 2500, bedQ: 0.45, bed: 1, airF: 7000, air: 0.058, lowF: 170, low: 0.56,
        patF: [1600, 2900, 5200], patQ: [2.4, 2.6, 2.2], patRate: 1100, patter: 3,
        dropRate: 48, dropF: [1100, 8500], dropQ: [1.2, 4.5], dropDecay: [0.0008, 0.005], dropDb: [0, 34], drops: 2.5,
        dropBubble: 0.2, bubR: [0.9, 2.6], plinkRate: 7, plinkR: [1.1, 3.6], plinks: 1.26,
        drips: [{ f: 1180, every: 1.7, jit: [0.75, 1.3], p: -0.62 }, { f: 860, every: 2.9, jit: [0.75, 1.3], p: 0.5 }], drip: 1.6,
        muffle: 0, gain: 1,
      },
      // Более редкие мягкие капли и близкие потёки.
      b: {
        swell: 0.4, bedF: 2700, bedQ: 0.5, bed: 1, airF: 7500, air: 0.07, lowF: 170, low: 0.45,
        patF: [2800, 4400, 6800], patQ: [1.4, 1.5, 1.4], patRate: 1300, patter: 2.6,
        dropRate: 40, dropF: [2600, 9500], dropQ: [0.8, 2.2], dropDecay: [0.0015, 0.006], dropDb: [8, 32], drops: 2.6,
        dropBubble: 0.04, bubR: [0.9, 1.8], plinkRate: 1.2, plinkR: [0.9, 2.2], plinks: 1.1,
        drips: [{ f: 1450, every: 5, jit: [0.35, 2.4], p: -0.55 }], drip: 1.1,
        muffle: 0, gain: 0.99,
      },
      // Плотный ливень с малым числом различимых отдельных событий.
      c: {
        swell: 0.3, bedF: 2400, bedQ: 0.4, bed: 1.25, airF: 7000, air: 0.11, lowF: 200, low: 0.8,
        patF: [2600, 4200, 6400], patQ: [1.2, 1.3, 1.2], patRate: 2600, patter: 2.2,
        dropRate: 24, dropF: [3000, 9000], dropQ: [0.8, 1.8], dropDecay: [0.002, 0.006], dropDb: [12, 34], drops: 2,
        dropBubble: 0.02, bubR: [0.9, 1.8], plinkRate: 0.8, plinkR: [0.9, 2], plinks: 1,
        drips: [], drip: 0,
        muffle: 0, gain: 0.733,
      },
      // Дождь по листве с высокими лёгкими ударами.
      d: {
        swell: 0.45, bedF: 3200, bedQ: 0.55, bed: 0.8, airF: 8000, air: 0.09, lowF: 160, low: 0.3,
        patF: [3400, 5200, 7600], patQ: [1.1, 1.2, 1.1], patRate: 1800, patter: 3.6,
        dropRate: 70, dropF: [3500, 10000], dropQ: [0.7, 1.5], dropDecay: [0.001, 0.004], dropDb: [10, 36], drops: 2.4,
        dropBubble: 0, bubR: [0.9, 1.8], plinkRate: 0.3, plinkR: [0.9, 1.8], plinks: 0.9,
        drips: [{ f: 1700, every: 7, jit: [0.3, 2.5], p: 0.4 }], drip: 0.8,
        muffle: 0, gain: 0.851,
      },
      // Редкие тихие капли на фоне слабого шума.
      e: {
        swell: 0.5, bedF: 2800, bedQ: 0.5, bed: 0.6, airF: 7500, air: 0.05, lowF: 160, low: 0.25,
        patF: [2900, 4600, 7000], patQ: [1.4, 1.5, 1.4], patRate: 450, patter: 2.8,
        dropRate: 18, dropF: [2400, 9000], dropQ: [0.9, 2.4], dropDecay: [0.0015, 0.006], dropDb: [4, 30], drops: 3,
        dropBubble: 0.05, bubR: [0.9, 1.8], plinkRate: 1, plinkR: [0.9, 2.2], plinks: 1.1,
        drips: [{ f: 1350, every: 6, jit: [0.3, 2.2], p: -0.5 }], drip: 1,
        muffle: 0, gain: 1.496,
      },
      // Комнатное прослушивание: общий дождь приглушается стеной.
      f: {
        swell: 0.35, bedF: 2000, bedQ: 0.5, bed: 1.1, airF: 7000, air: 0.02, lowF: 200, low: 0.9,
        patF: [2600, 3800, 5600], patQ: [1.2, 1.3, 1.2], patRate: 1500, patter: 2.4,
        dropRate: 30, dropF: [2500, 8000], dropQ: [0.8, 1.8], dropDecay: [0.0015, 0.005], dropDb: [8, 32], drops: 2.4,
        dropBubble: 0.03, bubR: [0.9, 1.8], plinkRate: 0.8, plinkR: [0.9, 2.2], plinks: 1,
        drips: [{ f: 1250, every: 4.5, jit: [0.35, 2.3], p: 0.55 }], drip: 1.4,
        muffle: 2600, gain: 1.641,
      },
    };

    class Rain {
      constructor() {
        this.pL = new Pink(); this.pR = new Pink(); this.bL = new Brown(); this.bR = new Brown();
        this.bedL = new BQ('bp', 2300, 0.45); this.bedR = new BQ('bp', 2700, 0.45);
        this.airL = new BQ('hp', 7000, 0.6); this.airR = new BQ('hp', 7400, 0.6);
        this.lowL = new BQ('lp', 170, 0.6); this.lowR = new BQ('lp', 190, 0.6);
        this.muL = new BQ('lp', 2600, 0.6); this.muR = new BQ('lp', 2600, 0.6);
        this.swellD = new Drift(0.06);
        this.gust = new Drift(0.4);
        this.ticks = new Pool(Tick, 96);
        this.bubbles = new Pool(Bubble, 48);
        this.nx = {};
        this.I = 0.8;
        this.W = 1;
        this.dy = { stage: 'rest', s: 0, t: range(60, 240), from: 0, to: 0, dur: 1 };
        this.use(RAIN.dodDefault);
      }
      // Модулятор интенсивности чередует нарастание, удержание и возврат к базовому уровню. Изменения разделены случайными интервалами, чтобы не образовывался короткий слышимый цикл.
      surge(dt) {
        const d = this.dy;
        const ramp = (stage, to, dur) => { d.stage = stage; d.from = d.s; d.to = to; d.dur = d.t = dur; };
        if (!this.p.dynamic && (d.stage === 'rise' || d.stage === 'hold')) ramp('fall', 0, 20);
        d.t -= dt;
        if (d.t <= 0) {
          if (d.stage === 'rest') {
            if (this.p.dynamic) {
              const up = rnd() < 0.6;
              ramp('rise', (up ? 1 : -0.7) * range(0.45, 1), up ? range(4, 12) : range(10, 25));
            } else d.t = 30;
          } else if (d.stage === 'rise') { d.stage = 'hold'; d.t = range(30, 150); }
          else if (d.stage === 'hold') ramp('fall', 0, range(20, 60));
          else { d.stage = 'rest'; d.t = range(150, 480); d.s = 0; }
        }
        if (d.stage === 'rise' || d.stage === 'fall') {
          const x = clamp(1 - d.t / d.dur, 0, 1), e = x * x * (3 - 2 * x);
          d.s = d.from + (d.to - d.from) * e;
        }
        return d.s;
      }
      // Меняет параметры работающего дождя без пересоздания фильтров и сброса расписания капель.
      use(p) {
        this.p = p;
        this.bedL.tune(p.bedF * 0.92, p.bedQ); this.bedR.tune(p.bedF * 1.08, p.bedQ);
        this.airL.tune(p.airF, 0.6); this.airR.tune(p.airF * 1.06, 0.6);
        this.lowL.tune(p.lowF, 0.6); this.lowR.tune(p.lowF * 1.1, 0.6);
        if (p.muffle) { this.muL.tune(p.muffle, 0.6); this.muR.tune(p.muffle * 1.05, 0.6); }
        this.mf = p.muffle;
        if (this.patL && this.patL.f.length === p.patF.length) {
          p.patF.forEach((f, j) => { this.patL.f[j].tune(f, p.patQ[j]); this.patR.f[j].tune(f * 1.08, p.patQ[j]); });
        } else {
          this.patL = new Patter(p.patF, p.patQ);
          this.patR = new Patter(p.patF.map((f) => f * 1.08), p.patQ);
        }
        const was = this.drips || [];
        this.drips = p.drips.map((d, i) => Object.assign({}, d, { t: was[i] ? was[i].t : sr * (0.7 + 1.3 * i + rnd()) }));
        this.g = { bed: p.bed, air: p.air, low: p.low, patter: p.patter, drops: p.drops, plinks: p.plinks, drips: p.drip };
      }
      block(L, R, n) {
        const dt = n / sr, G = this.g, p = this.p, I0 = this.I;
        const I1 = clamp(1 - p.swell + p.swell * this.swellD.step(dt) * (0.8 + 0.4 * this.gust.step(dt)), 0, 1);
        this.I = I1;
        // Общий порыв одновременно усиливает слои и немного ослабляет приглушение стеной.
        const s = this.surge(dt), W0 = this.W, W1 = Math.max(0.3, 1 + 0.6 * s);
        this.W = W1;
        if (p.muffle) {
          const f = p.muffle * (1 + 0.12 * s);
          if (Math.abs(f - this.mf) > 1) { this.muL.tune(f, 0.6); this.muR.tune(f * 1.05, 0.6); this.mf = f; }
        }

        // Близкие удары по разным поверхностям имеют собственные резонансы; часть возбуждает пузырьки.
        events(this.nx, 'drop', p.dropRate * I1 * I1 * Math.max(0.2, 1 + 0.75 * s), n, (at) => {
          const v = this.ticks.get();
          if (!v) return;
          const amp = db(-range(p.dropDb[0], p.dropDb[1])) * G.drops, pan = range(-0.95, 0.95);
          v.start(at, logr(p.dropF[0], p.dropF[1]), range(p.dropQ[0], p.dropQ[1]), logr(p.dropDecay[0], p.dropDecay[1]), amp, pan);
          if (rnd() < p.dropBubble) {
            const b = this.bubbles.get();
            if (b) b.start(at, 3000 / range(p.bubR[0], p.bubR[1]), amp * range(0.3, 0.7), range(0.08, 0.3), pan);
          }
        });
        events(this.nx, 'plink', p.plinkRate * I1, n, (at) => {
          const b = this.bubbles.get();
          if (b) b.start(at, 3000 / range(p.plinkR[0], p.plinkR[1]), db(-range(4, 26)) * G.plinks, range(0.1, 0.28), range(-0.8, 0.8));
        });
        for (const d of this.drips) {
          if (d.t < n) {
            const at = Math.max(0, Math.floor(d.t));
            if (rnd() > 0.08) {
              const b = this.bubbles.get(), v = this.ticks.get();
              if (b) b.start(at, d.f * range(0.94, 1.06), 0.5 * G.drips, range(0.15, 0.25), d.p);
              if (v) v.start(at, 3200, 1.5, 0.0007, 0.22 * G.drips, d.p);
            }
            d.t += d.every * range(d.jit[0], d.jit[1]) * (1 - 0.3 * Math.max(0, s)) * sr;
          }
          d.t -= n;
        }

        const pp = ((p.patRate * (I0 + I1)) / 2 / sr) * Math.max(0.25, 1 + 0.8 * s);
        const dI = (I1 - I0) / n, dW = (W1 - W0) / n;
        let I = I0, W = W0;
        for (let i = 0; i < n; i++, I += dI, W += dW) {
          const bed = G.bed * (0.55 + 0.45 * I) * W, low = G.low * I * I * W, air = G.air * I * W;
          L[i] += this.bedL.run(this.pL.run()) * bed + this.lowL.run(this.bL.run()) * low + this.airL.run(wn()) * air + this.patL.run(pp) * G.patter;
          R[i] += this.bedR.run(this.pR.run()) * bed + this.lowR.run(this.bR.run()) * low + this.airR.run(wn()) * air + this.patR.run(pp) * G.patter;
        }
        runTicks(this.ticks, L, R, n);
        runBubbles(this.bubbles, L, R, n);
        const gain = p.gain;
        if (p.muffle) for (let i = 0; i < n; i++) { L[i] = this.muL.run(L[i]) * gain; R[i] = this.muR.run(R[i]) * gain; }
        else if (gain !== 1) for (let i = 0; i < n; i++) { L[i] *= gain; R[i] *= gain; }
      }
    }

    // Модель ручья

    // Параметры ручья задают группы пузырьков, их размеры, изменение частоты при всплытии, шум потока, глубину, брызги и расстояние.
    const STREAM = {
      // Основной пресет использует горный ручей без дополнительных брызг и бульканья; интенсивность и расстояние меняются настройками.
      dodDefault: {
        spots: 3, spread: 1.1, burst: 3.4, flow: 0.12, rate: 80, cluster: 1, rMin: 0.5, rMax: 5.505, rise: 0.3, babble: 1,
        glugRate: 0.65, glugR: 10, glug: 1, rushF: 1100, rushQ: 0.5, rush: 0.5, deepF: 280, deep: 0.25,
        sprayF: 5000, sprayRate: 1.8, spray: 0, gurF: 500, gurQ: 7, gurgle: 0, distance: 6744, gain: 1.265,
      },
      a: {
        spots: 3, spread: 1, burst: 2.6, flow: 0.08, rate: 95, cluster: 1, rMin: 0.7, rMax: 6.5, rise: 0.32, babble: 1,
        glugRate: 0.7, glugR: 11, glug: 1.1, rushF: 770, rushQ: 0.55, rush: 0.35, deepF: 250, deep: 0.22,
        sprayF: 5400, sprayRate: 1.3, spray: 0.14, gurF: 440, gurQ: 7, gurgle: 0.37, distance: 0, gain: 1,
      },
      // Мягкий ручей с редкими пузырьками и более плотным нижним слоем.
      b: {
        spots: 2, spread: 0.8, burst: 1.8, flow: 0.06, rate: 55, cluster: 0.6, rMin: 0.9, rMax: 5, rise: 0.15, babble: 0.9,
        glugRate: 0.3, glugR: 10, glug: 0.8, rushF: 650, rushQ: 0.5, rush: 0.45, deepF: 220, deep: 0.25,
        sprayF: 5800, sprayRate: 1, spray: 0.06, gurF: 400, gurQ: 6, gurgle: 0.3, distance: 0, gain: 1.413,
      },
      // Быстрый поток с яркими пузырьками и брызгами.
      c: {
        spots: 3, spread: 1.1, burst: 3.4, flow: 0.12, rate: 150, cluster: 1, rMin: 0.5, rMax: 5.5, rise: 0.3, babble: 1,
        glugRate: 1, glugR: 10, glug: 1, rushF: 1100, rushQ: 0.5, rush: 0.5, deepF: 280, deep: 0.25,
        sprayF: 5000, sprayRate: 1.8, spray: 0.25, gurF: 500, gurQ: 7, gurgle: 0.35, distance: 0, gain: 0.851,
      },
      // Небольшой близкий поток воды.
      d: {
        spots: 1, spread: 0.5, burst: 2.2, flow: 0.1, rate: 45, cluster: 0.9, rMin: 0.6, rMax: 3.2, rise: 0.35, babble: 1.2,
        glugRate: 0, glugR: 9, glug: 0, rushF: 1400, rushQ: 0.6, rush: 0.12, deepF: 200, deep: 0.05,
        sprayF: 6000, sprayRate: 1, spray: 0.05, gurF: 600, gurQ: 8, gurgle: 0.1, distance: 0, gain: 3.936,
      },
      // Широкий глубокий поток с преобладанием нижнего шума.
      e: {
        spots: 3, spread: 1.2, burst: 1.5, flow: 0.05, rate: 40, cluster: 0.5, rMin: 1.2, rMax: 8, rise: 0.12, babble: 0.7,
        glugRate: 0.5, glugR: 12, glug: 0.9, rushF: 550, rushQ: 0.45, rush: 0.75, deepF: 300, deep: 0.45,
        sprayF: 5000, sprayRate: 0.8, spray: 0.08, gurF: 350, gurQ: 5, gurgle: 0.45, distance: 0, gain: 0.832,
      },
    };

    const SPOTS = { 1: [0], 2: [-0.45, 0.45], 3: [-0.55, 0.05, 0.62] };

    class Stream {
      constructor() {
        this.bubbles = new Pool(Bubble, 200);
        this.nx = {};
        this.pL = new Pink(); this.pR = new Pink(); this.bL = new Brown(); this.bR = new Brown();
        this.rushL = new BQ('bp', 720, 0.55); this.rushR = new BQ('bp', 820, 0.55);
        this.deepL = new BQ('lp', 240, 0.6); this.deepR = new BQ('lp', 260, 0.6);
        this.sprayL = new BQ('hp', 5200, 0.7); this.sprayR = new BQ('hp', 5600, 0.7);
        this.farL = new BQ('lp', 4000, 0.6); this.farR = new BQ('lp', 4000, 0.6);
        this.spray = new Drift(1.3);
        this.sp = 0;
        // Два медленно меняющихся низких резонанса имитируют переливание воды.
        this.gur = [new BQ('bp', 400, 7), new BQ('bp', 520, 7)];
        this.gurD = [new Drift(3.5), new Drift(4.4)];
        this.use(STREAM.dodDefault);
      }
      use(p) {
        const old = this.p;
        this.p = p;
        // Несколько пространственных точек создают независимые группы пузырьков.
        if (!old || old.spots !== p.spots || old.spread !== p.spread || old.burst !== p.burst || old.flow !== p.flow) {
          this.spots = SPOTS[p.spots].map((x) => ({ p: x * p.spread, babble: new Drift(p.burst * range(0.8, 1.2)), flow: new Drift(p.flow) }));
        }
        this.rushL.tune(p.rushF * 0.935, p.rushQ); this.rushR.tune(p.rushF * 1.065, p.rushQ);
        this.deepL.tune(p.deepF * 0.96, 0.6); this.deepR.tune(p.deepF * 1.04, 0.6);
        this.sprayL.tune(p.sprayF * 0.963, 0.7); this.sprayR.tune(p.sprayF * 1.037, 0.7);
        this.spray.rate = p.sprayRate;
        if (p.distance) { this.farL.tune(p.distance, 0.6); this.farR.tune(p.distance * 1.05, 0.6); }
        this.g = { babble: p.babble, glug: p.glug, rush: p.rush, deep: p.deep, spray: p.spray, gurgle: p.gurgle };
      }
      block(L, R, n) {
        const dt = n / sr, G = this.g, p = this.p;
        const c = p.cluster, inv0 = 1 / p.rMin, inv1 = 1 / p.rMax;
        this.spots.forEach((s, i) => {
          const b = s.babble.step(dt), f = s.flow.step(dt);
          events(this.nx, `b${i}`, p.rate * (1 - c + c * (0.2 + 1.6 * b * b)) * (0.75 + 0.5 * f), n, (at) => {
            const v = this.bubbles.get();
            if (!v) return;
            // Распределение смещено к небольшим радиусам; амплитуда возбуждения составляет малую долю размера пузырька.
            const r = 1 / (inv0 - rnd() * (inv0 - inv1));
            const eps = 0.01 * Math.pow(10, rnd() * rnd());
            v.start(at, 3000 / r, eps * r * 2.2 * G.babble, range(p.rise * 0.19, p.rise), s.p + range(-0.22, 0.22) * p.spread);
          });
        });
        // Крупный воздушный пузырь создаёт редкий низкий всплеск.
        events(this.nx, 'glug', p.glugRate, n, (at) => {
          const v = this.bubbles.get();
          if (v) v.start(at, 3000 / range(p.glugR * 0.6, p.glugR), range(0.15, 0.35) * G.glug, range(0.08, 0.16), range(-0.6, 0.6) * p.spread);
        });
        this.gur[0].tune(p.gurF * (0.57 + 0.86 * this.gurD[0].step(dt)), p.gurQ);
        this.gur[1].tune(p.gurF * (0.75 + 1.05 * this.gurD[1].step(dt)), p.gurQ);
        const sp0 = this.sp, s1 = this.spray.step(dt), sp1 = s1 * s1 * s1;
        this.sp = sp1;
        const dsp = (sp1 - sp0) / n;
        let sp = sp0;
        for (let i = 0; i < n; i++, sp += dsp) {
          const g = (this.gur[0].run(wn()) + this.gur[1].run(wn())) * G.gurgle;
          L[i] += this.rushL.run(this.pL.run()) * G.rush + this.deepL.run(this.bL.run()) * G.deep + this.sprayL.run(wn()) * sp * G.spray + g * 0.8;
          R[i] += this.rushR.run(this.pR.run()) * G.rush + this.deepR.run(this.bR.run()) * G.deep + this.sprayR.run(wn()) * sp * G.spray + g * 0.6;
        }
        runBubbles(this.bubbles, L, R, n);
        // Расстояние прежде всего убирает высокочастотные детали; компенсация частично возвращает потерянный уровень.
        const gain = p.gain;
        if (p.distance) for (let i = 0; i < n; i++) { L[i] = this.farL.run(L[i]) * gain; R[i] = this.farR.run(R[i]) * gain; }
        else if (gain !== 1) for (let i = 0; i < n; i++) { L[i] *= gain; R[i] *= gain; }
      }
    }

    // Модель ветра

    // Модель объединяет медленную силу потока, порывы, низкое давление, свист и шелест. Стереозадержка передаёт движение порыва между ушами.
    const WIND = {
      // Основной пресет использует мягкие порывы без листвы и с фильтрацией выше 7 кГц.
      dodDefault: {
        calm: 0.1, tide: 0.55, tideRate: 0.03, gusts: 0.25, gustRate: 0.2,
        body: 1, bodyF: 160, bodyRise: 620, bodyQ: 0.75, air: 0.86, rumble: 2, rumbleF: 90,
        whistle: 2, whistleF: 380, whistleFrom: 0.5, rustle: 0, rustleRate: 2200, rustleF: 2020,
        cross: 0.43, distance: 7000, gain: 1.4,
      },
      a: {
        calm: 0.15, tide: 0.55, tideRate: 0.03, gusts: 0.45, gustRate: 0.2,
        body: 1, bodyF: 160, bodyRise: 620, bodyQ: 0.75, air: 0.86, rumble: 1, rumbleF: 90,
        whistle: 2, whistleF: 380, whistleFrom: 0.5, rustle: 0.73, rustleRate: 2200, rustleF: 3600,
        cross: 0.43, distance: 0, gain: 1,
      },
      // Слабый ровный ветер без выраженного свиста.
      b: {
        calm: 0.12, tide: 0.35, tideRate: 0.04, gusts: 0.2, gustRate: 0.15,
        body: 0.9, bodyF: 150, bodyRise: 450, bodyQ: 0.7, air: 0.6, rumble: 0.4, rumbleF: 80,
        whistle: 0, whistleF: 380, whistleFrom: 0.6, rustle: 1.3, rustleRate: 2600, rustleF: 4200,
        cross: 0.6, distance: 0, gain: 1.758,
      },
      // Сильный порывистый ветер с давлением и свистом.
      c: {
        calm: 0.35, tide: 0.45, tideRate: 0.05, gusts: 0.7, gustRate: 0.35,
        body: 1.1, bodyF: 180, bodyRise: 800, bodyQ: 0.8, air: 1.2, rumble: 1.8, rumbleF: 100,
        whistle: 3, whistleF: 420, whistleFrom: 0.45, rustle: 0.6, rustleRate: 1800, rustleF: 3600,
        cross: 0.3, distance: 0, gain: 0.26,
      },
      // Ветер в деревьях с преобладанием шелеста листвы.
      d: {
        calm: 0.2, tide: 0.5, tideRate: 0.03, gusts: 0.45, gustRate: 0.22,
        body: 0.6, bodyF: 160, bodyRise: 500, bodyQ: 0.7, air: 0.7, rumble: 0.5, rumbleF: 85,
        whistle: 0.5, whistleF: 380, whistleFrom: 0.6, rustle: 2.2, rustleRate: 3500, rustleF: 3800,
        cross: 0.8, distance: 0, gain: 0.589,
      },
    };

    class Wind {
      constructor() {
        this.slow = new Drift(0.03);
        this.gustD = new Drift(0.2);
        this.turb = new Drift(6);
        this.wob = new Drift(1.2);
        this.hist = new Float32Array(1024);
        this.h = 0;
        this.v = 0.4; this.vR = 0.4;
        this.pL = new Pink(); this.pR = new Pink(); this.bL = new Brown(); this.bR = new Brown();
        this.bodyL = new BQ('bp', 400, 0.75); this.bodyR = new BQ('bp', 400, 0.75);
        this.airL = new BQ('bp', 1000, 1.4); this.airR = new BQ('bp', 1000, 1.4);
        this.rumL = new BQ('lp', 85, 0.7); this.rumR = new BQ('lp', 95, 0.7);
        this.wh1 = new BQ('bp', 700, 45); this.wh2 = new BQ('bp', 1070, 40);
        this.rusL = new Patter([3600, 6100], [1.4, 1.6]);
        this.rusR = new Patter([3900, 6600], [1.4, 1.6]);
        this.farL = new BQ('lp', 4000, 0.6); this.farR = new BQ('lp', 4000, 0.6);
        this.gk = null;
        this.use(WIND.dodDefault);
      }
      use(p) {
        this.p = p;
        this.slow.rate = p.tideRate;
        this.gustD.rate = p.gustRate;
        this.rumL.tune(p.rumbleF * 0.94, 0.7); this.rumR.tune(p.rumbleF * 1.06, 0.7);
        this.rusL.f[0].tune(p.rustleF, 1.4); this.rusL.f[1].tune(p.rustleF * 1.69, 1.6);
        this.rusR.f[0].tune(p.rustleF * 1.08, 1.4); this.rusR.f[1].tune(p.rustleF * 1.83, 1.6);
        if (p.distance) { this.farL.tune(p.distance, 0.6); this.farR.tune(p.distance * 1.05, 0.6); }
        this.g = { body: p.body, air: p.air, rumble: p.rumble, whistle: p.whistle, rustle: p.rustle };
      }
      gains(v, tb) {
        return [0.1 + 0.9 * Math.pow(v, 1.7), Math.pow(v, 2.2), v * v * (0.6 + 0.6 * tb), Math.pow(Math.max(0, v - this.p.whistleFrom), 2) * 4];
      }
      block(L, R, n) {
        const dt = n / sr, G = this.g, p = this.p;
        // Сила ветра складывается из медленной волны и более коротких порывов.
        const gd = this.gustD.step(dt);
        const v1 = clamp(p.calm + p.tide * this.slow.step(dt) + p.gusts * Math.pow(gd, 2.5), 0, 1);
        this.hist[this.h & 1023] = v1;
        this.h++;
        // Небольшая задержка правого канала создаёт движение порыва слева направо.
        const lag = Math.min(1000, Math.round((p.cross * sr) / n));
        const vR1 = this.h > lag ? this.hist[(this.h - lag) & 1023] : v1;
        const tb = this.turb.step(dt), wobble = 1 + 0.02 * (this.wob.step(dt) - 0.5);
        this.bodyL.tune(p.bodyF + p.bodyRise * v1, p.bodyQ); this.bodyR.tune(p.bodyF + p.bodyRise * vR1, p.bodyQ);
        this.airL.tune((p.bodyF + p.bodyRise * v1) * 2.6, 1.4); this.airR.tune((p.bodyF + p.bodyRise * vR1) * 2.6, 1.4);
        const fw = (p.whistleF + 900 * v1) * wobble;
        this.wh1.tune(fw, 45);
        this.wh2.tune(fw * 1.53, 40);
        const a = this.gk || this.gains(this.v, tb), b = this.gains(v1, tb);
        const aR = this.gkR || this.gains(this.vR, tb), bR = this.gains(vR1, tb);
        this.gk = b; this.gkR = bR; this.v = v1; this.vR = vR1;
        const rus = (60 + p.rustleRate * v1 * v1 * (0.4 + 0.9 * tb)) / sr;
        for (let i = 0; i < n; i++) {
          const t = i / n;
          const gb = a[0] + (b[0] - a[0]) * t, ga = a[1] + (b[1] - a[1]) * t, gr = a[2] + (b[2] - a[2]) * t, gw = a[3] + (b[3] - a[3]) * t;
          const gbR = aR[0] + (bR[0] - aR[0]) * t, gaR = aR[1] + (bR[1] - aR[1]) * t, grR = aR[2] + (bR[2] - aR[2]) * t;
          const w = wn(), wh = (this.wh1.run(w) + 0.6 * this.wh2.run(w)) * gw * G.whistle;
          L[i] += this.bodyL.run(this.pL.run()) * gb * G.body + this.airL.run(wn()) * ga * G.air + this.rumL.run(this.bL.run()) * gr * G.rumble + wh * 0.8 + this.rusL.run(rus) * G.rustle;
          R[i] += this.bodyR.run(this.pR.run()) * gbR * G.body + this.airR.run(wn()) * gaR * G.air + this.rumR.run(this.bR.run()) * grR * G.rumble + wh * 0.55 + this.rusR.run(rus) * G.rustle;
        }
        finish(L, R, n, p, this.farL, this.farR);
      }
    }

    // Модель волн

    // Каждая волна проходит подъём, прибой, пену и обратный сток. Фоновый морской шум связывает отдельные события, а расстояние меняет спектр и стереоширину.
    const WAVES = {
      // Основной пресет использует объёмные волны с отключённой пеной; интенсивность и расстояние задаются интерфейсом.
      dodDefault: {
        gapMin: 6, gapMax: 10, sizeMin: 0.6, sizeMax: 1, build: 3.6, foamLen: 7, width: 1.1,
        rumble: 0.8, crash: 0, crashDecay: 0.9, bright: 4000, foam: 0, fizz: 0, fizzRate: 0,
        spray: 0.7, sprayF: 3200, sprayRise: 2.6, sprayFade: 5.5, sprayFlutter: 0.3, sprayRate: 0.8,
        back: 0.45, pebbles: 2, pebbleRate: 120, sea: 0.45, seaF: 300,
        sets: 0.6, setPeriod: 90, variety: 0.6, ripples: 3, depth: 0.8, space3d: 0.8, distance: 5000, gain: 1.096,
      },
      a: {
        gapMin: 6.5, gapMax: 11.5, sizeMin: 0.55, sizeMax: 1, build: 2.6, foamLen: 4.5, width: 1,
        rumble: 0.44, crash: 0, crashDecay: 0.9, bright: 6000, foam: 0.15, fizz: 0.68, fizzRate: 1400,
        spray: 1, sprayF: 5000, sprayRise: 1.6, sprayFade: 3.5, sprayFlutter: 0.5, sprayRate: 1.3,
        back: 0.58, pebbles: 11.7, pebbleRate: 320, sea: 0.2, seaF: 370,
        sets: 0, setPeriod: 90, variety: 0, ripples: 0, depth: 0, space3d: 0, distance: 0, gain: 1,
      },
      // Редкие небольшие волны с длинными паузами.
      b: {
        gapMin: 9, gapMax: 16, sizeMin: 0.35, sizeMax: 0.7, build: 3.2, foamLen: 5.5, width: 0.8,
        rumble: 0.35, crash: 0, crashDecay: 1.2, bright: 3500, foam: 0.13, fizz: 0.8, fizzRate: 1600,
        spray: 0.8, sprayF: 5500, sprayRise: 2.2, sprayFade: 4.5, sprayFlutter: 0.4, sprayRate: 1,
        back: 0.5, pebbles: 8, pebbleRate: 260, sea: 0.25, seaF: 330,
        sets: 0, setPeriod: 90, variety: 0, ripples: 0, depth: 0, space3d: 0, distance: 0, gain: 1.216,
      },
      // Частые крупные волны с плотным прибоем.
      c: {
        gapMin: 4.5, gapMax: 8, sizeMin: 0.75, sizeMax: 1.1, build: 2, foamLen: 4, width: 1,
        rumble: 0.6, crash: 0, crashDecay: 0.8, bright: 7500, foam: 0.18, fizz: 0.6, fizzRate: 1400,
        spray: 1.2, sprayF: 4500, sprayRise: 1, sprayFade: 3, sprayFlutter: 0.6, sprayRate: 1.8,
        back: 0.6, pebbles: 10, pebbleRate: 320, sea: 0.4, seaF: 420,
        sets: 0, setPeriod: 90, variety: 0, ripples: 0, depth: 0, space3d: 0, distance: 0, gain: 0.61,
      },
      // Галечный берег с шумом обратного стока.
      d: {
        gapMin: 7, gapMax: 12, sizeMin: 0.5, sizeMax: 0.9, build: 2.6, foamLen: 4, width: 1,
        rumble: 0.4, crash: 0, crashDecay: 0.9, bright: 5000, foam: 0.1, fizz: 0.4, fizzRate: 1000,
        spray: 0.9, sprayF: 5000, sprayRise: 1.6, sprayFade: 3, sprayFlutter: 0.5, sprayRate: 1.3,
        back: 0.9, pebbles: 30, pebbleRate: 800, sea: 0.2, seaF: 370,
        sets: 0, setPeriod: 90, variety: 0, ripples: 0, depth: 0, space3d: 0, distance: 0, gain: 1.161,
      },
      // Медленные перекрывающиеся волны с тёмным шумом прибоя.
      e: {
        gapMin: 6, gapMax: 10, sizeMin: 0.6, sizeMax: 1, build: 3.6, foamLen: 7, width: 1.1,
        rumble: 0.8, crash: 0, crashDecay: 0.9, bright: 4000, foam: 0.12, fizz: 0.35, fizzRate: 900,
        spray: 0.7, sprayF: 3200, sprayRise: 2.6, sprayFade: 5.5, sprayFlutter: 0.3, sprayRate: 0.8,
        back: 0.45, pebbles: 2, pebbleRate: 120, sea: 0.45, seaF: 300,
        sets: 0, setPeriod: 90, variety: 0, ripples: 0, depth: 0, space3d: 0, distance: 5000, gain: 0.889,
      },
      // Пространственный вариант: серии волн, затишья и разброс расстояний.
      f: {
        gapMin: 6, gapMax: 10, sizeMin: 0.6, sizeMax: 1, build: 3.6, foamLen: 7, width: 1.1,
        rumble: 0.8, crash: 0, crashDecay: 0.9, bright: 4000, foam: 0.12, fizz: 0.35, fizzRate: 900,
        spray: 0.7, sprayF: 3200, sprayRise: 2.6, sprayFade: 5.5, sprayFlutter: 0.3, sprayRate: 0.8,
        back: 0.45, pebbles: 2, pebbleRate: 120, sea: 0.45, seaF: 300,
        sets: 0.6, setPeriod: 90, variety: 0.6, ripples: 3, depth: 0.8, space3d: 0.8, distance: 5000, gain: 0.946,
      },
    };

    // Создаёт отдельную волну с фазами подъёма, прибоя, пены и обратного стока.
    class Wave {
      constructor() {
        this.on = false;
        this.bL = new Brown(); this.bR = new Brown(); this.pL = new Pink(); this.pR = new Pink();
        this.rumL = new BQ('lp', 200, 0.7); this.rumR = new BQ('lp', 200, 0.7);
        this.crL = new BQ('lp', 6000, 0.6); this.crR = new BQ('lp', 6000, 0.6);
        this.foL = new BQ('bp', 2600, 0.5); this.foR = new BQ('bp', 2900, 0.5);
        this.fhL = new BQ('hp', 5000, 0.7); this.fhR = new BQ('hp', 5400, 0.7);
        this.bkL = new BQ('bp', 2600, 0.8); this.bkR = new BQ('bp', 2600, 0.8);
        this.spL = new BQ('hp', 5000, 0.7); this.spR = new BQ('hp', 5000, 0.7);
        // Удаление уменьшает яркость спектра, уровень и стереоширину.
        this.zL = new BQ('lp', 16000, 0.6); this.zR = new BQ('lp', 16000, 0.6);
        // Задержка на несколько отсчётов задаёт пространственное направление.
        this.dlL = new Float32Array(64); this.dlR = new Float32Array(64);
        this.wi = 0;
        this.flut = new Drift(1.3);
        this.fl = 1;
        this.nx = {};
      }
      // z задаёт удаление от берега: 0 — близко, 1 — далеко; small отмечает промежуточную малую волну.
      start(s, p, dir, P, z, small) {
        this.on = true;
        this.t = 0; this.s = s; this.p = p; this.dir = dir; this.P = P;
        // Индивидуальные длительности и тембр делают соседние волны различимыми.
        const v = P.variety || 0, vr = (k) => (v ? 1 + k * v * (2 * rnd() - 1) : 1);
        const short = small ? 0.6 : 1;
        this.T1 = Math.max(0.6, range(P.build - 0.5, P.build + 0.5) * vr(0.35) * short);
        this.F = Math.max(1, range(P.foamLen - 1, P.foamLen + 1) * vr(0.4) * short);
        this.sRise = Math.max(0.2, P.sprayRise * vr(0.4));
        this.sFade = Math.max(0.3, P.sprayFade * vr(0.4));
        const sf = P.sprayF * vr(0.25);
        this.spL.tune(sf * 0.963, 0.7); this.spR.tune(sf * 1.037, 0.7);
        this.flut.rate = P.sprayRate;
        this.z = z || 0;
        this.itd = P.space3d || 0;
        this.zg = 1 - 0.65 * this.z;
        // Общий компонент двух каналов нужен для локализации задержкой, а независимый сохраняет ширину.
        this.keep = 1 - Math.min(0.85, 0.8 * this.z + 0.35 * this.itd);
        const zf = 16000 * Math.pow(0.1, this.z);
        this.zL.tune(zf, 0.6); this.zR.tune(zf * 1.03, 0.6);
        this.deep = this.z > 0.001 || this.itd > 0;
        this.len = Math.max(this.T1 + this.F + 3.4, this.T1 + 0.4 * this.sRise + this.sFade + 0.2);
        this.e = this.env(0);
      }
      env(t) {
        const T1 = this.T1, s = this.s, tc = t - T1, P = this.P;
        const rum = (t < T1 ? Math.pow(t / T1, 2) : Math.exp(-tc / 0.45)) * s;
        const crash = tc < 0 ? 0 : (tc < 0.09 ? tc / 0.09 : Math.exp(-(tc - 0.09) / P.crashDecay)) * s;
        // Огибающая брызг нарастает до прибоя и плавно затухает после него вместо резкого хлопка.
        const s0 = T1 - 0.6 * this.sRise, s1 = T1 + 0.4 * this.sRise;
        let spray = 0;
        if (t > s0 && t <= s1) { const x = (t - s0) / this.sRise; spray = x * x * (3 - 2 * x); }
        else if (t > s1 && t < s1 + this.sFade) spray = 0.5 * (1 + Math.cos((Math.PI * (t - s1)) / this.sFade));
        spray *= s;
        const tf = tc - 0.15;
        const foam = tf < 0 ? 0 : (tf < 0.5 ? Math.pow(tf / 0.5, 0.7) : Math.exp(-(tf - 0.5) / (this.F * 0.42))) * s;
        const tb = t - (T1 + this.F * 0.5), back = tb < 0 || tb > 3.2 ? 0 : Math.pow(Math.sin((Math.PI * tb) / 3.2), 2) * 0.7 * s;
        return {
          rum, rumF: 120 + 650 * Math.min(1, t / T1),
          crash, crashF: 1400 + P.bright * s * Math.exp(-Math.max(0, tc) / 1.2), spray,
          foam, back, backF: 2600 - 1400 * clamp(tb / 3.2, 0, 1),
          pan: this.p + this.dir * Math.min(1, t / this.len),
        };
      }
      block(L, R, n, W) {
        const G = W.g, P = W.p, a = this.e;
        this.t += n / sr;
        const b = this.env(this.t);
        this.e = b;
        const fl0 = this.fl, fl1 = 1 - this.P.sprayFlutter * (1 - this.flut.step(n / sr));
        this.fl = fl1;
        this.rumL.tune(b.rumF, 0.7); this.rumR.tune(b.rumF * 1.05, 0.7);
        this.crL.tune(b.crashF, 0.6); this.crR.tune(b.crashF * 1.04, 0.6);
        this.bkL.tune(b.backF, 0.8); this.bkR.tune(b.backF * 1.06, 0.8);
        // Пена и обратный сток добавляют более тихие слои, ослабевающие с расстоянием.
        const zg = this.zg, near = 1 - this.z;
        events(this.nx, 'fizz', P.fizzRate * b.foam * near, n, (at) => {
          const v = W.bubbles.get();
          if (v) v.start(at, 3000 / range(0.25, 1), db(-range(18, 38)) * G.fizz * zg, 0.1, b.pan + range(-0.5, 0.5) * P.width * this.keep);
        });
        events(this.nx, 'peb', P.pebbleRate * b.back * near, n, (at) => {
          const v = W.ticks.get();
          if (v) v.start(at, logr(1800, 5200), range(2, 4), logr(0.0006, 0.002), db(-range(10, 30)) * G.pebbles * zg, b.pan + range(-0.4, 0.4) * P.width * this.keep);
        });
        // Межушная задержка ограничена примерно 0.6 мс.
        const dS = this.itd ? Math.min(30, Math.round(this.itd * 30 * Math.abs(b.pan))) : 0;
        const dLs = b.pan > 0 ? dS : 0, dRs = b.pan < 0 ? dS : 0;
        const deep = this.deep, keep = this.keep, bufL = this.dlL, bufR = this.dlR;
        let wi = this.wi;
        // Баланс меняет уровень каналов без сведения широкого сигнала в одну точку.
        const bl0 = Math.min(1, 1 - a.pan), br0 = Math.min(1, 1 + a.pan), bl1 = Math.min(1, 1 - b.pan), br1 = Math.min(1, 1 + b.pan);
        const doRum = a.rum + b.rum > 1e-4, doFo = a.foam + b.foam > 1e-4, doBk = a.back + b.back > 1e-4;
        const doCr = (a.crash + b.crash) * G.crash > 1e-4, doSp = (a.spray + b.spray) * G.spray > 1e-4;
        const rm0 = a.rum * G.rumble, rm1 = b.rum * G.rumble, cr0 = a.crash * G.crash, cr1 = b.crash * G.crash;
        const fo0 = a.foam * G.foam, fo1 = b.foam * G.foam, bk0 = a.back * G.back, bk1 = b.back * G.back;
        const sp0 = a.spray * G.spray * fl0 * 0.16, sp1 = b.spray * G.spray * fl1 * 0.16;
        for (let i = 0; i < n; i++) {
          const t = i / n;
          let l = 0, r = 0;
          if (doRum) { const g = rm0 + (rm1 - rm0) * t; l += this.rumL.run(this.bL.run()) * g; r += this.rumR.run(this.bR.run()) * g; }
          if (doCr) { const g = cr0 + (cr1 - cr0) * t; l += this.crL.run(this.pL.run()) * g; r += this.crR.run(this.pR.run()) * g; }
          if (doSp) { const g = sp0 + (sp1 - sp0) * t; l += this.spL.run(wn()) * g; r += this.spR.run(wn()) * g; }
          if (doFo) {
            const g = fo0 + (fo1 - fo0) * t;
            const wl = wn(), wr = wn();
            l += (this.foL.run(wl) + 0.5 * this.fhL.run(wl)) * g;
            r += (this.foR.run(wr) + 0.5 * this.fhR.run(wr)) * g;
          }
          if (doBk) { const g = bk0 + (bk1 - bk0) * t; l += this.bkL.run(this.pL.run()) * g; r += this.bkR.run(this.pR.run()) * g; }
          l *= bl0 + (bl1 - bl0) * t;
          r *= br0 + (br1 - br0) * t;
          if (deep) {
            l = this.zL.run(l); r = this.zR.run(r);
            const m = (l + r) * 0.5;
            l = (m + (l - m) * keep) * zg; r = (m + (r - m) * keep) * zg;
            bufL[wi & 63] = l; bufR[wi & 63] = r;
            l = bufL[(wi - dLs) & 63]; r = bufR[(wi - dRs) & 63];
            wi++;
          }
          L[i] += l;
          R[i] += r;
        }
        this.wi = wi & 0xffff;
        if (this.t > this.len) this.on = false;
      }
    }

    class Waves {
      constructor() {
        // Ограниченное число активных волн позволяет перекрывать ближний и дальний прибой.
        this.voices = [new Wave(), new Wave(), new Wave(), new Wave(), new Wave(), new Wave()];
        this.next = sr * 0.6;
        this.nextR = sr * 4;
        // Медленная модуляция создаёт серии крупных волн и периоды затишья.
        this.setD = new Drift(1 / 90);
        this.bubbles = new Pool(Bubble, 160);
        this.ticks = new Pool(Tick, 120);
        this.bL = new Brown(); this.bR = new Brown(); this.pL = new Pink(); this.pR = new Pink();
        this.seaL = new BQ('lp', 360, 0.6); this.seaR = new BQ('lp', 380, 0.6);
        this.farL = new BQ('bp', 950, 0.6); this.farR = new BQ('bp', 1050, 0.6);
        this.dL = new BQ('lp', 4000, 0.6); this.dR = new BQ('lp', 4000, 0.6);
        this.swell = new Drift(0.1);
        this.sw = 0.5;
        this.use(WAVES.dodDefault);
      }
      use(p) {
        this.p = p;
        this.seaL.tune(p.seaF * 0.973, 0.6); this.seaR.tune(p.seaF * 1.027, 0.6);
        if (p.distance) { this.dL.tune(p.distance, 0.6); this.dR.tune(p.distance * 1.05, 0.6); }
        this.setD.rate = 1 / (p.setPeriod || 90);
        this.g = { rumble: p.rumble, crash: p.crash, spray: p.spray, foam: p.foam, back: p.back, fizz: p.fizz, pebbles: p.pebbles, sea: p.sea };
      }
      block(L, R, n) {
        const dt = n / sr, G = this.g, p = this.p;
        // В серии растут размер и частота волн; при затишье оба уменьшаются.
        const setK = p.sets ? (2 * this.setD.step(dt) - 1) * p.sets : 0;
        // Удаление каждой волны выбирается в пределах глубины сцены.
        const far = (bias) => (p.depth ? p.depth * Math.pow(rnd(), bias) : 0);
        this.next -= n;
        if (this.next <= 0) {
          const w = this.voices.find((x) => !x.on);
          if (w) w.start(range(p.sizeMin, p.sizeMax) * (1 + 0.35 * setK), range(-0.35, 0.35) * p.width, range(-0.3, 0.3) * p.width, p, far(0.9), false);
          this.next = range(p.gapMin, Math.max(p.gapMin, p.gapMax)) * (1 - 0.35 * setK) * sr;
        }
        if (p.ripples) {
          this.nextR -= n;
          if (this.nextR <= 0) {
            const w = this.voices.find((x) => !x.on);
            if (w) w.start(range(0.18, 0.35) * p.sizeMax, range(-0.6, 0.6) * p.width, range(-0.3, 0.3) * p.width, p, far(0.5), true);
            this.nextR = wait(p.ripples / 60);
          }
        }
        const s0 = this.sw, s1 = 0.65 + 0.35 * this.swell.step(dt);
        this.sw = s1;
        const ds = (s1 - s0) / n;
        let s = s0;
        for (let i = 0; i < n; i++, s += ds) {
          L[i] += (this.seaL.run(this.bL.run()) + 0.35 * this.farL.run(this.pL.run())) * s * G.sea;
          R[i] += (this.seaR.run(this.bR.run()) + 0.35 * this.farR.run(this.pR.run())) * s * G.sea;
        }
        for (const w of this.voices) if (w.on) w.block(L, R, n, this);
        runBubbles(this.bubbles, L, R, n);
        runTicks(this.ticks, L, R, n);
        finish(L, R, n, p, this.dL, this.dR);
      }
    }

    // Модель огня

    // Основа пламени переносит lapping из Practical 11: Fire; тихие события древесины адаптированы отдельно для фонового камина.
    const FIRE = {
      // Спокойный камин: слышимое пламя, мелкий треск и редкое негромкое оседание, с запасом до общего ограничителя.
      dodDefault: {
        intensity: 0.4, lap: 0.9, lapLow: 600, lapHigh: 1200, flicker: 2.4, roar: 0.12, roarF: 180, hiss: 0.35,
        crackle: 0.8, crackleRate: 2.8, crackleBurst: 7, crackleLo: 700, crackleHi: 5200, crackleLen: 9, doubles: 0.2,
        pop: 0.55, popEvery: 22, settle: 0.4, settleEvery: 80, width: 0.32, distance: 6500, gain: 0.85,
      },
      a: {
        lap: 1, lapLow: 600, lapHigh: 1200, flicker: 2.2, roar: 0.4, roarF: 220, hiss: 0.1,
        crackle: 2.5, crackleRate: 3, crackleBurst: 22, crackleLo: 1500, crackleHi: 16000, crackleLen: 4, doubles: 0.35,
        pop: 6, popEvery: 8, settle: 1.5, settleEvery: 75, width: 0.35, distance: 0, gain: 1,
      },
      // Камин с мягким треском и редким оседанием полена.
      b: {
        lap: 1.1, lapLow: 500, lapHigh: 1000, flicker: 1.6, roar: 0.7, roarF: 200, hiss: 0.06,
        crackle: 1.6, crackleRate: 2, crackleBurst: 12, crackleLo: 1200, crackleHi: 9000, crackleLen: 5, doubles: 0.3,
        pop: 4, popEvery: 14, settle: 1.8, settleEvery: 60, width: 0.25, distance: 0, gain: 0.822,
      },
      // Костёр с выраженными хлопками и искрами.
      c: {
        lap: 1, lapLow: 650, lapHigh: 1400, flicker: 2.8, roar: 0.5, roarF: 240, hiss: 0.15,
        crackle: 3, crackleRate: 5, crackleBurst: 32, crackleLo: 1500, crackleHi: 16000, crackleLen: 3, doubles: 0.45,
        pop: 7, popEvery: 5, settle: 1.5, settleEvery: 70, width: 0.5, distance: 0, gain: 0.912,
      },
      // Тлеющие угли с низким пламенем и мягким треском.
      d: {
        lap: 0.5, lapLow: 400, lapHigh: 900, flicker: 1.2, roar: 0.3, roarF: 160, hiss: 0.04,
        crackle: 1.6, crackleRate: 1, crackleBurst: 6, crackleLo: 1500, crackleHi: 8000, crackleLen: 2.5, doubles: 0.2,
        pop: 2, popEvery: 25, settle: 2, settleEvery: 45, width: 0.3, distance: 0, gain: 1.841,
      },
    };

    // Собственный голос огня: широкополосный шум с конечной атакой и спадом. Общий Tick других моделей остаётся неизменным.
    class FireBurst {
      constructor() { this.color = new BQ('bp', 1000, 0.6); }
      start(at, frequency, attack, decay, amp, pan) {
        this.color.tune(frequency, 0.6);
        this.color.z1 = this.color.z2 = 0;
        this.at = at;
        this.env = Math.min(0.4, amp);
        this.rise = 0;
        this.ak = Math.exp(-1 / (attack * sr));
        this.dk = Math.exp(-1 / (decay * sr));
        this.n = Math.ceil(8 * decay * sr);
        this.gl = panL(pan); this.gr = panR(pan);
      }
    }

    // Pd bp~ — двухполюсный all-pole резонатор, а не RBJ BQ с нулём на DC; его усиление существенно для нелинейного lapping.
    class FireBand {
      constructor(f, q) { this.last = this.prev = 0; this.tune(f, q); }
      tune(f, q) {
        const omega = TAU * Math.max(0.001, f) / sr;
        const loss = q < 0.001 ? 1 : Math.min(1, omega / q), radius = 1 - loss;
        this.a = 2 * radius * Math.cos(omega);
        this.b = -radius * radius;
        this.gain = 2 * loss * (loss + radius * omega);
      }
      run(input) {
        const state = input + this.a * this.last + this.b * this.prev;
        this.prev = this.last;
        this.last = state;
        return state * this.gain;
      }
    }

    // Однополюсные hip~/lop~ по передаточным функциям Pure Data; double-арифметика JS не является побитовой эмуляцией Pd.
    class FireOnePole {
      constructor(f, high = false) { this.high = high; this.last = 0; this.tune(f); }
      tune(f) { this.c = clamp(TAU * f / sr, 0, 1); }
      run(input) {
        if (!this.high) { this.last += this.c * (input - this.last); return this.last; }
        const feedback = 1 - this.c, state = input + feedback * this.last;
        const output = (1 + feedback) * 0.5 * (state - this.last);
        this.last = state;
        return output;
      }
    }

    // Четыре независимых белых источника сохраняют характер pressure-chain; окраска сцены идёт после смешения lapping/hiss, а не подменяет их широким шумом.
    class FirePressure {
      constructor(frequency, q, high, pan) {
        this.flick = new Drift(2.4);
        this.motion = 0.5;
        this.pressure = new FireBand(30, 5);
        this.before = new FireOnePole(25, true);
        this.after = new FireOnePole(25, true);
        this.hissLow = new FireOnePole(1);
        this.hissHigh = new FireOnePole(1000, true);
        this.scene = high ? new FireOnePole(frequency, true) : new FireBand(frequency, q);
        this.gl = panL(pan); this.gr = panR(pan);
      }
      run(lap, hiss) {
        const white = wn();
        const pressure = this.before.run(this.pressure.run(white) * 100);
        // clip здесь формирует горение до последующей регулировки уровня; общий soft микса не заменяет эту нелинейность.
        const lapping = this.after.run(clamp(pressure, -0.9, 0.9)) * 0.6;
        const control = this.hissLow.run(white) * 10, square = control * control;
        const steam = this.hissHigh.run(white) * square * square * 600;
        return this.scene.run(lapping * 0.6 * lap + steam * 0.3 * hiss);
      }
    }

    class Fire {
      constructor() {
        this.voices = [
          new FirePressure(600, 0.2, false, -0.25),
          new FirePressure(1200, 0.6, false, 0.25),
          new FirePressure(2600, 0.4, false, -0.12),
          new FirePressure(1000, 0, true, 0.12),
        ];
        this.flick = new Drift(2.4);
        this.fl = 0.5;
        this.intensity = this.intensityTarget = FIRE.dodDefault.intensity;
        this.intensityStep = 1 - Math.exp(-1 / (0.18 * sr));
        this.warmL = new FireOnePole(180); this.warmR = new FireOnePole(180);
        this.farL = new BQ('lp', 6500, 0.6); this.farR = new BQ('lp', 6500, 0.6);
        this.ticks = new Pool(FireBurst, 96);
        this.crk = new Drift(0.7);
        this.nx = {};
        this.use(FIRE.dodDefault);
      }
      use(p) {
        this.p = p;
        // Повторный tune меняет только цель: текущее горение, фазы модуляторов и состояния фильтров сохраняются.
        this.intensityTarget = clamp(Number.isFinite(p.intensity) ? p.intensity : 1, 0, 1);
        this.voices[0].scene.tune(p.lapLow, 0.2);
        this.voices[1].scene.tune(p.lapHigh, 0.6);
        this.warmL.tune(p.roarF); this.warmR.tune(p.roarF);
        if (p.distance) { this.farL.tune(p.distance, 0.6); this.farR.tune(p.distance * 1.05, 0.6); }
        this.g = { lap: p.lap, roar: p.roar, hiss: p.hiss, crackle: p.crackle, pop: p.pop, settle: p.settle };
      }
      // Первый интервал тоже случаен; крупные события имеют время покоя, поэтому старт не вызывает тройной залп и хлопки не сливаются в очередь.
      schedule(key, rate, n, fire, gap = 0) {
        if (!(rate > 0)) { this.nx[key] = null; return; }
        let t = this.nx[key];
        if (t == null) t = gap * sr + wait(rate);
        while (t < n) { fire(Math.max(0, Math.floor(t))); t += gap * sr + wait(rate); }
        this.nx[key] = t - n;
      }
      crackle(at, scale, low) {
        if (!(scale > 0)) return;
        const v = this.ticks.get(), p = this.p;
        if (!v) return;
        // Непрерывное распределение частоты и смещение амплитуд к тихим событиям исключают повторяемый звон отдельных фиксированных нот.
        const f = low ? logr(450, 1700) : logr(p.crackleLo, p.crackleHi);
        const amp = (0.12 + 0.88 * Math.pow(rnd(), 2.5)) * scale * 0.28;
        const pan = range(-1, 1) * p.width;
        v.start(at, f, range(0.0008, 0.0025), logr(0.002, Math.max(0.003, p.crackleLen / 1000)), amp, pan);
        if (rnd() < p.doubles) {
          const u = this.ticks.get();
          if (u) u.start(at + Math.floor(range(0.008, 0.035) * sr), f * range(0.75, 1.3), 0.0015, logr(0.002, 0.006), amp * range(0.25, 0.5), pan);
        }
      }
      // Отложенные голоса хранят огибающие между блоками; шум сначала окрашивается, затем плавно открывается, без мгновенного импульса полной амплитуды.
      renderBursts(L, R, n) {
        const P = this.ticks;
        for (let j = P.act.length - 1; j >= 0; j--) {
          const v = P.act[j];
          if (v.at >= n) { v.at -= n; continue; }
          const start = v.at, end = Math.min(n, start + v.n);
          for (let i = start; i < end; i++) {
            v.rise = 1 - (1 - v.rise) * v.ak;
            const y = v.color.run(wn()) * v.env * v.rise;
            v.env *= v.dk;
            L[i] += y * v.gl;
            R[i] += y * v.gr;
          }
          v.n -= end - start;
          v.at = 0;
          if (v.n <= 0) P.done(j);
        }
      }
      block(L, R, n) {
        const dt = n / sr, G = this.g, p = this.p, c = this.crk.step(dt);
        const detail = G.crackle > 0;
        this.schedule('crackle', detail ? p.crackleRate + p.crackleBurst * c * c * c : 0, n, (at) => this.crackle(at, G.crackle, false));
        this.schedule('pop', G.pop > 0 ? 1 / p.popEvery : 0, n, (at) => {
          const v = this.ticks.get();
          if (v) v.start(at, range(280, 650), range(0.004, 0.01), range(0.02, 0.045), 0.5 * G.pop, range(-0.6, 0.6) * p.width);
          for (let i = 0, m = 2 + Math.floor(rnd() * 3); i < m; i++) this.crackle(at + Math.floor(range(0.025, 0.22) * sr), 0.4 * G.crackle, false);
        }, 2);
        this.schedule('settle', G.settle > 0 ? 1 / p.settleEvery : 0, n, (at) => {
          const v = this.ticks.get();
          if (v) v.start(at, range(150, 320), range(0.025, 0.05), range(0.08, 0.16), 0.25 * G.settle, range(-0.5, 0.5) * p.width);
          for (let i = 0, m = 5 + Math.floor(rnd() * 5); i < m; i++) this.crackle(at + Math.floor(range(0.06, 0.9) * sr), 0.3 * G.settle, true);
        }, 8);
        const speed = p.flicker * (0.45 + 0.95 * this.intensity);
        this.flick.rate = speed * 0.6;
        const next = this.flick.step(dt), delta = (next - this.fl) / n;
        this.voices.forEach((voice, index) => {
          voice.flick.rate = speed * (0.8 + index * 0.12);
          voice.nextMotion = voice.flick.step(dt);
          voice.motionStep = (voice.nextMotion - voice.motion) / n;
        });
        let motion = this.fl;
        // Интенсивность сглаживается по отсчётам за ~180мс и меняет только пламя; независимые порывы ветвей убирают ощущение ровной горелки.
        for (let i = 0; i < n; i++, motion += delta) {
          let l = 0, r = 0;
          this.intensity += (this.intensityTarget - this.intensity) * this.intensityStep;
          if (Math.abs(this.intensityTarget - this.intensity) < 1e-8) this.intensity = this.intensityTarget;
          const burn = this.intensity, strength = burn * (2 - burn), depth = 0.65 - 0.15 * burn;
          for (const voice of this.voices) {
            const envelope = 1 - depth + depth * (motion * 0.25 + voice.motion * 0.75);
            const sample = voice.run(G.lap, G.hiss) * 0.2 * strength * envelope;
            voice.motion += voice.motionStep;
            l += sample * voice.gl;
            r += sample * voice.gr;
          }
          // Тёплая низкая опора получена из того же пламени: отдельная ветровая Pink/Brown-подложка не добавляется.
          L[i] += l + this.warmL.run(l) * G.roar;
          R[i] += r + this.warmR.run(r) * G.roar;
        }
        this.fl = next;
        this.voices.forEach((voice) => { voice.motion = voice.nextMotion; });
        this.renderBursts(L, R, n);
        finish(L, R, n, p, this.farL, this.farR);
      }
    }

    // Броуновский шум

    // Пресеты шума задают нижнюю границу, затемнение спектра, примесь розового шума, медленную огибающую и стереоширину.
    const BROWN = {
      // Основной пресет плавно меняет уровень; мягкость управляется настройкой Броуновского шума.
      dodDefault: { lowCut: 24, dark: 0.3, pink: 0, move: 0.35, moveRate: 0.08, width: 1, gain: 1.167 },
      a: { lowCut: 24, dark: 0, pink: 0, move: 0, moveRate: 0.05, width: 1, gain: 1 },
      // Более мягкий вариант с ограниченным верхом и меньшей шириной.
      b: { lowCut: 30, dark: 0.5, pink: 0, move: 0, moveRate: 0.05, width: 0.8, gain: 1.318 },
      // Более светлый вариант с примесью розового шума.
      c: { lowCut: 24, dark: 0, pink: 0.45, move: 0, moveRate: 0.05, width: 1, gain: 0.733 },
      // Медленная огибающая напоминает удалённый прибой.
      d: { lowCut: 24, dark: 0.3, pink: 0, move: 0.35, moveRate: 0.08, width: 1, gain: 1.096 },
    };

    class BrownNoise {
      constructor() {
        this.bL = new Brown(); this.bR = new Brown(); this.pL = new Pink(); this.pR = new Pink();
        this.hL = new BQ('hp', 24, 0.7); this.hR = new BQ('hp', 24, 0.7);
        this.dL = new BQ('lp', 2000, 0.6); this.dR = new BQ('lp', 2000, 0.6);
        this.moveD = new Drift(0.05);
        this.mv = 1;
        this.use(BROWN.dodDefault);
      }
      use(p) {
        this.p = p;
        this.hL.tune(p.lowCut, 0.7); this.hR.tune(p.lowCut, 0.7);
        const f = 6000 * Math.pow(150 / 6000, p.dark);
        this.dL.tune(f, 0.6); this.dR.tune(f, 0.6);
        this.moveD.rate = p.moveRate;
        this.g = { brown: 1 };
      }
      block(L, R, n) {
        const p = this.p, dt = n / sr, g = this.g.brown * p.gain;
        const m0 = this.mv, m1 = 1 + p.move * (2 * this.moveD.step(dt) - 1);
        this.mv = m1;
        const dm = (m1 - m0) / n, pk = p.pink, w = p.width, dark = p.dark > 0.005;
        let m = m0;
        for (let i = 0; i < n; i++, m += dm) {
          let l = this.hL.run(this.bL.run()) * (1 - pk), r = this.hR.run(this.bR.run()) * (1 - pk);
          if (pk) { l += this.pL.run() * pk * 2.5; r += this.pR.run() * pk * 2.5; }
          if (dark) { l = this.dL.run(l); r = this.dR.run(r); }
          const mid = (l + r) * 0.5;
          L[i] += (mid + (l - mid) * w) * g * m;
          R[i] += (mid + (r - mid) * w) * g * m;
        }
      }
    }

    // Общая низкочастотная фильтрация моделирует расстояние; компенсация выравнивает относительный уровень.
    function finish(L, R, n, p, fL, fR) {
      const gain = p.gain;
      if (p.distance) for (let i = 0; i < n; i++) { L[i] = fL.run(L[i]) * gain; R[i] = fR.run(R[i]) * gain; }
      else if (gain !== 1) for (let i = 0; i < n; i++) { L[i] *= gain; R[i] *= gain; }
    }

    // Сведение звуков

    const MAKE = { rain: Rain, stream: Stream, wind: Wind, waves: Waves, fire: Fire, brown: BrownNoise };
    const KEYS = Object.keys(MAKE);
    // Относительные коэффициенты выравнивают громкость шести моделей. Это настроенные уровни, а не гарантия одинаковой слышимости на любом устройстве.
    const NORM = { rain: 0.582, stream: 0.977, wind: 1.245, waves: 1.778, fire: 1.189, brown: 0.537 };
    const layers = {}, lv = {};
    KEYS.forEach((k) => { lv[k] = { cur: 0, target: 0 }; });
    let tl = new Float32Array(128), tr = new Float32Array(128);
    const layer = (k) => layers[k] || (layers[k] = new MAKE[k]());
    // Ниже порога сигнал не меняется; выше используется плавное ограничение вместо жёсткого среза.
    const soft = (x) => (x > 0.75 ? 0.75 + 0.25 * Math.tanh((x - 0.75) / 0.25) : x < -0.75 ? -0.75 + 0.25 * Math.tanh((x + 0.75) / 0.25) : x);

    const STYLES = { rain: RAIN, stream: STREAM, wind: WIND, waves: WAVES, fire: FIRE, brown: BROWN };

    return {
      KEYS, NORM, STYLES, layer,
      // Возвращает отклонение текущей интенсивности дождя от базовой для связи с эффектом стекла.
      surge: () => (layers.rain ? layers.rain.dy.s : 0),
      // Принимает целевые уровни звуков, выбранные пресеты и локальные поправки параметров. Уровни сглаживаются без обрыва активных событий.
      set(m) {
        if (!m) return;
        if (m.style) for (const k in m.style) if (STYLES[k] && STYLES[k][m.style[k]]) layer(k).use(STYLES[k][m.style[k]]);
        if (m.tune) for (const k in m.tune) if (STYLES[k]) layer(k).use(Object.assign({}, layer(k).p, m.tune[k]));
        for (const k of KEYS) if (k in m) lv[k].target = Math.max(0, Math.min(1, +m[k] || 0));
      },
      // Заполняет блок без выделений на каждый отсчёт. Плавно сводит текущие уровни к целевым, пропускает молчащие модели и ограничивает сумму мягкой нелинейностью.
      render(L, R, n) {
        if (tl.length < n) { tl = new Float32Array(n); tr = new Float32Array(n); }
        L.fill(0, 0, n);
        R.fill(0, 0, n);
        let any = false;
        const smoothing = 1 - Math.exp(-n / (0.4 * sr));
        for (const k of KEYS) {
          const s = lv[k], from = s.cur;
          let to = from + (s.target - from) * smoothing;
          if (Math.abs(to - s.target) < 1e-4) to = s.target;
          s.cur = to;
          if (from < 1e-4 && to < 1e-4) continue;
          any = true;
          tl.fill(0, 0, n);
          tr.fill(0, 0, n);
          layer(k).block(tl, tr, n);
          // Для огня 50% сохраняет прежнюю амплитуду, 100% даёт ×2 до общего soft; остальные модели сохраняют квадратичную шкалу.
          const g0 = (k === 'fire' ? 2 * from : from * from) * NORM[k];
          const g1 = (k === 'fire' ? 2 * to : to * to) * NORM[k], dg = (g1 - g0) / n;
          for (let i = 0, g = g0; i < n; i++, g += dg) { L[i] += tl[i] * g; R[i] += tr[i] * g; }
        }
        if (any) for (let i = 0; i < n; i++) { L[i] = soft(L[i]); R[i] = soft(R[i]); }
      },
    };

    function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  }
