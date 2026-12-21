// Шрифты и их асинхронная загрузка; устаревшая загрузка не меняет выбранное начертание, измерения делегируются владельцам UI.
  // Метрики шрифтов задают межбуквенный интервал; фактическую толщину часов независимо выбирает пользователь.
  const SANS = '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
  export const FONTS = {
    dmsans:  { label: 'DM Sans',    weight: 200, track: '-0.05em', family: 'DM Sans',  css: 'family=DM+Sans:opsz,wght@9..40,200..700' },
    manrope: { label: 'Manrope',    weight: 200, track: '-0.05em', family: 'Manrope',  css: 'family=Manrope:wght@200..700' },
    poppins: { label: 'Poppins',    weight: 200, track: '-0.04em', family: 'Poppins',  css: 'family=Poppins:wght@200;300;400;500;600' },
    inter:   { label: 'Inter',      weight: 200, track: '-0.05em', family: 'Inter',    css: 'family=Inter:wght@200..700' },
    geist:   { label: 'Geist',      weight: 200, track: '-0.05em', family: 'Geist',    css: 'family=Geist:wght@100..800' },
    outfit:  { label: 'Outfit',     weight: 200, track: '-0.04em', family: 'Outfit',   css: 'family=Outfit:wght@100..700' },
    serif:   { label: 'Instrument', weight: 400, track: '-0.02em', family: 'Instrument Serif', textFamily: 'Inter',
               css: 'family=Instrument+Serif&family=Inter:wght@300..700' },
    system:  { label: 'Segoe',      weight: 300, track: '-0.035em',
               display: '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif', text: SANS },
  };
  for (const f of Object.values(FONTS)) {
    if (!f.family) continue;
    f.display = `"${f.family}", ${f.textFamily ? 'Georgia, serif' : SANS}`;
    f.text = `"${f.textFamily || f.family}", ${SANS}`;
  }

  export function createTypography({ settings, reduceMotion, renderClock, refreshMetrics, onFontApplied }) {
    const $ = (id) => document.getElementById(id);
    const root = document.documentElement;
    // Загрузка и метрики шрифтов

    const fontLinks = new Map();
    function addFontCSS(query) {
      if (!query || fontLinks.has(query)) return fontLinks.get(query);
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = `https://fonts.googleapis.com/css2?${query}&display=swap`;
      const ready = onFontApplied && new Promise(resolve => {
        l.addEventListener('load', resolve, { once: true });
        l.addEventListener('error', resolve, { once: true });
      });
      fontLinks.set(query, ready);
      document.head.appendChild(l);
      return ready;
    }

    // Для бенгальского текста по необходимости подключается Anek Bangla; при недоступной сети используется системный запасной шрифт.
    const BANGLA = /[ঀ-৿]/;
    const BANGLA_CSS = 'family=Anek+Bangla:wght@100..800';
    function markBangla(el, text) {
      const bn = BANGLA.test(text);
      el.classList.toggle('is-bn', bn);
      if (bn) addFontCSS(BANGLA_CSS);
    }

    // Загружает шрифты по запросу панели, чтобы варианты можно было показать собственным начертанием.
    function loadAllFonts() {
      addFontCSS(Object.values(FONTS).map((f) => f.css).filter(Boolean).join('&'));
    }

    // Толщина часов всегда задаётся настройкой, а не автоматически выбранным шрифтом.
    const CLOCK_WEIGHTS = { thin: 200, light: 300, regular: 400, medium: 500, bold: 650 };
    const clockWeight = () => CLOCK_WEIGHTS[settings.clockWeight];

    let fontToken = 0;
    function applyFont(id, animate) {
      const f = FONTS[id];
      const token = ++fontToken;
      const sheet = addFontCSS(f.css);
      const probes = f.family
        ? [`${f.weight} 100px "${f.family}"`, `500 16px "${f.textFamily || f.family}"`]
        : [];
      const loadFaces = () => Promise.all(probes.map((p) => document.fonts.load(p).catch(() => null)));
      const loaded = sheet ? sheet.then(loadFaces) : loadFaces();
      const timeout = new Promise((r) => setTimeout(r, 3500));

      Promise.race([loaded, timeout]).then(() => {
        if (token !== fontToken) return;
        const swap = () => {
          root.style.setProperty('--font-display', f.display);
          root.style.setProperty('--font-text', f.text);
          root.style.setProperty('--clock-weight', clockWeight());
          root.style.setProperty('--clock-track', f.track);
          renderClock(true);
          refreshMetrics();
          if (onFontApplied) {
            const loaded = f.family && Array.from(document.fonts).some(face => face.family.replace(/^["']|["']$/g, '') === f.family && face.status === 'loaded');
            onFontApplied(id, !f.family ? 'system' : loaded ? 'loaded' : 'fallback');
          }
        };
        const block = $('focusBlock');
        if (!animate || reduceMotion) {
          swap();
          return;
        }
        block.getAnimations().forEach((a) => a.cancel());
        block.animate([{ opacity: 0, filter: 'blur(8px)' }], { duration: 200, easing: 'ease-in', fill: 'forwards' })
          .finished.then(() => {
            if (token !== fontToken) return;
            swap();
            block.getAnimations().forEach((a) => a.cancel());
            block.animate(
              [{ opacity: 0, filter: 'blur(8px)' }, { opacity: 1, filter: 'blur(0px)' }],
              { duration: 560, easing: 'cubic-bezier(.2, .8, .2, 1)' },
            );
          }).catch(() => {});
      });
    }

    return { loadAllFonts, applyFont, clockWeight, markBangla, addFontCSS, BANGLA, BANGLA_CSS };
  }
