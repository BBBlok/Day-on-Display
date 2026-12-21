// Единственный общий AudioContext и короткий сигнал; первый pointerdown пробует разрешить воспроизведение.
  export function createAudio() {
    // Синтез короткого сигнала без аудиофайла

    let audioCtx = null;
    function audio() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = audioCtx || new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      return audioCtx;
    }
    // Первое нажатие пробует разрешить аудио. Это не гарантия разрешения со стороны хоста или слышимости.
    window.addEventListener('pointerdown', () => { try { audio(); } catch (err) { } }, { once: true, capture: true });

    function chime(notes) {
      try {
        const ctx = audio();
        if (!ctx) return;
        const t0 = ctx.currentTime + 0.03;
        notes.forEach((f, i) => {
          const t = t0 + i * 0.17;
          // Основной тон и тихая верхняя гармоника формируют мягкий колокольчик.
          [[f, 0.14], [f * 2.01, 0.035]].forEach(([freq, peak]) => {
            const o = ctx.createOscillator(), g = ctx.createGain();
            o.type = 'sine';
            o.frequency.value = freq;
            g.gain.setValueAtTime(0.0001, t);
            g.gain.exponentialRampToValueAtTime(peak, t + 0.015);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
            o.connect(g);
            g.connect(ctx.destination);
            o.start(t);
            o.stop(t + 1.7);
          });
        });
      } catch (err) { }
    }

    return { audio, chime };
  }
