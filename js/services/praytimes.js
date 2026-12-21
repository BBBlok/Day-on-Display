// Локальный расчёт времени молитв по положению Солнца. Фаджр и Иша зависят от углов выбранного метода, Аср — от длины тени. Это вычислительная модель; соответствие местному расписанию проверяется отдельно.

  const R = Math.PI / 180;
  const sin = (d) => Math.sin(d * R), cos = (d) => Math.cos(d * R), tan = (d) => Math.tan(d * R);
  const asin = (x) => Math.asin(x) / R, acos = (x) => Math.acos(x) / R;
  const atan2 = (y, x) => Math.atan2(y, x) / R, acot = (x) => Math.atan(1 / x) / R;
  const fix = (a, b) => a - b * Math.floor(a / b);

  // Углы заданы в градусах ниже горизонта; ishaMin — минуты после Магриба.
  const METHODS = {
    mwl:       { label: 'Muslim World League', fajr: 18, isha: 17 },
    karachi:   { label: 'Karachi', fajr: 18, isha: 18 },
    isna:      { label: 'ISNA, North America', fajr: 15, isha: 15 },
    egypt:     { label: 'Egyptian Authority', fajr: 19.5, isha: 17.5 },
    makkah:    { label: 'Umm al-Qura, Makkah', fajr: 18.5, ishaMin: 90, ramadanMin: 120 },
    gulf:      { label: 'Gulf region', fajr: 19.5, ishaMin: 90 },
    dubai:     { label: 'Dubai', fajr: 18.2, isha: 18.2 },
    kuwait:    { label: 'Kuwait', fajr: 18, isha: 17.5 },
    qatar:     { label: 'Qatar', fajr: 18, ishaMin: 90 },
    singapore: { label: 'Singapore, Malaysia, Indonesia', fajr: 20, isha: 18 },
    turkey:    { label: 'Diyanet, Türkiye', fajr: 18, isha: 17, tune: { sunrise: -7, dhuhr: 5, asr: 4, maghrib: 7 } },
    tehran:    { label: 'Tehran', fajr: 17.7, isha: 14, maghrib: 4.5 },
    jafari:    { label: 'Shia Ithna-Ashari', fajr: 16, isha: 14, maghrib: 4 },
    france:    { label: 'France', fajr: 12, isha: 12 },
    russia:    { label: 'Russia', fajr: 16, isha: 15 },
  };

  // Метод по умолчанию выбирается по стране; для остальных стран используется MWL.
  const BY_COUNTRY = {
    BD: 'karachi', PK: 'karachi', IN: 'karachi', AF: 'karachi',
    SA: 'makkah', YE: 'makkah', US: 'isna', CA: 'isna',
    EG: 'egypt', SD: 'egypt', LY: 'egypt', SY: 'egypt', LB: 'egypt', IQ: 'egypt', JO: 'egypt', PS: 'egypt',
    AE: 'dubai', KW: 'kuwait', QA: 'qatar', BH: 'gulf', OM: 'gulf',
    SG: 'singapore', MY: 'singapore', ID: 'singapore', BN: 'singapore',
    TR: 'turkey', IR: 'tehran', FR: 'france', RU: 'russia',
  };
  const HANAFI = new Set(['BD', 'PK', 'IN', 'AF']);

  // Для координат без названия города страна приблизительно определяется по часовому поясу компьютера.
  const BY_ZONE = {
    'Asia/Dhaka': 'BD', 'Asia/Karachi': 'PK', 'Asia/Kolkata': 'IN', 'Asia/Calcutta': 'IN', 'Asia/Kabul': 'AF',
    'Asia/Riyadh': 'SA', 'Asia/Aden': 'YE', 'Africa/Cairo': 'EG', 'Asia/Dubai': 'AE', 'Asia/Kuwait': 'KW',
    'Asia/Qatar': 'QA', 'Asia/Bahrain': 'BH', 'Asia/Muscat': 'OM', 'Asia/Singapore': 'SG',
    'Asia/Kuala_Lumpur': 'MY', 'Asia/Jakarta': 'ID', 'Asia/Brunei': 'BN', 'Europe/Istanbul': 'TR',
    'Asia/Tehran': 'IR', 'Europe/Paris': 'FR', 'Europe/Moscow': 'RU', 'Asia/Baghdad': 'IQ', 'Asia/Amman': 'JO',
  };
  function zoneCountry() {
    let z = '';
    try { z = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (err) { }
    if (BY_ZONE[z]) return BY_ZONE[z];
    if (z.startsWith('America/')) return /Toronto|Vancouver|Edmonton|Winnipeg|Halifax|Regina/.test(z) ? 'CA' : 'US';
    return '';
  }

  const defaults = (cc) => ({ method: BY_COUNTRY[cc] || 'mwl', asr: HANAFI.has(cc) ? 'hanafi' : 'standard' });

  // Переводит григорианскую дату в юлианскую с поправкой столетий; отсчёт суток начинается в полдень, отсюда дробная .5.
  function julian(y, m, d) {
    if (m <= 2) { y -= 1; m += 12; }
    const A = Math.floor(y / 100), B = 2 - A + Math.floor(A / 4);
    return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + d + B - 1524.5;
  }

  // Склонение Солнца и уравнение времени для юлианской даты; уравнение времени возвращается в часах.
  function sun(jd) {
    const D = jd - 2451545.0;
    const g = fix(357.529 + 0.98560028 * D, 360);
    const q = fix(280.459 + 0.98564736 * D, 360);
    const L = fix(q + 1.915 * sin(g) + 0.020 * sin(2 * g), 360);
    const e = 23.439 - 0.00000036 * D;
    const ra = fix(atan2(cos(e) * sin(L), cos(L)) / 15, 24);
    return { decl: asin(sin(e) * sin(L)), eqt: q / 15 - ra };
  }

  // Возвращает сроки календарных суток как Unix-время в миллисекундах. Параметры задают метод, школу Асра, Рамадан и минутные поправки. Если нужный угол недостижим, исходное значение может быть NaN.
  function times(y, m, d, lat, lng, opt) {
    const M = METHODS[opt.method] || METHODS.mwl;
    const jd = julian(y, m, d) - lng / (15 * 24);
    const noon = (t) => fix(12 - sun(jd + t / 24).eqt, 24);
    // Из формулы высоты Солнца получаем часовой угол acos(x); деление на 15 переводит градусы в часы.
    const atAngle = (angle, t, before) => {
      const s = sun(jd + t / 24);
      const x = (-sin(angle) - sin(s.decl) * sin(lat)) / (cos(s.decl) * cos(lat));
      const span = acos(x) / 15;
      return noon(t) + (before ? -span : span);
    };
    // Длина тени состоит из полуденной составляющей tan(|широта−склонение|) и коэффициента выбранной школы.
    const asrAt = (factor, t) => {
      const s = sun(jd + t / 24);
      return atAngle(-acot(factor + tan(Math.abs(lat - s.decl))), t);
    };
    const RISE = 0.833;  // Рефракция у горизонта плюс угловой радиус солнечного диска.
    const factor = opt.asr === 'hanafi' ? 2 : 1;

    // Положение Солнца вычисляется по приближённым часам каждого события; здесь используется один проход, без уточняющих итераций.
    const g = { fajr: 5, sunrise: 6, dhuhr: 12, asr: 13, sunset: 18, maghrib: 18, isha: 18 };
    const t = {
      fajr: atAngle(M.fajr, g.fajr, true),
      sunrise: atAngle(RISE, g.sunrise, true),
      dhuhr: noon(g.dhuhr),
      asr: asrAt(factor, g.asr),
      sunset: atAngle(RISE, g.sunset),
    };
    t.maghrib = M.maghrib ? atAngle(M.maghrib, g.maghrib) : t.sunset;
    t.isha = M.isha ? atAngle(M.isha, g.isha) : NaN;
    if (!M.isha) t.isha = t.maghrib + (opt.ramadan && M.ramadanMin ? M.ramadanMin : M.ishaMin) / 60;

    // На высоких широтах ограничиваем Фаджр и Иша долей ночи, зависящей от угла метода.
    const night = fix(t.sunrise - t.sunset, 24);
    const cap = (time, base, angle, before) => {
      const portion = (angle / 60) * night;
      const gap = before ? fix(base - time, 24) : fix(time - base, 24);
      return Number.isNaN(time) || gap > portion ? base + (before ? -portion : portion) : time;
    };
    t.fajr = cap(t.fajr, t.sunrise, M.fajr, true);
    if (M.isha) t.isha = cap(t.isha, t.sunset, M.isha, false);

    const tune = M.tune || {}, adj = opt.adjust || {};
    const base = Date.UTC(y, m - 1, d);
    const out = {};
    for (const k of ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha']) {
      const h = t[k] - lng / 15 + ((tune[k] || 0) + (adj[k] || 0)) / 60;
      out[k] = Math.round((base + h * 3600000) / 60000) * 60000;
    }
    out.sunset = Math.round((base + (t.sunset - lng / 15) * 3600000) / 60000) * 60000;
    return out;
  }

  export { METHODS, times, defaults, zoneCountry };
