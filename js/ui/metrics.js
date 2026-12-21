// Общие масштабы карточек и кнопка перехода в настройки; панель разрешается по нажатию после её запуска.
  export function createMetrics({ I, openSettings }) {
    const $ = (id) => document.getElementById(id);

    // Создаёт шестерёнку с переходом на страницу настроек карточки; саму панель подключает panel.js.
    const GEAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.72 10.45L21.23 10.87A9.3 9.3 0 0 1 21.23 13.13L18.72 13.55A6.9 6.9 0 0 1 17.85 15.66L19.33 17.73A9.3 9.3 0 0 1 17.73 19.33L15.66 17.85A6.9 6.9 0 0 1 13.55 18.72L13.13 21.23A9.3 9.3 0 0 1 10.87 21.23L10.45 18.72A6.9 6.9 0 0 1 8.34 17.85L6.27 19.33A9.3 9.3 0 0 1 4.67 17.73L6.15 15.66A6.9 6.9 0 0 1 5.28 13.55L2.77 13.13A9.3 9.3 0 0 1 2.77 10.87L5.28 10.45A6.9 6.9 0 0 1 6.15 8.34L4.67 6.27A9.3 9.3 0 0 1 6.27 4.67L8.34 6.15A6.9 6.9 0 0 1 10.45 5.28L10.87 2.77A9.3 9.3 0 0 1 13.13 2.77L13.55 5.28A6.9 6.9 0 0 1 15.66 6.15L17.73 4.67A9.3 9.3 0 0 1 19.33 6.27L17.85 8.34A6.9 6.9 0 0 1 18.72 10.45z"/><circle cx="12" cy="12" r="2.9"/></svg>';
    function gear(page, cls) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls ? `tp-gear ${cls}` : 'tp-gear';
      I.bind(b, 'aria-label', I.message('action.settings'));
      b.innerHTML = GEAR;
      b.addEventListener('click', () => openSettings(page));
      return b;
    }
    const units = { k: 1, pk: 1 };
    let measuredDpr = 0;
    function pixelRatio() {
      const value = window.devicePixelRatio;
      return Number.isFinite(value) && value > 0 ? value : 1;
    }
    function refresh() {
      const dpr = pixelRatio();
      // Сначала обновляем границы CSS, затем читаем probes: JS и DOM получают один масштаб.
      document.documentElement.style.setProperty('--render-dpr', String(dpr));
      units.k = ($('kProbe').offsetWidth || 1000) / 1000;
      units.pk = ($('pkProbe').offsetWidth || 1000) / 1000;
      measuredDpr = dpr;
    }

    return { units, refresh, gear, densityChanged: () => pixelRatio() !== measuredDpr };
  }
