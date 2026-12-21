// Сигналы таймеров, будильников и молитв поверх синтезатора tones.js. Кольцевой сигнал работает до остановки, напоминание и предпрослушивание — однократно. Подготовка буферов не доказывает разрешение или слышимость аудио.
export function initSounds({ T, settings: settingsState, audio, getAlarms, subscribe: subscribeSettings }) {
  const set = settingsState;
  const ctx = () => { try { return audio(); } catch (err) { return null; } };
  const use = (id) => !!id && id !== 'off';
  const SILENT = { stop() {}, level: () => 0, elapsed: () => 0, ready: Promise.resolve(0) };

  // Собирает звуки включённых функций; отключённые варианты не требуют подготовки.
  const wanted = () => [
    set.clockTap && set.timerSound,
    getAlarms() && getAlarms().list().some((a) => a.on) && set.alarmSound,
    set.prayer && set.prayerSound,
  ].filter(use);

  let unlocked = false, ready = [];
  function prepare() {
    const c = unlocked && ctx();
    if (!c) return;
    const now = wanted();
    ready.filter((id) => !now.includes(id)).forEach(T.forget);
    now.forEach((id) => T.prepare(c.sampleRate, id).catch(() => {}));
    ready = now;
  }
  // После первого нажатия пробуем создать аудиоконтекст и заранее подготовить используемые сигналы.
  window.addEventListener('pointerdown', () => {
    unlocked = true;
    setTimeout(prepare, 1500);
  }, { once: true, capture: true });
  subscribeSettings((key) => { if (key === null || key === 'clockTap' || key === 'prayer' || key === 'alarms' || /Sound$/.test(key)) prepare(); });

  let preview = null;
  const soundsApi = {
    // Однократное воспроизведение с уровнем 0–1.
    play(id, level) {
      const c = ctx();
      return c && use(id) ? T.once(c, id, { level }) : SILENT;
    },
    // Новое предпрослушивание плавно останавливает предыдущее.
    preview(id) {
      if (preview) preview.stop(0.15);
      preview = soundsApi.play(id, 0.8);
    },
    // Повторяет сигнал до stop; level и elapsed описывают нарастание.
    ring(id) {
      const c = ctx();
      return c && use(id) ? T.ring(c, id) : SILENT;
    },
    // Заранее подготавливает сигнал приближающегося события, чтобы уменьшить задержку запуска.
    soon(id) {
      const c = use(id) && ctx();
      if (c) T.prepare(c.sampleRate, id).catch(() => {});
    },
    prepare,
  };
  return soundsApi;
}
