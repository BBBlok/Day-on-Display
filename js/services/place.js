import { zoneCountry } from './praytimes.js';
import { load, store } from '../ui/tool-pill.js';
// Общее место для погоды и молитв. Название разрешается через геокодер Open-Meteo, координаты задаются без сетевого поиска. Запрос нужен только при включённой погоде или молитвах.
export function initPlace({ settings: settingsState, runtime: runtimeState, emit: emitSetting, subscribe: subscribeSettings }) {
  const MIN = 60000;

  const KEY = 'dod.prayer.place.v1';  // Стабильный ключ сохранён со времени отдельного модуля молитв.
  const coords = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const saved = load(KEY, {});
  const place = { q: '', name: '', country: '', cc: '', lat: null, lng: null };
  if (saved && coords(saved.lat, saved.lng) && ['q', 'name', 'country', 'cc'].every((k) => typeof saved[k] === 'string')) Object.assign(place, saved);
  let status = 'none';
  let token = 0;
  let retryAt = 0;
  const COORDS = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
  const wanted = () => settingsState.prayer || settingsState.weather;
  const query = () => (runtimeState.place || '').trim();

  // Геокодер возвращает кандидатов по названию; уточнение после запятой помогает выбрать страну или регион.
  async function geocode(q) {
    const [name, ...rest] = q.split(',').map((s) => s.trim()).filter(Boolean);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`;
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error(`geocoder ${r.status}`);
      const body = await r.json();
      if (!body || (body.results !== undefined && !Array.isArray(body.results))) throw new Error('geocoder response');
      const list = body.results || [];
      if (list.some((x) => !x || !coords(x.latitude, x.longitude) || typeof x.name !== 'string'
        || ['country', 'country_code', 'admin1'].some((k) => x[k] != null && typeof x[k] !== 'string'))) throw new Error('geocoder result');
      const hint = rest.join(' ').toLowerCase();
      const fits = (x) => [x.country, x.country_code, x.admin1].some((v) => v && hint.includes(v.toLowerCase()));
      const x = (hint && list.find(fits)) || list[0];
      return x ? { name: x.name, country: x.country || '', cc: (x.country_code || '').toUpperCase(), lat: x.latitude, lng: x.longitude } : null;
    } finally {
      clearTimeout(timer);
    }
  }

  function settle(next) {
    status = next;
    emitSetting('placeStatus');
  }

  // Счётчик token оставляет право менять место только последнему запросу. Кэш пригоден при совпадении запроса и валидных координатах; готовность публикуется отдельно от самих полей места.
  async function resolve() {
    const q = query();
    const my = ++token;
    if (!q) return settle('none');
    const m = COORDS.exec(q);
    if (m) {
      const lat = +m[1], lng = +m[2];
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return settle('notfound');
      Object.assign(place, { q, name: '', country: '', cc: zoneCountry(), lat, lng });
      store(KEY, place);
      return settle('ok');
    }
    if (place.q === q && coords(place.lat, place.lng)) return settle('ok');
    settle('looking');
    try {
      const found = await geocode(q);
      if (my !== token) return;
      if (found) {
        Object.assign(place, found, { q });
        store(KEY, place);
      }
      settle(found ? 'ok' : 'notfound');
    } catch (err) {
      if (my !== token) return;
      retryAt = Date.now() + 2 * MIN;
      settle('offline');
    }
  }

  subscribeSettings((key) => {
    if ((key === 'place' || key === 'prayer' || key === 'weather') && wanted()) resolve();
  });
  setInterval(() => {
    if (status === 'offline' && wanted() && Date.now() > retryAt) resolve();
  }, 30000);

  const placeApi = {
    status: () => status,
    ready: () => status === 'ok' && coords(place.lat, place.lng),
    get: () => place,
    query,
  };

  if (wanted()) resolve();
  return placeApi;
}
