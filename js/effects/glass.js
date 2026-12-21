// Дождь на стекле — дополнительный проход WebGL поверх поля света. Мелкая влага накапливается в текстуре, крупные капли моделируются отдельно, сливаются и оставляют следы. После остановки дождя стекло высыхает и проход освобождается.
export function initGlass({ Field, settings: settingsState, scape: soundscape, onFrame, runtime: runtimeState }) {

  const set = settingsState;
  const rnd = Math.random;
  const range = (a, b) => a + (b - a) * rnd();
  const params = new URLSearchParams(location.search);
  // ?glass=0.8 задаёт принудительную интенсивность для превью, независимо от аудио.
  let forced = params.has('glass') ? Math.max(0, Number(params.get('glass')) || 0.6) : null;

  // Размеры модели заданы в CSS-пикселях, а плотность осадков нормирована на 1920×1080. Перевод миллиметров в пиксели — условная визуальная шкала 96 dpi, не измерение физического экрана.
  const AREA = 1920 * 1080;
  const MM = 3.78;  // Условное число CSS-пикселей в миллиметре при 96 dpi.
  const SIZE = { low: 1280, balanced: 1920, high: 3840 };
  const HS = 10;           // Высота делится на HS перед записью, чтобы помещаться в 8-битную текстуру.
  const R_MAX = 4.5 * MM;

  // Параметры модели: размеры в px/mm, скорости в px/s, высоты относительно радиуса, интервалы в секундах. Управление для диагностики доступно через dod.glass.
  const DEFAULTS = Object.freeze({
    // Коэффициент связывает интенсивность звукового дождя и плотность осадков на стекле.
    rain: 1.29,
    // Плотность, масштаб и предельный размер новых осадков.
    land: 1.85, size: 1, landMax: 8,
    // Параметры удержания капель, их роста и формы; плотность ограничена на единицу площади.
    grip: 1.5, gripVary: 0.3, grow: 0.05, maxDrops: 500, height: 0.42, flat: 0.3, wobble: 3, variety: 1.25,
    // Скорость скольжения зависит от превышения порога размера; остальные параметры задают разброс, извилистость, дробление и поворот после слияния.
    speed: 5, speedVary: 1.25, vmax: 750, meander: 0.3, meanderScale: 45, pearl: 2, mergeKick: 10,
    runWobble: 1,
    // Убыль воды пропорциональна пути, а захват брызг — площади капли. После потери достаточного объёма капля останавливается.
    lose: 0.03, sweep: 0.02, slick: 0.3,
    // Параметры тонких водяных нитей задают ширину, разрывы, высоту и зависимость формы от скорости.
    threads: 1, threadWidth: 0.1, jagged: 0.45, jagScale: 6, breaks: 0.3, threadHeight: 0.3, threadSpeed: 40, kink: 0.12, kinkFade: 90,
    // Мелкая влага хранится как карта высот с испарением и очисткой следами крупных капель.
    mist: 1, mistSize: 1.4, mistHeight: 1, dryTime: 60, trailDark: 0.04,
    // Оптика задаёт преломление, тёмный край, зеркальное отражение, блики и дымку.
    reach: 0.82, rim: 0.4, mirror: 0.08, glint: 0.5, glint2: 0.43, glintSize: 1, bright: 0.4, hard: 0.8, haze: 0.045,
  });
  const T = Object.assign({}, DEFAULTS);

  // Шейдеры карты высот и преломления

  // Фрагментный шейдер строит купол капли или мягкий диск очистки мелкой влаги.
  const DROP_VS = `
attribute vec2 a_pos;
attribute vec2 a_q;
attribute vec3 a_he;
attribute vec2 a_run;
uniform vec2 u_res;
varying vec2 v_q;
varying vec3 v_he;
varying vec2 v_run;
void main() {
  v_q = a_q;
  v_he = a_he;
  v_run = a_run;
  gl_Position = vec4(a_pos.x / u_res.x * 2.0 - 1.0, 1.0 - a_pos.y / u_res.y * 2.0, 0.0, 1.0);
}`;

  const DROP_FS = `
precision highp float;
uniform float u_wipe;
uniform float u_wob;
uniform float u_k;
uniform float u_var;
varying vec2 v_q;
varying vec3 v_he;
varying vec2 v_run;
void main() {
  vec2 q = v_q;
  // v_run задаёт степень вытягивания движущейся капли; хвост изменяется по мере движения.
  float rp = v_run.x, ra = v_run.y;
  q.x *= 1.0 + ra * 0.1 * sin(rp * 2.3);
  // Скольжение вытягивает верхнюю часть в хвост.
  q.x *= 1.0 + v_he.y * 0.8 * (1.0 + ra * 0.4 * sin(rp * 1.3 + 1.7)) * max(0.0, -q.y);
  float d2 = dot(q, q);
  if (u_wipe > 0.5) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0 - smoothstep(0.45, 1.0, d2));
    return;
  }
  // Тонкий мокрый след почти не добавляет высоты, но отмечает влажную поверхность.
  if (v_he.z < 0.0) {
    gl_FragColor = vec4(0.0, v_he.x * (1.0 - smoothstep(0.35, 1.0, d2)), 0.0, 1.0);
    return;
  }
  // Начальное зерно задаёт индивидуальную вытянутость и неровности капли. При росте скорости форма приближается к вытянутой капле по направлению силы тяжести.
  if (v_he.z > 0.0) {
    float s = v_he.z, v = u_var * (1.0 - v_he.y);
    float h1 = fract(s * 43.17), h2 = fract(s * 71.31), h3 = fract(s * 97.73);
    float h4 = fract(s * 13.91), h5 = fract(s * 29.37), h6 = fract(s * 57.11);
    float th = h4 * 3.1416, c = cos(th), sn = sin(th);
    vec2 r = vec2(c * q.x + sn * q.y, c * q.y - sn * q.x);
    r.x /= 1.0 + v * 0.24 * h5;
    q = vec2(c * r.x - sn * r.y, sn * r.x + c * r.y);
    q.y *= q.y > 0.0 ? 1.0 - v * 0.1 * (0.4 + h6) : 1.0 + v * 0.04;
    // Крупные гармоники деформируют край; мелкие создали бы звездообразные острые выступы. Ограничение амплитуды сохраняет округлость, а изменение гармоник деформирует контур без вращения всей капли.
    float a = atan(q.y, q.x), p = s * 6.2832, vv = min(v, 1.0);
    float b1 = 1.0 + ra * 0.6 * sin(rp + p), b2 = 1.0 + ra * 0.6 * sin(rp * 1.37 + p * 2.0), b3 = 1.0 + ra * 0.5 * sin(rp * 0.83 + p * 3.0);
    float dev = u_wob * (0.055 * mix(1.0, 0.25 + 1.7 * h1, vv) * b1 * sin(2.0 * a + p)
                       + 0.035 * mix(1.0, 0.15 + 1.9 * h2, vv) * b2 * sin(3.0 * a + p * 2.7))
              + min(u_wob, 1.0) * 0.02 * mix(1.0, 0.1 + 2.3 * h3, vv) * b3 * sin(5.0 * a + p * 4.1);
    dev *= 1.0 - 0.5 * v_he.y;
    dev /= sqrt(1.0 + dev * dev / 0.1024);
    d2 = dot(q, q) / ((1.0 + dev) * (1.0 + dev));
  }
  // Сферический сегмент делает каплю более плоской, чем полусфера.
  float h = (sqrt(max(0.0, 1.0 - d2 * u_k)) - sqrt(1.0 - u_k)) / (1.0 - sqrt(1.0 - u_k));
  gl_FragColor = vec4(v_he.x * max(0.0, h), 0.0, 0.0, 1.0);
}`;

  const FULL_VS = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

  const FADE_FS = `
precision mediump float;
uniform vec4 u_c;
void main() { gl_FragColor = u_c; }`;

  // Итоговый шейдер преломляет текстуру света по карте высот воды.
  const COMP_FS = `
precision highp float;
uniform sampler2D u_scene;
uniform sampler2D u_beads;
uniform sampler2D u_drops;
uniform vec2 u_px;
uniform float u_unit;
uniform float u_hs;
uniform float u_reach;
uniform float u_asp;
uniform float u_light;
uniform float u_haze;
uniform float u_trail;
uniform float u_fx;
uniform float u_rim;
uniform float u_mirror;
uniform float u_glint;
uniform float u_glint2;
uniform float u_bright;
uniform float u_hard;
uniform float u_gexp;
varying vec2 v_uv;

float hgt(vec2 uv) { return max(texture2D(u_beads, uv).r, texture2D(u_drops, uv).r) * u_hs; }

float hash(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

void main() {
  vec3 scene = texture2D(u_scene, v_uv).rgb;
  // Дымка зависит от дождя и мелкой влаги; очищенный след получается прозрачнее и немного темнее.
  float wet = texture2D(u_beads, v_uv).g;
  float lum = dot(scene, vec3(0.299, 0.587, 0.114));
  vec3 col = mix(scene, vec3(lum) * 0.92 + 0.03, u_haze * (1.0 - wet)) * (1.0 - u_trail * wet);
  float h = hgt(v_uv);
  if (h > 0.04) {
    float hl = hgt(v_uv - vec2(u_px.x, 0.0)), hr = hgt(v_uv + vec2(u_px.x, 0.0));
    float hd = hgt(v_uv - vec2(0.0, u_px.y)), hu = hgt(v_uv + vec2(0.0, u_px.y));
    // Градиент высоты направлен к центру купола и приближает наклон поверхности.
    vec2 g = vec2(hr - hl, hu - hd) * 0.5 * u_unit;
    float sl = length(g);
    // Преломление моделирует линзу: центр смотрит прямо, края смещают и переворачивают окружающий фон.
    vec2 off = g / (1.0 + sl) * u_reach * vec2(1.0 / u_asp, 1.0);
    vec3 thru = texture2D(u_scene, v_uv + off).rgb;
    // Оптическое усиление немного повышает яркость и насыщенность внутри капли.
    float body = smoothstep(0.4, 2.5, h);
    thru = thru * (1.0 + 0.12 * body * u_bright) + thru * thru * 0.25 * body * u_bright;
    // Крутой склон формирует тёмный край; у тонких нитей преобладают блики по краям. Параметр резкости сужает переход между светлыми и тёмными полосами.
    float soft = 1.0 - 0.95 * u_hard;
    float ring = smoothstep(1.6 - 0.9 * soft, 1.6 + 1.0 * soft, sl);
    vec3 d = thru * (1.0 - ring * mix(0.48 * u_rim, u_rim, body) * mix(1.0, 0.75, u_light));
    // Нижняя часть собирает дополнительное свечение.
    float low = smoothstep(0.5 - 0.5 * soft, 0.5 + 0.5 * soft, max(0.0, g.y / (sl + 1e-4)));
    float band = smoothstep(0.575 - 0.325 * soft, 0.575 + 0.325 * soft, sl) * (1.0 - smoothstep(2.1 - 0.7 * soft, 2.1 + 0.7 * soft, sl));
    d += thru * low * band * 0.45 * u_fx;
    vec3 n = normalize(vec3(-g, 1.0));
    // Френелевский множитель усиливает отражение при взгляде вдоль поверхности.
    vec3 env = texture2D(u_scene, v_uv - n.xy * 0.25 * vec2(1.0 / u_asp, 1.0)).rgb;
    d += env * (1.0 - n.z) * (1.0 - n.z) * u_mirror;
    // Два условных источника формируют блики с противоположных сторон, окрашенные проходящим светом. Профиль блика меняет резкость без изменения его основного размера.
    float c1 = max(dot(n, normalize(vec3(-0.34, 0.12, 0.93))), 0.0), c2 = max(dot(n, normalize(vec3(0.3, -0.06, 0.95))), 0.0);
    float x1 = u_gexp, x2 = u_gexp * 0.83, w = 0.004 * soft + 0.0005;
    float k1 = mix(pow(c1, x1), smoothstep(pow(0.5, 1.0 / x1) - w, pow(0.5, 1.0 / x1) + w, c1), u_hard);
    float k2 = mix(pow(c2, x2), smoothstep(pow(0.5, 1.0 / x2) - w, pow(0.5, 1.0 / x2) + w, c2), u_hard);
    d += mix(vec3(1.0), thru * 1.6 + 0.2, 0.45) * (k1 * u_glint * mix(1.0, 0.67, u_light) + k2 * u_glint2) * mix(0.35, 1.0, body);
    col = mix(col, d, clamp((h - 0.04) / max(0.05, 1.5 * sl / u_unit), 0.0, 1.0));
  }
  col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

  // Ресурсы WebGL

  let gl = null, fmt = null, MAX = null, P = null, triBuf = null, vbuf = null;
  let beadT = null, dropT = null;
  let W = 0, H = 0, unit = 1;
  const STRIDE = 9;
  let verts = new Float32Array(6 * STRIDE * 1024), nv = 0;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  function program(vs, fs, attrs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    attrs.forEach((a, i) => gl.bindAttribLocation(p, i, a));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  // Для плавных градиентов предпочтительны half-float высоты; при отсутствии поддержки используется 8-битный вариант.
  const BYTE = () => ({ internal: gl.RGBA, format: gl.RGBA, type: gl.UNSIGNED_BYTE, float: false });
  function formats() {
    if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
      MAX = gl.MAX;
      if (gl.getExtension('EXT_color_buffer_float')) return { internal: gl.RG16F, format: gl.RG, type: gl.HALF_FLOAT, float: true };
      return BYTE();
    }
    const mm = gl.getExtension('EXT_blend_minmax');
    MAX = mm ? mm.MAX_EXT : null;
    const hf = gl.getExtension('OES_texture_half_float');
    if (hf && gl.getExtension('OES_texture_half_float_linear') && gl.getExtension('EXT_color_buffer_half_float')) {
      return { internal: gl.RGBA, format: gl.RGBA, type: hf.HALF_FLOAT_OES, float: true };
    }
    return BYTE();
  }

  function makeTarget(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, w, h, 0, fmt.format, fmt.type, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (ok) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (ok) return { tex, fb };
    gl.deleteTexture(tex);
    gl.deleteFramebuffer(fb);
    return null;
  }

  function freeTarget(t) {
    if (!t || !gl) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fb);
  }

  function makeTargets() {
    freeTarget(beadT);
    freeTarget(dropT);
    beadT = makeTarget(W, H);
    if (!beadT && fmt.float) {
      fmt = BYTE();
      beadT = makeTarget(W, H);
    }
    dropT = beadT && makeTarget(W, H);
  }

  function drawTri() {
    gl.bindBuffer(gl.ARRAY_BUFFER, triBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Записывает купол либо область очистки двумя треугольниками; h уже приведена к масштабу хранения.
  const CORNERS = [-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1];
  function quad(x, y, rx, ry, h, e, seed, pad = 1.02, ph = 0, ra = 0) {
    if ((nv + 6) * STRIDE > verts.length) {
      const v = new Float32Array(verts.length * 2);
      v.set(verts);
      verts = v;
    }
    // Минимальный размер пятна не даёт мелким каплям пропадать между пикселями.
    const ax = Math.max(1.5, rx * unit * pad), ay = Math.max(1.5, ry * unit * pad);
    const qx = ax / (rx * unit), qy = ay / (ry * unit), px = x * unit, py = y * unit;
    let o = nv * STRIDE;
    for (let i = 0; i < 12; i += 2) {
      const cx = CORNERS[i], cy = CORNERS[i + 1];
      verts[o++] = px + cx * ax;
      verts[o++] = py + cy * ay;
      verts[o++] = cx * qx;
      verts[o++] = cy * qy;
      verts[o++] = h;
      verts[o++] = e;
      verts[o++] = seed || 0;
      verts[o++] = ph;
      verts[o++] = ra;
    }
    nv += 6;
  }

  function flushQuads() {
    if (!nv) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts.subarray(0, nv * STRIDE), gl.STREAM_DRAW);
    gl.enableVertexAttribArray(0);
    gl.enableVertexAttribArray(1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE * 4, 0);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STRIDE * 4, 8);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE * 4, 16);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, STRIDE * 4, 28);
    gl.drawArrays(gl.TRIANGLES, 0, nv);
    gl.disableVertexAttribArray(1);
    gl.disableVertexAttribArray(2);
    gl.disableVertexAttribArray(3);
    nv = 0;
  }

  function blendMax() {
    gl.enable(gl.BLEND);
    if (MAX) gl.blendEquation(MAX);
    else {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE);
    }
  }

  // Физическая модель воды

  // Упрощённая модель удержания и скольжения по мотивам Furmidge (1962), Podgorski/Flesselles/Limat (2001), Le Grand/Daerr/Limat (2005), Chen и др. (2013). Вес пропорционален r³, удержание — r, поэтому крупная капля срывается. После порога скорость связана с разностью квадратов радиусов. След уменьшает удержание, а рост от брызг приблизительно постоянен по радиусу. Это визуальная модель, не точная гидродинамическая симуляция. Порог T.grip переводится из условных миллиметров; скорость T.speed масштабирует превышение r² над порогом и ограничивается T.vmax.
  const V_CORNER = 15, V_PEARL = 80;  // Пороговые скорости появления вытянутого хвоста и отделения брызг, px/s.

  let drops = [];
  const stamps = [];
  const threads = [];
  const films = [];
  const wipes = [];
  let A = 0;
  let dryFor = 0;
  let fade = 0;
  let clock = 0;
  let wipeAll = false;

  // Получает целевую интенсивность из уровня дождя и его порывов; выключенные эффекты всегда дают ноль.
  const wanted = () => set.soundFx && set.rainGlass;
  function goal() {
    if (!wanted()) return 0;
    if (forced !== null) return forced;
    const r = soundscape && soundscape.rain ? soundscape.rain() : null;
    if (!r || r.level < 0.02) return 0;
    return Math.min(2.5, (0.12 + 0.88 * set.rainIntensity) * T.rain * more() * Math.max(0.35, 1 + 0.6 * r.surge));
  }
  // Принудительное превью обходит множители количества и силы эффекта, но не основной выключатель.
  const more = () => (forced !== null ? 1 : set.glassAmount);
  const look = () => (forced !== null ? 1 : set.glassLook);

  // Несмотря на имя, это случайное округление mean: floor(mean) плюс единица с вероятностью дробной части. Среднее количество сохраняется, но полное распределение Пуассона здесь не моделируется.
  function poisson(mean, fn) {
    let n = Math.floor(mean);
    if (rnd() < mean - n) n++;
    for (let i = 0; i < n; i++) fn();
  }

  // Карта поверхности объединяет постоянную неоднородность удержания и затухающий след ранее прошедшей воды.
  const seed = rnd() * 1000;
  function hash(i, j) {
    const h = Math.sin(i * 127.1 + j * 311.7 + seed) * 43758.5453;
    return h - Math.floor(h);
  }
  function grain(x, y) {
    const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
    const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const a = hash(i, j), b = hash(i + 1, j), c = hash(i, j + 1), d = hash(i + 1, j + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  const grip = (x, y) => 0.65 * grain(x / 14, y / 14) + 0.35 * grain(x / 5, y / 5);

  const CELL = 8;
  let wetT = new Float32Array(0), cols = 0, rows = 0;
  // Меняет размер карты влажных следов вместе с геометрией модели; значения используются для снижения удержания капель.
  function sizeWet(Wu, Hu) {
    const c = Math.ceil(Wu / CELL) + 1, r = Math.ceil(Hu / CELL) + 1;
    if (c === cols && r === rows) return;
    cols = c;
    rows = r;
    wetT = new Float32Array(c * r).fill(-1e6);
  }
  function wetAt(x, y) {
    const i = Math.floor(x / CELL), j = Math.floor(y / CELL);
    if (i < 0 || j < 0 || i >= cols || j >= rows) return 0;
    return Math.exp(-(clock - wetT[j * cols + i]) / 40);
  }
  function wetten(x, y, r) {
    const i0 = Math.max(0, Math.floor((x - r) / CELL)), i1 = Math.min(cols - 1, Math.floor((x + r) / CELL));
    const j0 = Math.max(0, Math.floor((y - r) / CELL)), j1 = Math.min(rows - 1, Math.floor(y / CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) wetT[j * cols + i] = clock;
  }
  // Направляет движение к более скользкой и влажной области; используется плавная неоднородность, чтобы избежать высокочастотного зигзага.
  const ease = (x, y) => 1.2 * wetAt(x, y) - grain(x / T.meanderScale + 17, y / (T.meanderScale * 1.55));

  function newDrop(x, y, r) {
    return {
      x, y, r, seed: range(0.01, 1), sx: range(0.95, 1.05), sy: range(0.95, 1.05),
      hk: range(0.85, 1.15), grow: range(0.6, 1.4),
      // Логарифмический разброс создаёт индивидуальную скорость капель одного размера.
      pace: (rnd() + rnd() + rnd() - 1.5) * 2, kx: 0, mx: 0, ph: rnd() * 6.28,
      v: 0, vx: 0, slide: false, shed: 0, age: 0, dead: false, tx: null, ty: 0,
    };
  }

  // При слиянии объём складывается как r³, скорость усредняется по объёму. Боковой поворот зависит от размеров и взаимного положения и затем затухает, создавая излом следа.
  function absorb(big, small) {
    const ma = big.r * big.r * big.r, mb = small.r * small.r * small.r, m = ma + mb;
    if (big.slide || small.slide) {
      const v = Math.max(big.v, small.v, 20);
      big.mx += v * ((small.x - big.x) / (big.r + small.r)) * (mb / m) * T.mergeKick * 0.25;
    }
    big.x = (big.x * ma + small.x * mb) / m;
    big.y = (big.y * ma + small.y * mb) / m;
    big.v = (big.v * ma + small.v * mb) / m;
    big.vx = (big.vx * ma + small.vx * mb) / m;
    big.r = Math.min(R_MAX, Math.cbrt(m));
    small.dead = true;
  }

  // Сортировка по горизонтали ограничивает проверку близкими соседями. Почти упорядоченный массив выгодно поддерживать сортировкой вставками.
  function merge() {
    for (let i = 1; i < drops.length; i++) {
      const d = drops[i];
      let j = i - 1;
      while (j >= 0 && drops[j].x > d.x) {
        drops[j + 1] = drops[j];
        j--;
      }
      drops[j + 1] = d;
    }
    for (let i = 0; i < drops.length; i++) {
      const a = drops[i];
      if (a.dead) continue;
      for (let j = i + 1; j < drops.length; j++) {
        const b = drops[j];
        if (b.x - a.x > a.r + R_MAX) break;
        if (b.dead) continue;
        const dx = b.x - a.x, dy = b.y - a.y, rr = (a.r + b.r) * 0.9;
        if (dx * dx + dy * dy > rr * rr) continue;
        if (a.r >= b.r) absorb(a, b);
        else {
          absorb(b, a);
          break;
        }
      }
    }
  }

  // Один шаг модели объединяет осадки, удержание/ускорение капель, следы, слияния и испарение. dt задаётся отдельно от скорости кадров; после отключения новых осадков не создаётся, накопленная вода высыхает.
  function step(dt, g) {
    if (!wanted()) A = 0;
    A += (g - A) * (1 - Math.exp(-dt / (g > A ? 2 : g === 0 ? 2.5 : 5)));
    if (g === 0 && A < 0.02) A = 0;
    clock += dt;
    const Wu = W / unit, Hu = H / unit, area = (Wu * Hu) / AREA;
    sizeWet(Wu, Hu);
    const quick = wanted() ? 1 : 6;
    dryFor = A > 0 ? 0 : dryFor + dt * quick;

    if (A > 0) {
      // Экспоненциальное распределение создаёт много мелких осадков: малые штампуются в карту влаги, крупные становятся самостоятельными каплями.
      const m = (0.45 + 0.5 * A) * T.size;
      poisson(dt * (8 + 45 * A) * area * T.land * more(), () => {
        const x = Wu * rnd(), y = Hu * rnd(), r = Math.min(T.landMax, 0.8 - m * Math.log(1 - rnd()));
        if (r < 2.5) {
          if (T.mist) stamps.push(x, y, r * T.mistSize);
        } else if (drops.length < T.maxDrops * area) {
          drops.push(newDrop(x, y, r));
          wipes.push(x, y, r * 0.8);
        }
      });
    }

    const kUp = 1 - Math.exp(-dt * 8), kDown = 1 - Math.exp(-dt * 14), kLean = 1 - Math.exp(-dt * 2), kKink = 1 - Math.exp(-dt * 14), kMerge = 1 - Math.exp(-dt * 4);
    for (const d of drops) {
      d.age += dt;
      // Локальная влажность уменьшает порог удержания по сравнению с сухой поверхностью.
      let want = 0;
      const base = T.grip * MM * d.hk;
      if (d.slide || d.r > base * (1 - T.gripVary / 2) * 0.7) {
        const hold = base * (1 - T.gripVary / 2 + T.gripVary * grip(d.x, d.y)) * (1 - T.slick * wetAt(d.x, d.y));
        if (d.r > hold) want = Math.min(T.vmax, T.speed * Math.exp(d.pace * T.speedVary) * (d.r * d.r - hold * hold));
      }
      if (want || d.v) {
        d.v += (want - d.v) * (want > d.v ? kUp : kDown);
        if (d.v < 0.5 && !want) d.v = 0;
      }
      d.slide = d.v > 2;
      if (A === 0) d.r -= dt * (0.08 + 0.02 * d.r) * quick;
      if (!d.slide) {
        if (A > 0) d.r += dt * T.grow * A * d.grow;
        d.vx = d.kx = d.mx = 0;
        d.tx = null;
      } else {
        const ahead = d.y + d.r * 1.2, side = d.r * 0.9 + 2;
        const lean = d.v * T.meander * Math.tanh(1.5 * (ease(d.x + side, ahead) - ease(d.x - side, ahead)));
        d.vx += (lean - d.vx) * kLean;
        // Мелкая неоднородность отклоняет траекторию; инерция быстро движущейся капли уменьшает изломы.
        const calm = 1 / (1 + (d.v / T.kinkFade) * (d.v / T.kinkFade));
        const kink = d.v * T.kink * calm * Math.tanh(4 * (grain((d.x + side) / 9 + 31, ahead / 12) - grain((d.x - side) / 9 + 31, ahead / 12)));
        d.kx += (kink - d.kx) * kKink;
        d.mx -= d.mx * kMerge;
        const dx = (d.vx + d.kx + d.mx) * dt, dy = d.v * dt;
        d.x += dx;
        d.y += dy;
        const dist = Math.hypot(dx, dy);
        d.ph += dt * (2 + 4 * Math.min(1, d.v / 200));
        // При движении капля очищает мелкую влагу, теряет воду в след и собирает новые брызги.
        wipes.push(d.x, d.y, d.r * 0.7);
        films.push(d.x, d.y - d.r * 0.15, d.r * 0.75);
        wetten(d.x, d.y, d.r * 0.75);
        // Нить позади капли составлена из перекрывающихся пятен высоты; по мере испарения она утончается и разрывается.
        const tail = d.y - d.r * 0.8;
        if (d.tx === null) {
          d.tx = d.x;
          d.ty = tail;
        }
        const seg = Math.hypot(d.x - d.tx, tail - d.ty), k = Math.min(32, Math.ceil(seg / 1.2));
        if (T.threads && d.v > T.threadSpeed) {
          for (let i = 1; i <= k; i++) {
            const t = i / k, x = d.tx + (d.x - d.tx) * t, y = d.ty + (tail - d.ty) * t;
            if (grain(x / 20 + 50, y / 26) < T.breaks) continue;
            const w = d.r * T.threadWidth * (1 + T.jagged * (2 * grain(x / T.jagScale + 9, y / (T.jagScale * 1.17)) - 1));
            if (w > 0.6) threads.push(x, y, w);
          }
        }
        d.tx = d.x;
        d.ty = tail;
        d.r = Math.min(R_MAX, Math.cbrt(Math.max(1, d.r * d.r * d.r + (T.sweep * A - T.lose) * d.r * d.r * dist)));
        // Дробление быстрых капель порождает небольшие самостоятельные брызги позади.
        if (d.v > V_PEARL) {
          d.shed += dt;
          const p = Math.min(1, ((3 * dt) / 0.8) * Math.min(1, d.shed / 0.8) * Math.sqrt(d.v / V_PEARL) * T.pearl);
          if (rnd() < p) {
            const f = range(0.04, 0.15), rr = d.r * Math.cbrt(f);
            d.r *= Math.cbrt(1 - f);
            const e = Math.min(1, (d.v - V_CORNER) / 135);
            const tx = d.x + range(-0.3, 0.3) * rr, ty = d.y - d.r * (1.15 + 0.35 * e) - rr;
            if (rr < 2) stamps.push(tx, ty, rr);
            else {
              const t = newDrop(tx, ty, rr);
              t.hk = Math.max(t.hk, (rr * 1.3) / (T.grip * MM));
              drops.push(t);
            }
            d.shed = 0;
          }
        }
        if (d.y - d.r * 2 > Hu) d.dead = true;
      }
      if (d.r < 0.6) d.dead = true;
    }
    merge();
    let n = 0;
    for (const d of drops) if (!d.dead) drops[n++] = d;
    drops.length = n;

    // Испарение карты влаги ускоряется после отключения дождя.
    fade += dt / (A > 0 ? T.dryTime : 6 / quick);
  }

  // Отрисовка

  const cost = { step: 0, compose: 0 };
  // Обновляет карту мелкой влаги: испарение, новые пятна и очищенные дорожки.
  function beads() {
    gl.viewport(0, 0, W, H);
    gl.bindFramebuffer(gl.FRAMEBUFFER, beadT.fb);
    if (wipeAll) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      wipeAll = false;
    }
    if (fade > (fmt.float ? 0.004 : 0.02)) {
      gl.useProgram(P.fade.p);
      gl.enable(gl.BLEND);
      if (fmt.float) {
        const keep = Math.exp(-fade);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR);
        gl.blendColor(keep, keep, keep, keep);
      } else {
        // Для 8-битного формата накапливаем изменение до целого уровня яркости.
        gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.uniform4f(P.fade.u.u_c, 1 / 255, 1 / 255, 0, 0);
      }
      drawTri();
      fade = 0;
    }
    gl.useProgram(P.drop.p);
    gl.uniform2f(P.drop.u.u_res, W, H);
    gl.uniform1f(P.drop.u.u_wob, T.wobble);
    gl.uniform1f(P.drop.u.u_k, Math.min(0.999, Math.max(0.3, T.flat)));
    gl.uniform1f(P.drop.u.u_var, T.variety);
    if (wipes.length) {
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1f(P.drop.u.u_wipe, 1);
      for (let i = 0; i < wipes.length; i += 3) quad(wipes[i], wipes[i + 1], wipes[i + 2], wipes[i + 2], 0, 0);
      flushQuads();
      wipes.length = 0;
    }
    if (stamps.length || threads.length || films.length) {
      blendMax();
      gl.uniform1f(P.drop.u.u_wipe, 0);
      for (let i = 0; i < stamps.length; i += 3) {
        const r = stamps[i + 2];
        quad(stamps[i], stamps[i + 1], r, r, (r * T.mistHeight) / HS, 0);
      }
      for (let i = 0; i < threads.length; i += 3) {
        const r = threads[i + 2];
        quad(threads[i], threads[i + 1], r, r, (r * T.threadHeight) / HS, 0);
      }
      for (let i = 0; i < films.length; i += 3) {
        const r = films[i + 2];
        quad(films[i], films[i + 1], r, r, 1, 0, -1);
      }
      flushQuads();
      stamps.length = threads.length = films.length = 0;
    }
  }

  function compose(sceneTex) {
    if (!beadT || !dropT) return;
    const t0 = performance.now();
    beads();

    // Карта крупных капель перерисовывается заново, поскольку их форма и положение меняются.
    gl.bindFramebuffer(gl.FRAMEBUFFER, dropT.fb);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (drops.length) {
      blendMax();
      gl.uniform1f(P.drop.u.u_wipe, 0);
      const pad = 1.15 + 0.3 * T.variety;
      for (const d of drops) {
        const r = d.r * (0.55 + 0.45 * Math.min(1, d.age / 0.07));
        let rx = r * d.sx, ry = r * d.sy, y = d.y, e = 0;
        if (d.slide) {
          // При росте скорости верх капли вытягивается сильнее.
          const c = Math.max(0, Math.min(1, (d.v - V_CORNER) / 135));
          e = c * c * (3 - 2 * c);
          rx = r * (1 - 0.12 * e);
          ry = r * (1 + 0.35 * e);
          y -= ry - r;
        }
        quad(d.x, y, rx, ry, (r * T.height) / HS, e, d.seed, pad, d.ph, T.runWobble * Math.min(1, d.v / 60));
      }
      flushQuads();
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    gl.useProgram(P.comp.p);
    const u = P.comp.u;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sceneTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, beadT.tex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, dropT.tex);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.u_scene, 0);
    gl.uniform1i(u.u_beads, 1);
    gl.uniform1i(u.u_drops, 2);
    gl.uniform2f(u.u_px, 1 / W, 1 / H);
    gl.uniform1f(u.u_unit, unit);
    gl.uniform1f(u.u_hs, HS);
    // Нулевая сила сохраняет модель, но убирает видимое преломление и блики.
    const k = look();
    gl.uniform1f(u.u_fx, k);
    gl.uniform1f(u.u_reach, T.reach * k);
    gl.uniform1f(u.u_rim, Math.min(1, T.rim * k));
    gl.uniform1f(u.u_mirror, T.mirror * k);
    gl.uniform1f(u.u_glint, T.glint * k);
    gl.uniform1f(u.u_glint2, T.glint2 * k);
    gl.uniform1f(u.u_bright, T.bright * k);
    gl.uniform1f(u.u_hard, Math.max(0, Math.min(1, T.hard)));
    // Размер блика и ширина его затухания связаны со степенью профиля.
    gl.uniform1f(u.u_gexp, 60 / Math.max(0.1, T.glintSize * T.glintSize));
    gl.uniform1f(u.u_asp, W / H);
    gl.uniform1f(u.u_light, document.body.classList.contains('light') ? 1 : 0);
    gl.uniform1f(u.u_haze, Math.min(T.haze * 1.33, T.haze * A) * k);
    gl.uniform1f(u.u_trail, Math.max(0, Math.min(1, T.trailDark * k)));
    drawTri();
    cost.compose += (performance.now() - t0 - cost.compose) * 0.05;
  }

  const pass = {
    setup(g) {
      gl = g;
      beadT = dropT = null;
      try {
        fmt = formats();
        P = {
          drop: program(DROP_VS, DROP_FS, ['a_pos', 'a_q', 'a_he', 'a_run']),
          fade: program(FULL_VS, FADE_FS, ['a_pos']),
          comp: program(FULL_VS, COMP_FS, ['a_pos']),
        };
        triBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, triBuf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        vbuf = gl.createBuffer();
        return true;
      } catch (err) {
        console.warn('[dod] No rain on the glass here:', err);
        gl = null;
        return false;
      }
    },
    resize(w, h) {
      if (w === W && h === H && beadT && dropT) return;
      W = w;
      H = h;
      unit = w / window.innerWidth;
      makeTargets();
    },
    maxWidth: () => SIZE[set.quality] || SIZE.balanced,
    busy: () => true,
    compose,
    release() {
      if (!gl) return;
      freeTarget(beadT);
      freeTarget(dropT);
      beadT = dropT = null;
      if (P) Object.values(P).forEach((x) => gl.deleteProgram(x.p));
      gl.deleteBuffer(triBuf);
      gl.deleteBuffer(vbuf);
      P = null;
      gl = null;
      W = H = 0;
    },
  };

  // Размер холста резервируется заранее, чтобы включение стекла не очищало кадр изменением геометрии.
  if (Field.reserveFor) Field.reserveFor(pass.maxWidth);

  // Подключение и отключение прохода

  let on = false, failed = false, runAhead = null;
  const active = () => on && !!gl && Field.status() === 'webgl';
  // Подключает эффект к полю света; отказ запоминается, чтобы не повторять неудачную сборку каждый кадр.
  function attach() {
    on = Field.setPost(pass);
    if (!on) failed = true;
  }
  // Снимает проход через Field, освобождает его графические ресурсы и очищает модель после высыхания.
  function detach() {
    Field.setPost(null);
    on = false;
    drops = [];
    stamps.length = threads.length = wipes.length = films.length = 0;
    A = dryFor = fade = 0;
  }

  let pace = 1;
  onFrame((dt) => {
    const g = goal();
    if (!on && g > 0 && !failed) attach();
    if (!active()) return;
    const t0 = performance.now();
    for (let i = 0; i < pace; i++) step(dt * (runtimeState && runtimeState.editing ? 0.3 : 1), g);
    cost.step += (performance.now() - t0 - cost.step) * 0.05;
    if (A === 0 && !drops.length && dryFor > 32) detach();
  });

  // Интерфейс диагностики и превью эффекта.
  const glassApi = {
    drops: () => drops,
    // Меняет параметры модели и принудительную интенсивность; null возвращает управление уровню звука.
    defaults: DEFAULTS,
    params: () => Object.assign({}, T),
    tune(p) { for (const k in p) if (k in DEFAULTS && Number.isFinite(+p[k])) T[k] = +p[k]; },
    force(a) { forced = a === null || a === undefined ? null : Math.max(0, +a); },
    clear() {
      drops = [];
      stamps.length = threads.length = films.length = wipes.length = 0;
      wetT.fill(-1e6);
      wipeAll = true;
    },
    speed(x) { pace = Math.max(1, Math.min(20, Math.round(+x) || 1)); },
    // Ускоренно моделирует заданные секунды шагами 1/30 с. Расчёт разбивается на короткие порции, чтобы не занимать страницу надолго; false означает, что проход недоступен или отменён.
    ahead(secs) {
      if (!on && !failed && goal() > 0) attach();
      if (!active() || !beadT) return Promise.resolve(false);
      const dt = 1 / 30, n = Math.round(secs / dt), token = (runAhead = {});
      let i = 0;
      return new Promise((done) => {
        const slice = () => {
          if (runAhead !== token || !active()) return done(false);
          const t0 = performance.now();
          while (i < n && performance.now() - t0 < 24) {
            step(dt, goal());
            if (++i % 10 === 0) beads();
          }
          beads();
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          if (i < n) setTimeout(slice, 0);
          else done(true);
        };
        slice();
      });
    },
    stats: () => ({ on: active(), ms: { step: +cost.step.toFixed(3), compose: +cost.compose.toFixed(3) }, amount: +A.toFixed(3), drops: drops.length, sliding: drops.filter((d) => d.slide).length, float: !!(fmt && fmt.float), size: [W, H] }) };
  return glassApi;
}
