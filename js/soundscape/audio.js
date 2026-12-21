import { scapeEngine } from './engine.js';
// Аудиовывод владеет ленивой сборкой графа, Worklet/fallback и параметрами модели; уровни микса читает при запуске через callback.
  export function createScapeAudio({ set, audio, levelsNow, volGain }) {
    // Граф вывода: движок → fade → duck → volume → выход. Параллельно подключены короткая реверберация и анализатор индикатора.

    const WORKLET = () => `const make = ${scapeEngine.toString()};
class DodScape extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.e = make(sampleRate);
    this.e.set((options && options.processorOptions && options.processorOptions.levels) || {});
    this.port.onmessage = (m) => this.e.set(m.data);
    this.n = 0;
  }
  process(inputs, outputs) {
    const o = outputs[0];
    this.e.render(o[0], o[1] || o[0], o[0].length);
    // Периодически отправляем величину порыва дождя из аудиопотока в визуальную модель.
    if ((this.n += o[0].length) >= sampleRate / 4) { this.n = 0; this.port.postMessage({ surge: this.e.surge() }); }
    return true;
  }
}
registerProcessor('dod-scape', DodScape);`;

    // Генерирует короткий затухающий стереоимпульс реверберации со смягчением верхних частот.
    function space(ctx) {
      const sr = ctx.sampleRate, len = Math.floor(sr * 1.6), buf = ctx.createBuffer(2, len, sr);
      for (let c = 0; c < 2; c++) {
        const d = buf.getChannelData(c);
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i / sr;
          lp += (Math.random() * 2 - 1 - lp) * Math.min(1, 0.9 * Math.exp(-t * 2.2) + 0.05);
          d[i] = t < 0.012 ? 0 : lp * Math.exp(-t / 0.32);
        }
      }
      return buf;
    }

    // Преобразует интенсивность и приглушение дождя в параметры модели, частично компенсируя потерю уровня фильтром.
    const BASE = scapeEngine(48000).STYLES;
    const RAIN_BASE = BASE.rain.dodDefault;
    function rainTune() {
      const t = set.rainIntensity, bed = 0.35 + 1.15 * t;
      const muffle = Math.round(set.rainMuffle * (1 + 0.2 * t));
      return {
        bed, air: (RAIN_BASE.air * bed) / RAIN_BASE.bed, muffle,
        gain: RAIN_BASE.gain * Math.pow(RAIN_BASE.muffle / muffle, 0.2), dynamic: set.rainDynamic,
      };
    }

    // Преобразует расширенные настройки в параметры моделей; расстояние меняет спектр с частичной компенсацией громкости.
    const far = (d) => (d >= 7990 ? 0 : Math.round(d));
    const farGain = (base, d) => Math.pow(base / Math.min(8000, d), 0.2);

    // Интенсивность ручья увеличивает количество пузырьков, глубину и частоту групп событий.
    function streamTune() {
      const b = BASE.stream.dodDefault, k = 0.4 + 1.2 * set.streamIntensity, s = Math.sqrt(k), d = set.streamDistance;
      return {
        rate: b.rate * k, glugRate: b.glugRate * k, rush: b.rush * s, deep: b.deep * s, burst: +(b.burst * (0.8 + 0.2 * k)).toFixed(2),
        distance: far(d), gain: b.gain * farGain(b.distance, d),
      };
    }

    // Сила ветра меняет порывы и низкочастотное давление; верх остаётся ограничен около 7 кГц.
    function windTune() {
      const b = BASE.wind.dodDefault, t = set.windIntensity;
      const fo = Math.max(0, 0.5 - t) * 1.2, d = Math.round(7000 * Math.pow(1200 / 7000, fo));
      return { gusts: b.gusts * 2 * t, rumbleF: b.rumbleF * (0.7 + 0.6 * t), distance: d, gain: b.gain * farGain(7000, d) };
    }

    // Интенсивность волн меняет размер, интервалы, брызги и нижний шум.
    function wavesTune() {
      const b = BASE.waves.dodDefault, t = set.wavesIntensity, k = 0.4 + 1.2 * t, g = 1.25 - 0.5 * t, d = set.wavesDistance;
      return {
        sizeMin: b.sizeMin * k, sizeMax: b.sizeMax * k, gapMin: b.gapMin * g, gapMax: b.gapMax * g,
        spray: b.spray * k, rumble: b.rumble * k, sea: b.sea * Math.sqrt(k),
        distance: far(d), gain: b.gain * farGain(b.distance, d),
      };
    }

    // Мягкость шума ограничивает верх и компенсирует изменение относительного уровня.
    const SOFT_DB = [[0, -0.9], [0.3, 0], [0.6, 1], [1, 5.5]];
    function brownTune() {
      const b = BASE.brown.dodDefault, s = set.brownSoft;
      let dB = 0;
      for (let i = 1; i < SOFT_DB.length; i++) {
        const [x0, y0] = SOFT_DB[i - 1], [x1, y1] = SOFT_DB[i];
        if (s <= x1) { dB = y0 + ((y1 - y0) * (s - x0)) / (x1 - x0); break; }
      }
      return { dark: s, gain: b.gain * Math.pow(10, dB / 20) };
    }

    // 30% соответствует балансу пресета: плотность растёт линейно, амплитуда мягче через корень; при нуле новые события не планируются, начавшиеся спокойно затухают, пламя не меняется.
    function fireTune() {
      const b = BASE.fire.dodDefault, amount = set.fireCrackle, density = amount / 0.3;
      const level = Math.sqrt(density);
      return { intensity: set.fireIntensity, crackle: b.crackle * level, crackleRate: b.crackleRate * density, crackleBurst: b.crackleBurst * density, pop: b.pop * level, settle: b.settle * level };
    }

    const tunes = () => ({ rain: rainTune(), stream: streamTune(), wind: windTune(), waves: wavesTune(), fire: fireTune(), brown: brownTune() });
    const TUNE_KEYS = new Set(['fireIntensity', 'fireCrackle', 'rainIntensity', 'rainMuffle', 'rainDynamic', 'streamIntensity', 'streamDistance', 'windIntensity', 'wavesIntensity', 'wavesDistance', 'brownSoft']);

    let G = null, building = null, surgeNow = 0;
    // Ленивая сборка одного аудиографа объединяет одновременные обращения. Неудачная попытка сбрасывает building, чтобы повтор не получил навсегда закэшированный null; успешный граф переиспользуется.
    function graph() {
      if (G) return Promise.resolve(G);
      if (building) return building;
      building = (async () => {
        const ctx = audio();
        if (!ctx) return null;
        let node, send;
        try {
          if (!ctx.audioWorklet || typeof AudioWorkletNode !== 'function') throw new Error('no worklets');
          const url = URL.createObjectURL(new Blob([WORKLET()], { type: 'text/javascript' }));
          try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
          node = new AudioWorkletNode(ctx, 'dod-scape', {
            numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
            processorOptions: { levels: Object.assign(levelsNow(), { tune: tunes() }) },
          });
          send = (m) => node.port.postMessage(m);
          node.port.onmessage = (m) => { if (m.data && typeof m.data.surge === 'number') surgeNow = m.data.surge; };
        } catch (err) {
          // При недоступном AudioWorklet тот же движок заполняет блоки через ScriptProcessor на странице.
          const e = scapeEngine(ctx.sampleRate);
          e.set({ tune: tunes() });
          node = ctx.createScriptProcessor(4096, 0, 2);
          node.onaudioprocess = (ev) => { const b = ev.outputBuffer; e.render(b.getChannelData(0), b.getChannelData(1), b.length); surgeNow = e.surge(); };
          send = (m) => e.set(m);
        }
        const fade = ctx.createGain(), duck = ctx.createGain(), vol = ctx.createGain();
        const verb = ctx.createConvolver(), wet = ctx.createGain(), meter = ctx.createAnalyser();
        fade.gain.value = 0;
        vol.gain.value = volGain();
        wet.gain.value = 0.16;
        verb.buffer = space(ctx);
        meter.fftSize = 512;
        meter.smoothingTimeConstant = 0.55;
        node.connect(fade);
        fade.connect(duck);
        duck.connect(vol);
        duck.connect(meter);
        vol.connect(ctx.destination);
        vol.connect(verb);
        verb.connect(wet);
        wet.connect(ctx.destination);
        G = { ctx, node, send, fade, duck, vol, meter, bins: new Uint8Array(meter.frequencyBinCount) };
        return G;
      })().catch(() => null).then((g) => { if (!g) building = null; return g; });
      return building;
    }

    function ramp(p, v, tau) {
      const t = G.ctx.currentTime;
      if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t);
      else p.cancelScheduledValues(t);
      p.setTargetAtTime(v, t, tau);
    }

      // Узкий рабочий API не отдаёт карточке узлы графа; graph сохранён отдельно для существующего диагностического интерфейса.
    return {
        graph, ensure: async () => !!(await graph()), tunes, TUNE_KEYS, worklet: WORKLET,
        get ready() { return !!G; }, surge: () => surgeNow,
        resume: async () => { if (G.ctx.state === 'suspended') await G.ctx.resume(); },
        send: (levels) => { if (G) G.send(levels); },
        fade: (value, tau) => { if (G) ramp(G.fade.gain, value, tau); },
        duck: (value, tau) => { if (G) ramp(G.duck.gain, value, tau); },
        volume: (value, tau) => { if (G) ramp(G.vol.gain, value, tau); },
        bands(ranges) {
          G.meter.getByteFrequencyData(G.bins);
          return ranges.map(([a, b]) => { let sum = 0; for (let j = a; j < b; j++) sum += G.bins[j]; return sum / (b - a) / 255; });
        },
      };
}
