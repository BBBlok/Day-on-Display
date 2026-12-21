// Локальный синтез сигналов: инструменты собираются в OfflineAudioContext, затем подготовленные буферы воспроизводятся однократно или циклически. Дополнительный слой будильника постепенно усиливается. Отказ подготовки освобождает выход и допускает новую попытку.
export function createTones({ OfflineAudioContext: OfflineContext = globalThis.OfflineAudioContext } = {}) {

  const NOTE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  // Частота ноты относительно A4 = 440 Гц; каждый полутон умножает частоту на корень 12-й степени из 2.
  function hz(s) {
    const m = /^([A-G])(#|b)?(\d)$/.exec(s);
    const midi = 12 * (+m[3] + 1) + NOTE[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  // Базовые генераторы

  function place(ctx, out, pan) {
    if (!pan) return out;
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    p.connect(out);
    return p;
  }

  // Затухающая синусоида с заданной частотой и огибающей.
  function mode(ctx, out, t, f, amp, tau, attack) {
    if (f > ctx.sampleRate * 0.45 || amp <= 0) return;
    const a = attack || 0.003, o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + a);
    g.gain.setTargetAtTime(0, t + a, tau);
    o.connect(g);
    g.connect(out);
    o.start(t);
    o.stop(t + a + tau * 6 + 0.05);
  }

  // Двухоператорный FM-синтез: модулятор меняет частоту несущей. Яркость и громкость затухают независимо, имитируя удар по звучащему телу.
  function fm(ctx, out, t, f, v, p) {
    const o = place(ctx, out, p.pan), a = p.attack || 0.003, hold = p.hold || 0;
    const car = ctx.createOscillator(), mod = ctx.createOscillator(), mg = ctx.createGain(), g = ctx.createGain();
    car.frequency.value = f;
    if (p.cents) car.detune.value = p.cents;
    mod.frequency.value = f * p.ratio;
    const dev = p.index * f * p.ratio;
    mg.gain.setValueAtTime(dev, t);
    mg.gain.setTargetAtTime(dev * (p.floor || 0.06), t, p.bright);
    mod.connect(mg);
    mg.connect(car.frequency);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(v, t + a);
    if (hold) g.gain.setValueAtTime(v, t + a + hold);
    g.gain.setTargetAtTime(0, t + a + hold, p.tau);
    car.connect(g);
    g.connect(o);
    const end = t + a + hold + p.tau * 6 + 0.05;
    car.start(t);
    mod.start(t);
    car.stop(end);
    mod.stop(end);
  }

  // Тембры инструментов

  // Маримба: округлая основа и короткий деревянный удар.
  function mallet(ctx, out, t, f, v, pan) {
    const d = Math.pow(523 / f, 0.4);
    fm(ctx, out, t, f, 0.3 * v, { ratio: 1, index: 1.4, bright: 0.045, tau: 0.42 * d, pan });
    fm(ctx, out, t, f, 0.06 * v, { ratio: 4, index: 0.5, bright: 0.02, tau: 0.06, pan });
  }

  // Короткий полый деревянный тембр.
  function wood(ctx, out, t, f, v, pan) {
    fm(ctx, out, t, f, 0.3 * v, { ratio: 2, index: 1, bright: 0.03, tau: 0.2 * Math.pow(587 / f, 0.4), pan });
    fm(ctx, out, t, f, 0.04 * v, { ratio: 5.4, index: 0.4, bright: 0.012, tau: 0.03, pan });
  }

  // Две слегка расстроенные FM-партии создают биения стеклянного колокольчика.
  function bell(ctx, out, t, f, v, pan) {
    const d = Math.pow(1000 / f, 0.5);
    fm(ctx, out, t, f, 0.14 * v, { ratio: 3.5, index: 0.9, bright: 0.35, tau: 1.1 * d, pan, cents: -4 });
    fm(ctx, out, t, f, 0.14 * v, { ratio: 3.5, index: 0.9, bright: 0.35, tau: 1.1 * d, pan, cents: 4 });
  }

  // Электропиано: мягкий FM-тембр и короткий металлический призвук удара.
  function ep(ctx, out, t, f, v, pan) {
    const d = Math.pow(440 / f, 0.3);
    fm(ctx, out, t, f, 0.22 * v, { ratio: 1, index: 0.9, bright: 0.45, tau: 1.3 * d, pan });
    fm(ctx, out, t, f, 0.04 * v, { ratio: 14, index: 0.25, bright: 0.01, tau: 0.035, pan });
  }

  // Щипок: расстроенные пилообразные осцилляторы проходят через закрывающийся фильтр, снизу добавляется синусоида.
  function pluck(ctx, out, t, f, v, pan) {
    const o = place(ctx, out, pan), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    lp.type = 'lowpass';
    lp.Q.value = 1.5;
    lp.frequency.setValueAtTime(Math.min(11000, f * 9), t);
    lp.frequency.setTargetAtTime(f * 1.5, t, 0.08);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.11 * v, t + 0.003);
    g.gain.setTargetAtTime(0, t + 0.003, 0.3);
    lp.connect(g);
    g.connect(o);
    [-9, 9].forEach((c) => {
      const s = ctx.createOscillator();
      s.type = 'sawtooth';
      s.frequency.value = f;
      s.detune.value = c;
      s.connect(lp);
      s.start(t);
      s.stop(t + 2);
    });
    mode(ctx, o, t, f, 0.12 * v, 0.32);
  }

  // Мягкий синусоидальный тон с небольшой добавкой октавы.
  function blip(ctx, out, t, f, v, pan, tau) {
    const o = place(ctx, out, pan), g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.28 * v, t + 0.005);
    g.gain.setTargetAtTime(0, t + 0.005 + tau * 0.5, tau);
    g.connect(o);
    [[1, 1], [2, 0.12]].forEach(([r, a]) => {
      const s = ctx.createOscillator(), sg = ctx.createGain();
      s.frequency.setValueAtTime(f * r * 1.02, t);
      s.frequency.setTargetAtTime(f * r, t, 0.01);
      sg.gain.value = a;
      s.connect(sg);
      sg.connect(g);
      s.start(t);
      s.stop(t + tau * 7 + 0.1);
    });
  }

  // Низкая синусоида с быстрым нарастанием и плавным затуханием.
  function sub(ctx, out, t, f, v, len) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.3 * v, t + 0.015);
    g.gain.setTargetAtTime(0, t + 0.015 + len * 0.3, len * 0.4);
    g.connect(out);
    [[1, 1], [2, 0.12]].forEach(([r, a]) => {
      const s = ctx.createOscillator(), sg = ctx.createGain();
      s.frequency.value = f * r;
      sg.gain.value = a;
      s.connect(sg);
      sg.connect(g);
      s.start(t);
      s.stop(t + len * 3 + 0.1);
    });
  }

  // Фоновый тембр из треугольных и пилообразных волн через плавно открывающийся фильтр.
  function pad(ctx, out, t, freqs, dur, v) {
    const lp = ctx.createBiquadFilter(), g = ctx.createGain();
    lp.type = 'lowpass';
    lp.Q.value = 0.4;
    lp.frequency.setValueAtTime(600, t);
    lp.frequency.linearRampToValueAtTime(1300, t + dur * 0.6);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(v, t + dur * 0.3);
    g.gain.setTargetAtTime(0, t + dur * 0.8, dur * 0.25);
    lp.connect(g);
    g.connect(out);
    freqs.forEach((f, i) => {
      const p = place(ctx, lp, (i % 2 ? 0.35 : -0.35));
      [['triangle', 0, 0.05], ['sawtooth', 7, 0.016], ['sawtooth', -7, 0.016]].forEach(([type, c, a]) => {
        const s = ctx.createOscillator(), sg = ctx.createGain();
        s.type = type;
        s.frequency.value = f;
        s.detune.value = c;
        sg.gain.value = a / Math.sqrt(freqs.length);
        s.connect(sg);
        sg.connect(p);
        s.start(t);
        s.stop(t + dur * 2.2);
      });
    });
  }

  // Щипковая струна по Karplus–Strong. Цикл состоит из целого числа отсчётов, а playbackRate компенсирует округление длины до нужной частоты.
  const strings = new Map();
  function stringBuf(ctx, f, tau) {
    const sr = ctx.sampleRate, P = Math.max(4, Math.round(sr / f + 0.5)), f0 = sr / (P - 0.5);
    const key = `${sr}|${P}|${tau}`;
    if (strings.has(key)) return [strings.get(key), f / f0];
    const len = Math.round(sr * Math.min(4.5, tau * 6)), rho = Math.exp(-1 / (tau * f0));
    const line = new Float32Array(P);
    let lp = 0, mean = 0;
    for (let i = 0; i < P; i++) {
      lp += (Math.random() * 2 - 1 - lp) * 0.45;
      const x = i / P, tri = x < 0.25 ? x / 0.25 : (1 - x) / 0.75;
      line[i] = 0.4 * lp + 0.8 * tri;
      mean += line[i] / P;
    }
    for (let i = 0; i < P; i++) line[i] -= mean;
    const buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0);
    for (let i = 0, k = 0; i < len; i++) {
      const a = line[k], b = line[(k + 1) % P];
      d[i] = a;
      line[k] = rho * 0.5 * (a + b);
      k = (k + 1) % P;
    }
    strings.set(key, buf);
    return [buf, f / f0];
  }
  function harp(ctx, out, t, f, v, pan) {
    const o = place(ctx, out, pan), tau = +(0.8 * Math.pow(440 / f, 0.5)).toFixed(2);
    const [buf, rate] = stringBuf(ctx, f, tau);
    const s = ctx.createBufferSource(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = buf;
    s.playbackRate.value = rate;
    lp.type = 'lowpass';
    lp.frequency.value = Math.min(7000, f * 7);
    g.gain.value = 0.2 * v;
    s.connect(lp);
    lp.connect(g);
    g.connect(o);
    s.start(t);
  }

  // Микширование: прямой сигнал, перекрёстное стереоэхо и затухающий ревербератор, затем компрессия и смягчение верхних частот.

  function hall(ctx) {
    const sr = ctx.sampleRate, len = Math.round(sr * 2.8), pre = Math.round(sr * 0.016);
    const ir = ctx.createBuffer(2, len, sr);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      let lp = 0;
      for (let i = pre; i < len; i++) {
        const t = (i - pre) / sr;
        lp += (Math.random() * 2 - 1 - lp) * (0.08 + 0.8 * Math.exp(-t * 2.2));
        d[i] = lp * Math.exp(-t / 0.55) * Math.min(1, t / 0.008);
      }
    }
    const conv = ctx.createConvolver();
    conv.buffer = ir;
    return conv;
  }

  function mix(ctx, out, def) {
    const spb = 60 / def.bpm;
    const inp = ctx.createGain(), top = ctx.createBiquadFilter(), comp = ctx.createDynamicsCompressor(), level = ctx.createGain();
    top.type = 'highshelf';
    top.frequency.value = 7000;
    top.gain.value = -3;
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 2.5;
    comp.attack.value = 0.006;
    comp.release.value = 0.35;
    level.gain.value = def.gain;
    top.connect(comp);
    comp.connect(level);
    level.connect(out);
    inp.connect(top);

    const room = hall(ctx), wet = ctx.createGain();
    wet.gain.value = def.wet;
    room.connect(top);
    inp.connect(wet);
    wet.connect(room);

    const [beats, fb, amt] = def.echo;
    const hp = ctx.createBiquadFilter(), lp = ctx.createBiquadFilter(), dl = ctx.createDelay(4), dr = ctx.createDelay(4);
    const fl = ctx.createGain(), fr = ctx.createGain(), merge = ctx.createChannelMerger(2), send = ctx.createGain();
    hp.type = 'highpass';
    hp.frequency.value = 300;
    lp.type = 'lowpass';
    lp.frequency.value = 4000;
    dl.delayTime.value = dr.delayTime.value = beats * spb;
    fl.gain.value = fr.gain.value = fb;
    send.gain.value = amt;
    inp.connect(hp);
    hp.connect(lp);
    lp.connect(dl);
    dl.connect(fl);
    fl.connect(dr);
    dr.connect(fr);
    fr.connect(dl);
    dl.connect(merge, 0, 0);
    dr.connect(merge, 0, 1);
    merge.connect(send);
    send.connect(top);
    send.connect(wet);
    return inp;
  }

  // Описания сигналов задают темп, число долей, эхо, реверберацию и относительный уровень. bloom — отдельный слой, добавляемый при нарастании будильника.

  const seq = (ctx, o, t, spb, inst, notes) => notes.forEach(([n, b, v, pan]) => inst(ctx, o, t + b * spb, hz(n), v, pan || 0));

  const TONES = {
    timer: [
      {
        id: 'glint', name: 'Glint', about: 'A light synth-marimba figure that sparkles and echoes.',
        bpm: 120, beats: 4, echo: [0.75, 0.28, 0.24], wet: 0.3, gain: 0.299,
        play(ctx, o, t, spb) {
          seq(ctx, o, t, spb, mallet, [['E5', 0, 0.9, -0.2], ['B5', 0.5, 0.7, 0.2], ['G#5', 0.75, 0.6, -0.1], ['E6', 1, 0.85, 0.15], ['B5', 1.5, 0.65, -0.2],
            ['C#6', 2, 0.8, 0.2], ['B5', 2.5, 0.65, -0.15], ['G#5', 2.75, 0.55, 0.1], ['F#5', 3, 0.75, -0.1], ['G#5', 3.5, 0.6, 0.15]]);
          sub(ctx, o, t, hz('E3'), 0.5, 0.6);
        },
      },
      {
        id: 'beacon', name: 'Beacon', about: 'Soft, round tones in a steady pattern, echoing left and right.',
        bpm: 120, beats: 4, echo: [0.75, 0.3, 0.26], wet: 0.25, gain: 0.279,
        play(ctx, o, t, spb) {
          [['A5', 0, 0.8, 0.06], ['A5', 0.25, 0.7, 0.06], ['C#6', 0.5, 0.9, 0.16], ['A5', 2, 0.8, 0.06], ['A5', 2.25, 0.7, 0.06], ['E6', 2.5, 0.9, 0.2]]
            .forEach(([n, b, v, tau], i) => blip(ctx, o, t + b * spb, hz(n), v, i % 3 === 2 ? 0 : (i % 2 ? 0.15 : -0.15), tau));
        },
      },
      {
        id: 'dewdrop', name: 'Dewdrop', about: 'Glass bells falling gently, with long echoes.',
        bpm: 100, beats: 4, echo: [0.75, 0.35, 0.3], wet: 0.4, gain: 0.335,
        play(ctx, o, t, spb) {
          seq(ctx, o, t, spb, bell, [['B5', 0, 0.85, -0.3], ['E6', 0.5, 0.7, 0.2], ['G#6', 1, 0.75, -0.1], ['F#6', 2, 0.7, 0.3], ['E6', 2.5, 0.6, -0.2], ['B5', 3, 0.6, 0.1]]);
        },
      },
      {
        id: 'bamboo', name: 'Bamboo', about: 'A wooden tune, light and dry, over a soft low note.',
        bpm: 112, beats: 4, echo: [0.5, 0.2, 0.16], wet: 0.28, gain: 0.355,
        play(ctx, o, t, spb) {
          seq(ctx, o, t, spb, wood, [['D5', 0, 0.9, -0.15], ['F#5', 0.5, 0.7, 0.15], ['A5', 1, 0.8, -0.1], ['B5', 1.75, 0.75, 0.2],
            ['A5', 2.25, 0.7, -0.15], ['F#5', 2.5, 0.65, 0.1], ['E5', 3, 0.75, -0.1], ['F#5', 3.5, 0.6, 0.15]]);
          sub(ctx, o, t, hz('D3'), 0.45, 0.5);
        },
      },
    ],
    alarm: [
      {
        id: 'horizon', name: 'Horizon', about: 'A bright, hopeful pluck melody over a soft chord; bass and bells bloom in as it grows.',
        bpm: 104, beats: 8, echo: [0.75, 0.3, 0.2], wet: 0.35, gain: 0.275, bloom: true,
        play(ctx, o, t, spb, core, bloom) {
          if (core) {
            seq(ctx, o, t, spb, pluck, [['A5', 0, 0.9, -0.1], ['F#5', 0.5, 0.7, 0.15], ['E5', 1.5, 0.75, -0.15], ['F#5', 2, 0.7, 0.1], ['A5', 2.5, 0.8, -0.1], ['C#6', 3.5, 0.85, 0.15],
              ['B5', 4, 0.9, -0.1], ['A5', 4.5, 0.7, 0.15], ['F#5', 5, 0.75, -0.15], ['D5', 6, 0.75, 0.1], ['E5', 6.5, 0.7, -0.1], ['F#5', 7, 0.75, 0.15]]);
            pad(ctx, o, t, ['D3', 'A3', 'E4', 'F#4', 'C#5'].map(hz), 4 * spb, 0.5);
            pad(ctx, o, t + 4 * spb, ['G3', 'D4', 'F#4', 'A4', 'B4'].map(hz), 4 * spb, 0.5);
          }
          if (bloom) {
            [['D2', 0, 0.9], ['D2', 1.5, 0.55], ['D2', 2.5, 0.7], ['G2', 4, 0.9], ['G2', 5.5, 0.55], ['A2', 6.5, 0.7]]
              .forEach(([n, b, v]) => sub(ctx, o, t + b * spb, hz(n), v, 0.6));
            seq(ctx, o, t, spb, bell, [['A6', 0, 0.35, 0.3], ['C#7', 3.5, 0.3, -0.3], ['B6', 4, 0.35, 0.3], ['F#6', 7, 0.3, -0.3]]);
          }
        },
      },
      {
        id: 'silk', name: 'Silk', about: 'Soft electric piano chords with glass bells drifting over them.',
        bpm: 92, beats: 8, echo: [0.75, 0.32, 0.22], wet: 0.45, gain: 0.204, bloom: true,
        play(ctx, o, t, spb, core, bloom) {
          if (core) {
            const roll = (notes, b, v) => notes.forEach((n, i) => ep(ctx, o, t + b * spb + i * 0.025, hz(n), v, (i - 2) * 0.15));
            roll(['F3', 'C4', 'E4', 'G4', 'A4'], 0, 0.8);
            roll(['E4', 'G4', 'A4'], 2.5, 0.5);
            roll(['D3', 'A3', 'C4', 'E4', 'F4'], 4, 0.8);
            roll(['C4', 'E4', 'F4'], 6.5, 0.5);
            seq(ctx, o, t, spb, bell, [['C6', 1, 0.55, 0.3], ['A5', 1.5, 0.45, -0.2], ['E6', 3, 0.5, 0.2], ['D6', 5, 0.55, -0.3], ['A5', 5.5, 0.45, 0.2], ['C6', 7, 0.5, -0.1]]);
          }
          if (bloom) {
            sub(ctx, o, t, hz('F2'), 0.85, 0.9);
            sub(ctx, o, t + 4 * spb, hz('D2'), 0.85, 0.9);
            seq(ctx, o, t, spb, bell, [['G6', 2.5, 0.3, -0.35], ['F6', 6.5, 0.3, 0.35]]);
          }
        },
      },
      {
        id: 'rise', name: 'Rise', about: 'A synth-marimba climbing chord by chord; a pulsing bass and a pad bloom in.',
        bpm: 116, beats: 8, echo: [0.75, 0.25, 0.18], wet: 0.3, gain: 0.288, bloom: true,
        play(ctx, o, t, spb, core, bloom) {
          const chords = [['E5', 'G#5', 'B5', 'E6'], ['E5', 'G#5', 'C#6', 'E6'], ['E5', 'A5', 'C#6', 'E6'], ['F#5', 'B5', 'D#6', 'F#6']];
          if (core) chords.forEach((c, k) => c.forEach((n, i) => mallet(ctx, o, t + (k * 2 + i * 0.5) * spb, hz(n), 0.65 + 0.1 * (i === 3) + 0.05 * k, (i - 1.5) * 0.2)));
          if (bloom) {
            ['E2', 'C#2', 'A1', 'B1'].forEach((n, k) => {
              for (let e = 0; e < 4; e++) sub(ctx, o, t + (k * 2 + e * 0.5) * spb, hz(n), e ? 0.5 : 0.75, 0.22);
            });
            pad(ctx, o, t, ['E3', 'B3', 'G#4'].map(hz), 4 * spb, 0.35);
            pad(ctx, o, t + 4 * spb, ['A3', 'E4', 'C#5'].map(hz), 4 * spb, 0.35);
          }
        },
      },
      {
        id: 'harbor', name: 'Harbor', about: 'A dreamy harp rolling through three chords, echoing; a pad and bells bloom in.',
        bpm: 120, beats: 9, echo: [1.5, 0.32, 0.22], wet: 0.45, gain: 0.822, bloom: true,
        play(ctx, o, t, spb, core, bloom) {
          const bars = [['C3', 'G3', 'E4', 'B4', 'G4', 'E4'], ['A2', 'E3', 'C4', 'B4', 'G4', 'E4'], ['F2', 'C3', 'A3', 'E4', 'B4', 'A4']];
          if (core) bars.forEach((bar, k) => bar.forEach((n, i) => harp(ctx, o, t + (k * 3 + i * 0.5) * spb, hz(n), i === 3 ? 0.95 : 0.75, (i - 2.5) * 0.15)));
          if (bloom) {
            pad(ctx, o, t, ['C4', 'G4', 'E5'].map(hz), 3 * spb, 0.3);
            pad(ctx, o, t + 3 * spb, ['A3', 'E4', 'C5'].map(hz), 3 * spb, 0.3);
            pad(ctx, o, t + 6 * spb, ['F3', 'C4', 'A4'].map(hz), 3 * spb, 0.3);
            seq(ctx, o, t, spb, bell, [['E6', 0, 0.35, 0.3], ['B5', 3, 0.35, -0.3], ['A5', 6, 0.35, 0.3]]);
          }
        },
      },
    ],
  };
  const BY_ID = {};
  for (const list of Object.values(TONES)) for (const d of list) BY_ID[d.id] = d;

  // Длина цикла округляется до блоков по 128 отсчётов, чтобы повторные FM-проходы совпадали по фазе рендера. Несколько проходов заполняют хвосты эффектов: первые образуют вступление, последний — установившийся бесшовный цикл.

  const TAIL = 3;
  const passes = (def) => (def.beats * 60 / def.bpm < 3 ? 4 : 3);
  const cache = new Map();
  const loopFrames = (def, sr) => Math.max(1, Math.round((def.beats * 60 * sr) / def.bpm / 128)) * 128;

  async function render(def, sr, passes, tail, core, bloom) {
    const spb = 60 / def.bpm, N = loopFrames(def, sr), L = N / sr;
    const off = new OfflineContext(2, N * passes + Math.round(tail * sr), sr);
    const o = mix(off, off.destination, def);
    for (let i = 0; i < passes; i++) def.play(off, o, i * L, spb, core, bloom);
    return { buf: await off.startRendering(), N };
  }

  function slice(buf, from, len) {
    const out = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: buf.sampleRate });
    for (let c = 0; c < 2; c++) out.copyToChannel(buf.getChannelData(c).subarray(from, from + len), c);
    return out;
  }

  async function stem(def, sr, core, bloom) {
    const n = passes(def), { buf, N } = await render(def, sr, n, 0, core, bloom);
    return { intro: slice(buf, 0, N * (n - 1)), loop: slice(buf, N * (n - 1), N) };
  }

  // Кэширует подготовку циклического сигнала для конкретной частоты дискретизации. Хранит обещание подготовки, но удаляет его при отказе. Проверка идентичности не даёт старому отказу удалить новую попытку.
  function remember(key, promise) {
    const pending = promise.catch((err) => {
      if (cache.get(key) === pending) cache.delete(key);
      throw err;
    });
    cache.set(key, pending);
  }

  function prepare(sr, id) {
    const def = BY_ID[id];
    if (!def) return Promise.resolve(null);
    const key = `${sr}|${id}`;
    if (!cache.has(key)) {
      remember(key, Promise.all([stem(def, sr, true, false), def.bloom ? stem(def, sr, false, true) : null])
        .then(([core, bloom]) => ({ len: loopFrames(def, sr) / sr, core, bloom })));
    }
    return cache.get(key);
  }

  // Подготавливает оба слоя для однократного воспроизведения с полным хвостом.
  function single(sr, id) {
    const def = BY_ID[id];
    if (!def) return Promise.resolve(null);
    const key = `${sr}|${id}|once`;
    if (!cache.has(key)) remember(key, render(def, sr, 1, TAIL, true, true).then((r) => r.buf));
    return cache.get(key);
  }

  // Циклическое воспроизведение нарастает от from до полного уровня за grow секунд; дополнительный слой подключается после первой четверти нарастания.
  function ring(ctx, id, opts) {
    const o = opts || {}, from = o.from == null ? 0.35 : o.from, grow = o.grow == null ? 30 : o.grow;
    const master = ctx.createGain(), srcs = [];
    master.gain.value = 0;
    master.connect(o.out || ctx.destination);
    let stopped = false, t0 = 0;
    prepare(ctx.sampleRate, id).then((p) => {
      if (stopped || !p) { master.disconnect(); return; }
      t0 = ctx.currentTime + 0.05;
      master.gain.setValueAtTime(from, t0);
      if (from < 1) master.gain.linearRampToValueAtTime(1, t0 + grow);
      [[p.core, false], [p.bloom, true]].forEach(([s, isBloom]) => {
        if (!s) return;
        const g = ctx.createGain();
        if (isBloom && from < 1) {
          g.gain.value = 0;
          g.gain.setValueAtTime(0, t0 + grow * 0.25);
          g.gain.linearRampToValueAtTime(1, t0 + grow);
        }
        g.connect(master);
        const a = ctx.createBufferSource(), b = ctx.createBufferSource();
        a.buffer = s.intro;
        b.buffer = s.loop;
        b.loop = true;
        a.connect(g);
        b.connect(g);
        a.start(t0);
        b.start(t0 + s.intro.duration);
        srcs.push(a, b);
      });
    }).catch(() => { stopped = true; srcs.forEach((s) => { try { s.stop(); } catch (err) {} }); master.disconnect(); });
    return {
      level: () => (t0 ? Math.min(1, from + ((1 - from) * Math.max(0, ctx.currentTime - t0)) / grow) : from),
      elapsed: () => (t0 ? Math.max(0, ctx.currentTime - t0) : 0),
      stop(fade) {
        if (stopped) return;
        stopped = true;
        const f = fade == null ? 0.3 : fade, t = ctx.currentTime;
        master.gain.cancelScheduledValues(t);
        master.gain.setValueAtTime(master.gain.value, t);
        master.gain.linearRampToValueAtTime(0, t + f);
        srcs.forEach((s) => { try { s.stop(t + f + 0.05); } catch (err) { } });
        setTimeout(() => master.disconnect(), (f + 0.3) * 1000);
      },
    };
  }

  // Однократный сигнал возвращает ready с длительностью и stop для плавной остановки. При отказе подготовки ready разрешается нулём.
  function once(ctx, id, opts) {
    const o = opts || {}, g = ctx.createGain();
    let src = null, stopped = false;
    g.gain.value = o.level == null ? 1 : o.level;
    g.connect(o.out || ctx.destination);
    const ready = single(ctx.sampleRate, id).then((buf) => {
      if (stopped || !buf) { g.disconnect(); return 0; }
      src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(g);
      src.onended = () => g.disconnect();
      src.start();
      return buf.duration;
    }).catch(() => { stopped = true; g.disconnect(); return 0; });
    return {
      ready,
      stop(fade) {
        if (stopped) return;
        stopped = true;
        if (!src) return;
        const f = fade == null ? 0.2 : fade, t = ctx.currentTime;
        g.gain.cancelScheduledValues(t);
        g.gain.setValueAtTime(g.gain.value, t);
        g.gain.linearRampToValueAtTime(0, t + f);
        src.stop(t + f + 0.02);
      },
    };
  }

  // Удаляет подготовленные буферы выбранного сигнала из кэша.
  function forget(id) {
    for (const key of [...cache.keys()]) if (key.split('|')[1] === id) cache.delete(key);
  }

  return { list: TONES, prepare, single, ring, once, forget, hz };
}
