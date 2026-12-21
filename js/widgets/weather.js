import { load, store } from '../ui/tool-pill.js';
// Прогноз Open-Meteo для общего места из place.js. Кэш и ответы привязаны к координатам: старое место не должно менять подпись, свет или звуковой микс нового.
export function initWeather({ I, pill: toolkit, settings: settingsState, place: placeService, emit: emitSetting, gear: createGear, setMood: setWeatherMood, subscribe: subscribeSettings }) {
  const { h } = toolkit;
  const tr = I.t, msg = I.message;
  const set = settingsState;
  const MIN = 60000, HOUR = 60 * MIN;

  // Значки погоды в координатах 24×24.

  const CLOUD = 'M17.3 18.5H8.8a5.5 5.5 0 1 1 5.06-7.65 4.3 4.3 0 1 1 3.44 7.65z';
  const RAIN_CLOUD = [1.6, -3.2, 0.88];  // Смещение и масштаб облака оставляют место для осадков.
  const f1 = (v) => +v.toFixed(2);
  let uid = 0;

  // Размещает облако, компенсируя масштаб толщиной линии. Анимация вложенной группы не заменяет основное преобразование.
  const put = ([x, y, s]) => `transform="translate(${x} ${y}) scale(${s})"`;
  const cloud = (c, cls) => `<g class="${cls}"><path d="${CLOUD}" ${put(c)} stroke-width="${f1(1.6 / c[2])}"/></g>`;

  function sun(cx, cy, r, r0, r1) {
    let rays = '';
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4, c = Math.cos(a), s = Math.sin(a);
      rays += `M${f1(cx + c * r0)} ${f1(cy + s * r0)}L${f1(cx + c * r1)} ${f1(cy + s * r1)}`;
    }
    return `<circle cx="${cx}" cy="${cy}" r="${r}"/><path class="wx-rays" style="transform-origin:${cx}px ${cy}px" d="${rays}"/>`;
  }

  // Серп получается вычитанием смещённого круга из лунного диска.
  function moon(cx, cy, r) {
    const ox = cx + r * 0.55, oy = cy - r * 0.45, R = r * 0.9;
    const dx = ox - cx, dy = oy - cy, d = Math.hypot(dx, dy);
    const a = (r * r - R * R + d * d) / (2 * d), k = Math.sqrt(r * r - a * a);
    const mx = cx + (a * dx) / d, my = cy + (a * dy) / d;
    const p = [f1(mx + (k * dy) / d), f1(my - (k * dx) / d)], q = [f1(mx - (k * dy) / d), f1(my + (k * dx) / d)];
    return `<path d="M${p[0]} ${p[1]}A${r} ${r} 0 1 0 ${q[0]} ${q[1]}A${f1(R)} ${f1(R)} 0 0 1 ${p[0]} ${p[1]}z"/>`;
  }

  // Маска скрывает части задней фигуры под облаком, чтобы контуры не пересекались.
  function behind(c, body) {
    const id = `wxm${++uid}`;
    return `<mask id="${id}"><rect x="-4" y="-4" width="32" height="32" fill="#fff"/>`
      + `<path d="${CLOUD}" ${put(c)} fill="#000" stroke="#000" stroke-width="${f1(3.4 / c[2])}"/></mask><g mask="url(#${id})">${body}</g>`;
  }

  const fall = (cls, shapes, period) => shapes.map((s, i) => `<g class="${cls}" style="animation-delay:${f1((-period * i) / shapes.length)}s">${s}</g>`).join('');

  const DRAW = {
    clear: (night) => (night
      ? `${moon(11.5, 12.5, 7)}<path class="wx-star" d="M18.6 3.6v2.6M17.3 4.9h2.6"/>`
      : sun(12, 12, 4.2, 6.7, 8.7)),
    partly: (night) => {
      const tf = night ? [4.6, 3.6, 0.76] : [3.6, 2.4, 0.8];
      return behind(tf, night ? moon(8.4, 8.6, 5.6) : sun(8.6, 8.6, 3, 5, 6.4)) + cloud(tf, 'wx-drift');
    },
    cloudy: () => {
      const back = [8.4, -2.2, 0.62], front = [-0.8, 1.6, 0.9];
      return behind(front, cloud(back, 'wx-back')) + cloud(front, 'wx-drift');
    },
    fog: () => '<g class="wx-mist"><path d="M4 8.5h10.5M17.5 8.5h2.5"/></g>'
      + '<g class="wx-mist wx-mist-b"><path d="M6 12.5h13.5"/></g>'
      + '<g class="wx-mist"><path d="M4.5 16.5h4M11.5 16.5h8"/></g>',
    drizzle: () => cloud(RAIN_CLOUD, 'wx-drift')
      + fall('wx-drop', ['<path d="M8.6 16.4v.6"/>', '<path d="M12.6 17.4v.6"/>', '<path d="M16.6 16.4v.6"/>'], 1.8),
    rain: () => cloud(RAIN_CLOUD, 'wx-drift')
      + fall('wx-rain', ['<path d="M9.2 15.6l-1 2.6"/>', '<path d="M13.2 15.6l-1 2.6"/>', '<path d="M17.2 15.6l-1 2.6"/>'], 1.1),
    storm: () => cloud(RAIN_CLOUD, 'wx-drift')
      + '<path class="wx-bolt" d="M13.2 14l-2.4 3.7h3.1l-2.3 3.8"/>'
      + fall('wx-rain', ['<path d="M8.2 15.6l-.9 2.3"/>', '<path d="M17.6 15.6l-.9 2.3"/>'], 1.1),
    snow: () => cloud(RAIN_CLOUD, 'wx-drift')
      + fall('wx-flake', ['<circle cx="8.6" cy="16.6" r=".95"/>', '<circle cx="12.6" cy="18" r=".95"/>', '<circle cx="16.6" cy="16.6" r=".95"/>'], 2.8),
  };

  const iconSVG = (kind, night) => `<svg class="wx-svg" viewBox="0 0 24 24" aria-hidden="true">${DRAW[kind](night)}</svg>`;

  // Коды состояний WMO

  const CODES = {
    0: ['clear', msg('weather.clear')], 1: ['partly', msg('weather.mostlyClear')], 2: ['partly', msg('weather.partly')], 3: ['cloudy', msg('weather.cloudy')],
    45: ['fog', msg('weather.fog')], 48: ['fog', msg('weather.freezingFog')],
    51: ['drizzle', msg('weather.lightDrizzle')], 53: ['drizzle', msg('weather.drizzle')], 55: ['drizzle', msg('weather.heavyDrizzle')],
    56: ['drizzle', msg('weather.freezingDrizzle')], 57: ['drizzle', msg('weather.freezingDrizzle')],
    61: ['rain', msg('weather.lightRain')], 63: ['rain', msg('weather.rain')], 65: ['rain', msg('weather.heavyRain')], 66: ['rain', msg('weather.freezingRain')], 67: ['rain', msg('weather.freezingRain')],
    71: ['snow', msg('weather.lightSnow')], 73: ['snow', msg('weather.snow')], 75: ['snow', msg('weather.heavySnow')], 77: ['snow', msg('weather.snowGrains')],
    80: ['rain', msg('weather.lightShowers')], 81: ['rain', msg('weather.showers')], 82: ['rain', msg('weather.heavyShowers')], 85: ['snow', msg('weather.snowShowers')], 86: ['snow', msg('weather.heavySnowShowers')],
    95: ['storm', msg('weather.storm')], 96: ['storm', msg('weather.hail')], 99: ['storm', msg('weather.hail')],
  };
  // Выбирает описание неба по доле облачного покрова.
  function sky(cloud) {
    if (cloud < 20) return ['clear', msg('weather.clear')];
    if (cloud < 40) return ['partly', msg('weather.mostlyClear')];
    if (cloud < 70) return ['partly', msg('weather.partly')];
    if (cloud < 90) return ['cloudy', msg('weather.mostlyCloudy')];
    return ['cloudy', msg('weather.cloudy')];
  }

  // Уточняет код прогноза по фактическим осадкам и видимости: туман требует низкой видимости, дождь и снег — осадков. Иначе состояние определяется облачностью.
  function condition(x) {
    const c = CODES[x.code] || CODES[3];
    if (x.cloud == null || c[0] === 'storm') return c;
    if (c[0] === 'fog' && x.vis != null && x.vis < 200) return c;
    if ((c[0] === 'drizzle' || c[0] === 'rain' || c[0] === 'snow') && x.wet) return c;
    return sky(x.cloud);
  }

  // Коэффициенты влияния состояния погоды на тепло, насыщенность, яркость и скорость света.
  const MOODS = {
    clear: { warm: 0.8, sat: 1.05, light: 1, speed: 1 },
    partly: { warm: 0.4, sat: 1, light: 1, speed: 1 },
    cloudy: { warm: -0.1, sat: 0.85, light: 0.95, speed: 0.92 },
    fog: { warm: 0, sat: 0.75, light: 0.97, speed: 0.85 },
    drizzle: { warm: -0.6, sat: 0.88, light: 0.93, speed: 0.85 },
    rain: { warm: -0.8, sat: 0.85, light: 0.9, speed: 0.8 },
    storm: { warm: -0.6, sat: 0.8, light: 0.82, speed: 0.9 },
    snow: { warm: -0.5, sat: 0.7, light: 1.03, speed: 0.75 },
  };

  // Получение и кэширование прогноза

  const KEY = 'dod.weather.v2';  // Стабильная версия кэша с облачностью, видимостью и осадками.
  let wx = load(KEY, { lat: null, lng: null, at: 0, d: null });
  let fetching = false, retryAt = 0, failed = false, retryKey = '';
  const placeKey = () => placeService.ready() ? `${round(placeService.get().lat)}|${round(placeService.get().lng)}` : '';
  const matches = () => !!wx.d && (!!fake || placeKey() === `${wx.lat}|${wx.lng}`);
  // Проверяет форму собственного кэша/нормализованного ответа до использования массивов и числовых полей в рендере.
  function valid(d) {
    const finite = (x, keys) => x && keys.every((k) => Number.isFinite(x[k]));
    return d && finite(d.now, ['t', 'feels', 'code'])
      && Array.isArray(d.hours) && d.hours.length > 0 && d.hours.every((x) => finite(x, ['at', 't', 'code', 'rain']))
      && Array.isArray(d.days) && d.days.length > 0 && d.days.every((x) => finite(x, ['day', 'hi', 'lo', 'rain', 'rise', 'set']));
  }
  if (!wx || !Number.isFinite(wx.at) || !Number.isFinite(wx.lat) || !Number.isFinite(wx.lng) || !valid(wx.d)) wx = {lat: null, lng: null, at: 0, d: null};
  // Округление до сотых градуса уменьшает точность отправляемых координат; физический размер шага зависит от широты.
  const round = (v) => Math.round(v * 100) / 100;

  // Искусственная погода для превью задаётся через ?weather=rain, clear-night и другие поддерживаемые состояния.
  const fake = /^(clear|partly|cloudy|fog|drizzle|rain|storm|snow)(-night)?$/.exec(new URLSearchParams(location.search).get('weather') || '');
  if (fake) {
    const code = { clear: 0, partly: 2, cloudy: 3, fog: 45, drizzle: 53, rain: 63, storm: 95, snow: 73 }[fake[1]];
    const t0 = Date.now(), base = new Date();
    base.setHours(0, 0, 0, 0);
    const night = !!fake[2];
    const rise = base.getTime() + (night ? 30 : 6) * HOUR, setAt = base.getTime() + (night ? 31 : 18) * HOUR;
    const seq = [code, code, 2, 3, 61, 0, 1, 0];
    wx = {
      lat: null, lng: null, at: t0,
      d: {
        now: { t: 24, feels: 27, code },
        hours: Array.from({ length: 30 }, (_, i) => ({ at: base.getTime() + i * HOUR, t: 18 + Math.round(6 * Math.sin((i - 9) / 4)), code: seq[i % seq.length], rain: (i * 13) % 60 })),
        days: [0, 1].map((n) => ({ day: base.getTime() + n * 24 * HOUR, hi: 29, lo: 21, rain: 30, rise: rise + n * 24 * HOUR, set: setAt + n * 24 * HOUR })),
      },
    };
  }

  // Преобразует параллельные массивы API в собственные записи с миллисекундами; неполный результат не кэшируется.
  function keep(j) {
    const c = j.current, H = j.hourly, D = j.daily;
    const data = {
      // wet означает наличие осадков в соответствующем интервале.
      now: { t: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code, cloud: c.cloud_cover, vis: c.visibility, wet: c.precipitation > 0 },
      hours: H.time.map((t, i) => ({
        at: t * 1000, t: H.temperature_2m[i], code: H.weather_code[i], rain: H.precipitation_probability[i],
        cloud: H.cloud_cover[i], vis: H.visibility[i], wet: H.precipitation[i] >= 0.1,
      })),
      days: D.time.map((t, i) => ({
        day: t * 1000, hi: D.temperature_2m_max[i], lo: D.temperature_2m_min[i],
        rain: D.precipitation_probability_max[i], rise: D.sunrise[i] * 1000, set: D.sunset[i] * 1000,
      })),
    };
    if (!valid(data)) throw new Error('weather response');
    return data;
  }

  // Владелец ответа — округлённые координаты в начале запроса. Таймаут покрывает и тело ответа; старое место не меняет кэш/ошибку нового, а finally запускает его отложенное обновление.
  async function refresh() {
    const p = placeService.get(), lat = round(p.lat), lng = round(p.lng);
    const key = `${lat}|${lng}`;
    fetching = true;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}`
        + '&current=temperature_2m,apparent_temperature,weather_code,cloud_cover,visibility,precipitation'
        + '&hourly=temperature_2m,weather_code,precipitation_probability,cloud_cover,visibility,precipitation'
        + '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset'
        + '&timezone=auto&forecast_days=2&timeformat=unixtime';
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error(`weather ${r.status}`);
      const d = keep(await r.json());
      if (key !== placeKey()) return;
      wx = { lat, lng, at: Date.now(), d };
      store(KEY, wx);
      failed = false;
      retryAt = 0;
    } catch (err) {
      if (key === placeKey()) {
        failed = true;
        retryKey = key;
        retryAt = Date.now() + 5 * MIN;
      }
    } finally {
      clearTimeout(timer);
      fetching = false;
      if (key !== placeKey() && due()) refresh();
      render();
      emitSetting('weatherStatus');
    }
  }

  // Обновление требуется раз в полчаса или для нового места. Пока старый запрос завершается, второй не запускается; его finally проверит актуальное место.
  function due() {
    if (fake || fetching || !set.weather || !placeService.ready()) return false;
    if (retryKey === placeKey() && retryAt && Date.now() < retryAt) return false;
    const p = placeService.get();
    return !wx.d || wx.lat !== round(p.lat) || wx.lng !== round(p.lng) || Date.now() - wx.at > 30 * MIN;
  }

  // Выбор актуальных показаний

  const F_COUNTRIES = new Set(['US', 'LR', 'MM', 'BS', 'BZ', 'KY', 'PW', 'FM', 'MH']);
  const fahrenheit = () => (set.weatherUnit === 'auto' ? F_COUNTRIES.has(placeService.get().cc) : set.weatherUnit === 'f');
  const deg = (c) => `${I.number(Math.round(fahrenheit() ? (c * 9) / 5 + 32 : c))}°`;

  const dayOf = (t) => (wx.d.days.find((d) => t >= d.day && t < d.day + 24 * HOUR) || wx.d.days[0]);
  const isNight = (t) => {
    const d = dayOf(t);
    return t < d.rise || t >= d.set;
  };
  const hourAt = (t) => wx.d.hours.find((x) => t >= x.at && t < x.at + HOUR);

  // Свежий ответ использует текущее наблюдение, более старый — прогноз подходящего часа. При исчерпании почасового прогноза показаний нет.
  function current(t = Date.now()) {
    if (!matches()) return null;
    if (t - wx.at < 45 * MIN) return wx.d.now;
    const x = hourAt(t);
    return x ? { ...x, feels: x.t } : null;
  }

  function fmtHour(t) {
    return I.time(new Date(t), set.clock24, { minute: undefined });
  }
  function fmtTime(t) {
    return I.time(new Date(t), set.clock24);
  }
  function updateAge(now = Date.now()) {
    const m = Math.round((now - wx.at) / MIN);
    return m < 1 ? tr('place.justNow') : tr(m < 60 ? 'place.minutesAgo' : 'place.hoursAgo', { count: I.number(m < 60 ? m : Math.round(m / 60)) });
  }

  // Карточка прогноза

  const root = document.getElementById('wx');
  if (!root) return;
  // Положение рядом с датой либо отдельной строкой над ней.
  const homes = { beside: root.parentElement, above: document.getElementById('wxRow') };
  const el = {
    icon: h('span', 'wx-icon'),
    temp: h('span', 'wx-temp'),
    place: h('span', 'wx-place'),
    card: h('div', 'wx-card glass'),
    bigIcon: h('span', 'wx-big'),
    bigTemp: h('span', 'wx-big-temp'),
    label: h('span', 'wx-label'),
    feels: h('span', 'wx-side'),
    hilo: h('span', 'wx-side'),
    line: h('div', 'wx-line'),
    hours: h('div', 'wx-hours'),
    foot: h('div', 'wx-foot'),
    footText: h('span'),
  };
  el.foot.append(el.footText, createGear('weather', 'wx-gear'));
  el.card.append(
    h('div', 'wx-head', null, [
      el.bigIcon,
      h('div', 'wx-head-main', null, [el.bigTemp, el.label]),
      h('div', 'wx-head-side', null, [el.feels, el.hilo]),
    ]),
    el.line,
    el.hours,
    el.foot,
  );
  root.append(h('span', 'wx-now', null, [el.icon, el.temp, el.place]), el.card);

  let sig = '';
  // Показывает только подходящий текущему месту и часу прогноз. Пригодный устаревший кэш остаётся читаемым, а после трёх часов не управляет настроением сцены; исчерпанный прогноз скрывается.
  function render() {
    const t = Date.now();
    const c = set.weather && current(t);
    const show = !!c;
    root.classList.toggle('is-off', !show);
    const home = homes[set.weatherPos] || homes.beside;
    if (root.parentElement !== home) home.append(root);
    if (homes.above) homes.above.classList.toggle('is-off', !show || home !== homes.above);
    const motionDisabled = set.motion === 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.classList.toggle('is-static', motionDisabled);
    if (!show) {
      setWeatherMood(null);
      sig = '';
      return;
    }
    const night = isNight(t), [kind, label] = condition(c);
    const age = t - wx.at;
    const stale = !fake && age > 3 * HOUR;
    root.classList.toggle('is-stale', stale);

    // Настроение сцены обновляется только по достаточно свежему прогнозу.
    if (set.weatherMood && !stale) {
      const m = { ...MOODS[kind] };
      if (night) {
        m.light *= 0.92;
        m.warm = Math.min(m.warm, 0) - 0.2;
      }
      setWeatherMood(m);
    } else setWeatherMood(null);

    const today = dayOf(t);
    const next = wx.d.hours.filter((x) => x.at > t - HOUR).slice(0, 6);
    const p = placeService.get();
    const s = [kind, night, deg(c.t), label, c.vis, deg(c.feels), deg(today.hi), deg(today.lo), today.rain, today.set,
      next.map((x) => `${x.at}${condition(x)[0]}${deg(x.t)}`).join(), Math.round(age / MIN), set.clock24, motionDisabled, p.name, failed, I.language].join('|');
    if (s === sig) return;
    sig = s;

    el.icon.innerHTML = iconSVG(kind, night);
    el.temp.textContent = deg(c.t);
    el.place.textContent = fake ? msg('weather.preview') : p.name || '';
    el.bigIcon.innerHTML = iconSVG(kind, night);
    el.bigTemp.textContent = deg(c.t);
    el.label.textContent = label;
    el.feels.textContent = tr('weather.feels', { temperature: deg(c.feels) });
    el.hilo.textContent = tr('weather.hilo', { high: deg(today.hi), low: deg(today.lo) });
    const sunNext = t < today.rise ? tr('weather.sunrise', { time: fmtTime(today.rise) }) : t < today.set ? tr('weather.sunset', { time: fmtTime(today.set) }) : '';
    const haze = kind !== 'fog' && c.vis != null && c.vis < 1000 ? tr('weather.visibility', { distance: I.number(c.vis / 1000, { maximumFractionDigits: 1 }) }) : '';
    el.line.textContent = [today.rain == null ? '' : tr('weather.rainChance', { chance: I.number(today.rain) }), sunNext, haze].filter(Boolean).join(' · ');

    el.hours.textContent = '';
    next.forEach((x, i) => {
      const icon = h('span', 'wx-h-icon');
      icon.innerHTML = i === 0 ? iconSVG(kind, night) : iconSVG(condition(x)[0], isNight(x.at + HOUR / 2));
      el.hours.append(h('div', 'wx-h', null, [h('span', 'wx-h-time', null, i === 0 ? msg('weather.now') : fmtHour(x.at)), icon, h('span', 'wx-h-temp', null, deg(i === 0 ? c.t : x.t))]));
    });

    const where = fake ? msg('weather.preview') : p.name || msg('weather.location');
    const ago = updateAge(t);
    el.footText.textContent = stale || failed ? tr('weather.updated', { where, ago }) : `${where} · Open-Meteo · ${ago}`;
  }

  // Запуск и подписки

  setInterval(() => {
    if (due()) refresh();
    render();
  }, 30000);
  subscribeSettings((key) => {
    if (key === 'placeStatus' || key === 'weather' || key === null) {
      if (due()) refresh();
    }
    render();
  });

  I.subscribe(render);
  const weatherApi = {
    status() {
      if (fake) return 'preview';
      if (!placeService.ready()) return 'noplace';
      const available = !!current();
      if (fetching && !available) return 'loading';
      if (failed && retryKey === placeKey()) return 'failed';
      return available ? 'ok' : 'loading';
    },
    updated: () => wx.at,
    updateAge,
    summary: () => {
      const c = current();
      return c ? `${condition(c)[1]}, ${deg(c.t)}` : '';
    },
    icon: iconSVG,
    // Возвращает тип текущей погоды либо null, если подходящего прогноза нет.
    kind: () => {
      const c = set.weather && current();
      return c ? condition(c)[0] : null;
    },
  };

  if (due()) refresh();
  render();
  return weatherApi;
}
