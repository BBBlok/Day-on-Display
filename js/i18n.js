// Локализация Day on Display: словари содержат данные, а модули интерфейса управляют привязками к DOM.
export function createI18n(root, { en, ru, es }) {
  const dictionaries = Object.create(null);
  const listeners = new Set();
  const storageKey = 'dod.locale.v1';
  let language = 'en';
  let selection = 0;
  try { language = root.localStorage.getItem(storageKey) || 'en'; } catch (_) {
    // Хранилище может быть недоступно.
  }
  // Язык из URL нужен редактору задач и браузерному превью. Он не записывает выбор обоев.
  if (root.location) {
    language = new URLSearchParams(root.location.search).get('lang') || language;
  }
  const locale = () => dictionaries[language]?.messages ? language : 'en';
  // Ищет сообщение в выбранном словаре с английским запасным вариантом, выбирает множественное число и подставляет параметры.
  function t(key, params = {}) {
    let value = dictionaries[locale()]?.messages[key] ?? dictionaries.en?.messages[key] ?? key;
    if (value && typeof value === 'object') {
      const count = Number(params.count);
      const category = new Intl.PluralRules(locale()).select(count);
      value = value[category] ?? value.other ?? dictionaries.en?.messages[key]?.other ?? key;
    }
    return String(value).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match);
  }
  const api = {
    register(code, name, source) {
      dictionaries[code] = typeof source === 'function' ? { name, load: source } : { name, messages: source };
    },
    get language() { return locale(); },
    languages: () => Object.entries(dictionaries).map(([code, entry]) => [code, entry.name]),
    t,
    // Отложенное сообщение вычисляется при отображении. Смена языка обновляет существующие узлы, сохраняя фокус, черновики и обработчики.
    message(key, params) { return { i18nKey: key, params, toString: () => t(key, typeof params === 'function' ? params() : params) }; },
    // Привязка обновляет свойство существующего узла. Отсоединённый DOM-узел удаляется из подписок при следующем обновлении.
    bind(node, property, message) {
      const update = () => {
        const value = String(message);
        if (property === 'textContent') { if (node.textContent !== value) node.textContent = value; }
        else if (node.getAttribute(property) !== value) node.setAttribute(property, value);
      };
      const refresh = () => {
        if (!node.isConnected) { listeners.delete(refresh); return; }
        update();
      };
      update();
      listeners.add(refresh);
      return () => listeners.delete(refresh);
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setLanguage: code => select(code, true),
    // Локализуем слова и форматирование, но сохраняем цифры 0–9.
    number: (value, options) => new Intl.NumberFormat(locale(), { ...options, numberingSystem: 'latn' }).format(value),
    date: (value, options) => new Intl.DateTimeFormat(locale(), { ...options, numberingSystem: 'latn' }).format(value),
    time: (value, clock24, options = {}) => new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', hourCycle: clock24 ? 'h23' : 'h12', ...options, numberingSystem: 'latn' }).format(value),
    weekday: (day, width = 'short') => new Intl.DateTimeFormat(locale(), { weekday: width }).format(new Date(2023, 0, 1 + day)),
    dayPeriod(pm) {
      const parts = new Intl.DateTimeFormat(locale(), { hour: 'numeric', hourCycle: 'h12', numberingSystem: 'latn' }).formatToParts(new Date(2023, 0, 1, pm ? 15 : 9));
      return parts.find(part => part.type === 'dayPeriod')?.value || (pm ? 'PM' : 'AM');
    },
    duration(seconds) {
      const value = Math.max(0, Math.round(seconds));
      const hours = Math.floor(value / 3600), minutes = Math.floor(value % 3600 / 60), rest = value % 60;
      return [hours && t('units.hours', {count: api.number(hours)}), minutes && t('units.minutes', {count: api.number(minutes)}), (rest || !value) && t('units.seconds', {count: api.number(rest)})].filter(v => v !== false && v !== 0).join(' ');
    },
    // Снимки словарей доступны только для чтения и проверки переводов.
    dictionary: (code) => ({ ...dictionaries[code]?.messages }),
  };
  // Пока словарь загружается, интерфейс остаётся на прежнем языке.
  // Запоздавший ответ не должен отменять более свежий выбор.
  function select(code, persist) {
    const entry = dictionaries[code];
    if (!entry) return false;
    const id = ++selection;
    const apply = () => {
      if (id !== selection || language === code) return false;
      language = code;
      if (persist) {
        try { root.localStorage.setItem(storageKey, code); } catch (_) {
          // Язык остаётся выбранным в памяти.
        }
      }
      if (root.document) root.document.documentElement.lang = code;
      for (const update of listeners) update();
      return true;
    };
    if (entry.messages) return apply();
    return entry.load().then(module => {
      entry.messages = module.messages;
      return apply();
    }, error => {
      console.warn('Не удалось загрузить язык', code, error);
      return false;
    });
  }

  api.register('en', 'English', en);
  api.register('ru', 'Русский', ru);
  api.register('es', 'Español', es);
  const initial = language;
  language = 'en';
  if (root.document) root.document.documentElement.lang = language;
  api.ready = select(initial, false);
  return api;
}
