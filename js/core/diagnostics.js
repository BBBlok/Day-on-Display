// Последние 200 диагностических событий хранятся локально; ошибки не отправляются наружу.
  export function createDiagnostics() {
    // Локальная диагностика хранит последние 200 событий паузы, экрана и рендера; она помогает разбирать зависания без внешней отправки журнала.
    const DIAG_KEY = 'dod.diag.v1';
    const diag = { frames: 0, input: 0, lines: [] };
    try { diag.lines = JSON.parse(localStorage.getItem(DIAG_KEY) || '[]'); } catch (err) { diag.lines = []; }
    diag.lines = Array.isArray(diag.lines) ? diag.lines.filter(line => typeof line === 'string').slice(-200) : [];
    function note(what) {
      const d = new Date();
      diag.lines.push(`${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 8)} ${what}`);
      if (diag.lines.length > 200) diag.lines.splice(0, diag.lines.length - 200);
      try { localStorage.setItem(DIAG_KEY, JSON.stringify(diag.lines)); } catch (err) { }
    }
    window.addEventListener('error', (e) => note(`error ${e.message} @ ${String(e.filename).split('/').pop()}:${e.lineno}`));
    window.addEventListener('unhandledrejection', (e) => note(`rejection ${e.reason && e.reason.message ? e.reason.message : e.reason}`));

    return { counters: diag, note };
  }
