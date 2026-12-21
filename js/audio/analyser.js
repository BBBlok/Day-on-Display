// Анализ аудиопотока хоста и декоративная пульсация при его отсутствии; вычисляется общим кадровым циклом.
  export function createAnalyser({ media, decorativeFallback = true }) {
    // Аудиоанализ

    // energy — сглаженный бас; avg — медленное среднее; kick — превышение баса над этим средним.
    const audio = { raw: null, seen: 0, everSeen: false, bands: [0, 0, 0, 0], energy: 0, avg: 0, kick: 0 };
    // Аудиовход содержит частотные корзины двух каналов; более высокие частоты усиливаются для отображения.
    const BANDS = [[1, 4], [4, 10], [10, 22], [22, 48]];
    const GAINS = [1.0, 1.5, 2.2, 3.4];

    function processAudio(dt, now) {
      const b = audio.bands;
      let e = 0;
      if (audio.raw && now - audio.seen < 1000) {
        const a = audio.raw, half = a.length >> 1;
        for (let i = 0; i < 4; i++) {
          const [lo, hi] = BANDS[i];
          let s = 0;
          for (let j = lo; j < hi; j++) s += a[j] + a[j + half];
          b[i] = Math.min(1, Math.pow((s / ((hi - lo) * 2)) * GAINS[i], 0.75));
        }
        let low = 0;
        for (let j = 0; j < 10; j++) low += a[j] + a[j + half];
        e = Math.min(1, (low / 20) * 1.4);
      } else if (decorativeFallback && media.state === 'playing' && !audio.everSeen) {
        // При отсутствии аудиопотока используется декоративная пульсация; она не означает реальный анализ звука.
        const t = now / 1000;
        for (let i = 0; i < 4; i++) {
          b[i] = 0.18 + 0.62 * Math.abs(Math.sin(t * (5.1 + i * 1.7) + i * 1.9) * Math.sin(t * (2.3 + i * 0.9) + i));
        }
        e = 0.3 + 0.2 * Math.sin(t * 0.8);
      } else {
        b.fill(0);
      }
      // Разные скорости нарастания и спада выделяют начало басового удара.
      const rate = e > audio.energy ? 14 : 3.5;
      audio.energy += (e - audio.energy) * (1 - Math.exp(-dt * rate));
      // Превышение баса над медленным средним формирует короткий импульс, а не постоянное усиление света.
      audio.avg += (e - audio.avg) * (1 - Math.exp(-dt * 1.6));
      const hit = Math.max(0, e - audio.avg - 0.04) * 3;
      audio.kick += (hit - audio.kick) * (1 - Math.exp(-dt * (hit > audio.kick ? 30 : 6)));
    }

    return {
      state: audio, step: processAudio,
      receive(arr) { audio.raw = arr; audio.seen = performance.now(); audio.everSeen = true; },
      unavailable() { audio.raw = null; },
    };
  }
