import { LOOK_HEAD, MESH, FLOW_MAIN, FLUTED_MAIN, MESH_PASS_MAIN, IRI_MAIN } from './background-shaders.js';

// Фоновое поле света рисуется в уменьшенном разрешении. Дополнительный проход стекла получает его текстуру и формирует итоговый кадр с собственным разрешением. Без WebGL используется упрощённый Canvas 2D.
export function createField() {

  let canvas = document.getElementById('field');

  const VERT = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

  const FRAG = `
precision highp float;
uniform vec2  u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_light;
uniform vec2  u_shift;
uniform vec3  u_base;
uniform vec3  u_c0;
uniform vec3  u_c1;
uniform vec3  u_c2;
uniform vec3  u_c3;
uniform sampler2D u_flow;
uniform float u_fOn;
uniform float u_fGlow;

float hash(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
  return v;
}

float blob(vec2 p, vec2 c, float r) {
  vec2 d = p - c;
  return exp(-dot(d, d) / (r * r));
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  float asp = u_res.x / u_res.y;

  // Каналы rg хранят смещение курсора в долях экрана, ось y направлена вниз. Канал b хранит затухающее свечение следа.
  vec3 fl = vec3(0.0);
  if (u_fOn > 0.5) fl = texture2D(u_flow, vec2(uv.x, 1.0 - uv.y)).rgb;

  vec2 p = (uv - 0.5 - vec2(fl.r, -fl.g)) * vec2(asp, 1.0) + u_shift;
  float t = u_time;

  // Низкочастотный шум искривляет координаты и сглаживает границы света.
  vec2 w = vec2(fbm(p * 1.1 + vec2(t * 0.021, -t * 0.017)),
                fbm(p * 1.1 + vec2(5.2 - t * 0.015, 1.3 + t * 0.019)));
  p += (w - 0.5) * 0.6;

  // Центры четырёх источников движутся по медленным траекториям Лиссажу.
  vec2 c0 = vec2(sin(t * 0.050)       * 0.38 * asp, sin(t * 0.037 + 1.7) * 0.22);
  vec2 c1 = vec2(sin(t * 0.041 + 2.4) * 0.42 * asp, cos(t * 0.029 + 0.6) * 0.26);
  vec2 c2 = vec2(cos(t * 0.033 + 4.1) * 0.36 * asp, sin(t * 0.045 + 3.3) * 0.24);
  vec2 c3 = vec2(cos(t * 0.021 + 1.0) * 0.30 * asp, cos(t * 0.027 + 2.2) * 0.20);

  float e = u_energy;
  vec3 col = u_base;
  // Уровень баса увеличивает размер и яркость световых пятен.
  col = mix(col, u_c3, blob(p, c3, 0.72 + e * 0.12) * 0.70);
  col = mix(col, u_c2, blob(p, c2, 0.34 + e * 0.12) * 0.85);
  col = mix(col, u_c1, blob(p, c1, 0.38 + e * 0.12) * 0.88);
  col = mix(col, u_c0, blob(p, c0, 0.44 + e * 0.18) * 0.92);

  // Более яркое ядро отделяет источник света от общего градиента.
  float lift = 1.0 - u_light;
  col += u_c0 * blob(p, c0, 0.18) * (0.35 + e * 1.1) * lift;
  col += u_c1 * blob(p, c1, 0.16) * e * 0.5 * lift;
  col *= 1.0 + e * 0.09;
  col += u_c1 * blob(p, c1, 0.16) * 0.25 * lift;
  col += u_c2 * blob(p, c2, 0.14) * 0.22 * lift;

  // Виньетка слабее на светлой теме.
  float v = smoothstep(1.25, 0.15, length((uv - 0.5) * vec2(asp * 0.85, 1.0)));
  col *= mix(1.0, mix(0.45, 1.0, v), 1.0 - u_light * 0.8);

  // Цвет следа берётся из палитры, а не из чистого белого.
  if (u_fOn > 0.5) {
    float g = clamp(fl.b, 0.0, 1.2);
    vec3 tint = mix(vec3(1.0), u_c0 * 1.7 + 0.12, 0.55);
    col += tint * (g * g * 0.35 + g * 0.65) * u_fGlow * mix(0.24, 0.08, u_light);
  }

  // Пространственный шум скрывает ступени градиента; его неизменность во времени предотвращает мерцание.
  col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

  const LOOK_COMMON = ['u_res', 'u_time', 'u_energy', 'u_light', 'u_shift', 'u_tint', 'u_flow', 'u_fOn', 'u_fGlow'];
  const MESH_UNIFORMS = ['u_warp', 'u_str', 'u_sheen', 'u_seed', 'u_hard', 'u_asp', 'u_bg', 'u_cols', 'u_pts'];
  const LOOKS = {
    flow: { src: LOOK_HEAD + MESH + FLOW_MAIN, uniforms: MESH_UNIFORMS },
    fluted: { src: LOOK_HEAD + FLUTED_MAIN, uniforms: ['u_rib', 'u_bend', 'u_shine', 'u_mesh', 'u_dom'] },
    meshPass: { src: LOOK_HEAD + MESH + MESH_PASS_MAIN, uniforms: [...MESH_UNIFORMS, 'u_dom'] },
    iridescent: { src: LOOK_HEAD + IRI_MAIN, uniforms: ['u_bg', 'u_bg2', 'u_film', 'u_size', 'u_filmStr', 'u_gloss'] },
  };
  for (const L of Object.values(LOOKS)) Object.assign(L, { prog: null, pos: 0, loc: {} });

  // Преобразование sRGB (0–1) в OKLab.
  function toLab(c) {
    const lin = (u) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
    const r = lin(c[0]), g = lin(c[1]), b = lin(c[2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  }

  const QUALITY = { low: 560, balanced: 900, high: 1400 };
  const UNIFORMS = ['u_res', 'u_time', 'u_energy', 'u_light', 'u_shift', 'u_base', 'u_c0', 'u_c1', 'u_c2', 'u_c3',
    'u_flow', 'u_fOn', 'u_fGlow'];

  let gl = null;
  let ctx2d = null;
  const loc = {};
  let maxWidth = QUALITY.balanced;
  let prog = null, tri = null, aPos = 0;

  // Ширина текстуры сетки зависит от качества и запаса за краями экрана.
  const MESH_TEX = { low: 384, balanced: 512, high: 640 };
  const meshTex = { tex: null, fb: null, w: 0, h: 0 };
  const meshCols = new Float32Array(15), meshPts = new Float32Array(20), filmCols = new Float32Array(9);
  // Для тонких линий стекла нужно более высокое разрешение.
  const SHARP = { low: 1100, balanced: 1500, high: 1920 };
  let quality = 'balanced', sharp = false;

  // Дополнительный проход и промежуточная текстура фонового света.
  let post = null;
  const scene = { tex: null, fb: null, w: 0, h: 0, ready: false };

  // Резервируем размер итогового холста заранее: подключение и снятие стекла не меняют его геометрию и не очищают кадр изменением размера.
  let reserve = null, copy = false, copyProg = null, copyPos = 0;
  const COPY_VERT = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
  const COPY_FRAG = `precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
void main() { gl_FragColor = texture2D(u_tex, v_uv); }`;

  // Поле курсора хранит смещение и яркость в текстуре с плавающей точкой.
  const flow = { tex: null, fmt: null, cols: 0, rows: 0 };

  function flowFormat() {
    if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
      return { internal: gl.RGBA16F, format: gl.RGBA };
    }
    if (gl.getExtension('OES_texture_float') && gl.getExtension('OES_texture_float_linear')) {
      return { internal: gl.RGBA, format: gl.RGBA };
    }
    return null;
  }

  function setFlowSize(cols, rows) {
    flow.cols = cols;
    flow.rows = rows;
    if (!gl || !flow.fmt) return;
    const start = gpu && performance.now();
    if (!flow.tex) flow.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, flow.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, flow.fmt.internal, cols, rows, 0, flow.fmt.format, gl.FLOAT, new Float32Array(cols * rows * 4));
    if (gpu) gpu.texture += performance.now() - start;
    if (gl.getError() !== gl.NO_ERROR) {
      // Если фильтрация float-текстуры недоступна, отключаем только след курсора.
      flow.fmt = null;
      Field.flowSupported = false;
    }
  }

  function uploadFlow(data) {
    if (!gl || !flow.fmt || !flow.tex || !data || data.length !== flow.cols * flow.rows * 4) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, flow.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, flow.cols, flow.rows, flow.fmt.format, gl.FLOAT, data);
  }

  let gpu, reportContext, firstDraw;
  function compile(type, src) {
    const start = gpu && performance.now();
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    if (gpu) gpu.compile += performance.now() - start;
    return s;
  }

  function link(program) {
    const start = gpu && performance.now();
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    if (gpu) gpu.link += performance.now() - start;
  }

  function getFieldContext(kind, options, mark) {
    mark?.(`getContext(${kind}): начало`);
    let context;
    try { context = canvas.getContext(kind, options); }
    catch (error) {
      mark?.(`getContext(${kind}): исключение`);
      console.warn(`[dod] Не удалось получить контекст ${kind}`, error);
      return null;
    }
    mark?.(`getContext(${kind}): завершён`, context ? 'контекст получен' : 'контекст недоступен');
    return context;
  }

  // Создаёт контекст, программы и текстуры рендера. Повторный вызов после восстановления должен заново получить GPU-ресурсы.
  function initGL(mark) {
    const opts = {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: 'low-power', preserveDrawingBuffer: false,
    };
    gl = getFieldContext('webgl2', opts, mark) || getFieldContext('webgl', opts, mark);
    if (!gl) return false;
    if (gpu) {
      try {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const vendor = gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR);
        const renderer = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
        const backend = String(renderer).match(/Direct3D\d+|D3D\d+|Vulkan|OpenGL(?: ES)?|Metal/i)?.[0] || 'unknown';
        mark('gpu.info', JSON.stringify({ vendor, renderer, backend, unmasked: !!ext }));
      } catch (_) { mark('gpu.unavailable'); }
    }
    try {
      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
      link(prog);
      gl.useProgram(prog);

      // Один увеличенный треугольник покрывает весь экран без шва между двумя треугольниками.
      const bufferStart = gpu && performance.now();
      tri = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, tri);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      aPos = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      if (gpu) gpu.buffer = performance.now() - bufferStart;
      UNIFORMS.forEach((n) => { loc[n] = gl.getUniformLocation(prog, n); });
      gl.uniform1i(loc.u_flow, 0);
      flow.tex = null;
      flow.fmt = flowFormat();
      Field.flowSupported = !!flow.fmt;
      if (flow.cols) setFlowSize(flow.cols, flow.rows);
      copyProg = gl.createProgram();
      gl.attachShader(copyProg, compile(gl.VERTEX_SHADER, COPY_VERT));
      gl.attachShader(copyProg, compile(gl.FRAGMENT_SHADER, COPY_FRAG));
      link(copyProg);
      copyPos = gl.getAttribLocation(copyProg, 'a_pos');
      gl.useProgram(copyProg);
      gl.uniform1i(gl.getUniformLocation(copyProg, 'u_tex'), 0);
      buildLooks();
      gl.useProgram(prog);

      scene.tex = scene.fb = null;
      meshTex.tex = meshTex.fb = null;
      meshTex.w = 0;
      if (post && post.setup(gl) === false) post = null;
      return true;
    } catch (err) {
      if (gpu) mark('gpu.setup.failed');
      console.warn('[dod] Не удалось подготовить WebGL', err);
      return false;
    }
  }

  // Собираем эффекты отдельно, чтобы отказ одного не отключал свечение.
  function buildLooks() {
    for (const [name, L] of Object.entries(LOOKS)) {
      L.prog = null;
      try {
        const p = gl.createProgram();
        gl.attachShader(p, compile(gl.VERTEX_SHADER, VERT));
        gl.attachShader(p, compile(gl.FRAGMENT_SHADER, L.src));
        link(p);
        gl.useProgram(p);
        L.loc = {};
        [...LOOK_COMMON, ...L.uniforms].forEach((n) => { L.loc[n] = gl.getUniformLocation(p, n); });
        gl.uniform1i(L.loc.u_flow, 0);
        if (L.loc.u_mesh) gl.uniform1i(L.loc.u_mesh, 1);
        L.pos = gl.getAttribLocation(p, 'a_pos');
        L.prog = p;
      } catch (err) {
        console.warn(`[dod] ${name} unavailable, keeping the glow:`, err);
      }
    }
    // Для рифлёного стекла нужны оба прохода.
    if (!LOOKS.meshPass.prog) LOOKS.fluted.prog = null;
  }
  const lookReady = (name) => !!(gl && !gl.isContextLost() && LOOKS[name]?.prog);

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const fullW = window.innerWidth * dpr;
    const fullH = window.innerHeight * dpr;
    const s = Math.min(1, maxWidth / fullW);
    const w = Math.max(2, Math.round(fullW * s)), h = Math.max(2, Math.round(fullH * s));
    let cw = w, ch = h;
    const pw = gl ? (post ? post.maxWidth() : reserve ? reserve() : 0) : 0;
    if (pw) {
      // Свет рассчитывается в малой текстуре, дополнительный проход формирует итоговый размер.
      const g = Math.min(1, pw / fullW);
      cw = Math.max(w, Math.round(fullW * g));
      ch = Math.max(h, Math.round(fullH * g));
    }
    copy = !post && !!gl && (cw !== w || ch !== h);
    if (gl && (post || copy)) sizeScene(w, h);
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    if (gl) gl.viewport(0, 0, cw, ch);
    if (post && gl) post.resize(cw, ch);
  }

  function sizeScene(w, h) {
    if (scene.tex && scene.w === w && scene.h === h) return;
    const start = gpu && performance.now();
    if (!scene.tex) {
      scene.tex = gl.createTexture();
      scene.fb = gl.createFramebuffer();
    }
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scene.tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (gpu) gpu.texture += performance.now() - start;
    scene.w = w;
    scene.h = h;
    scene.ready = false;
  }

  function dropScene() {
    if (gl && scene.tex) {
      gl.deleteTexture(scene.tex);
      gl.deleteFramebuffer(scene.fb);
    }
    scene.tex = scene.fb = null;
    scene.ready = false;
  }

  // Устанавливает дополнительный проход либо снимает его. Контракт: setup, resize, maxWidth, compose, busy и release; прежние ресурсы освобождаются перед заменой.
  function setPost(p) {
    if (p && !gl) return false;
    if (p === post) return true;
    if (post && gl) post.release(gl);
    post = p;
    if (post && post.setup(gl) === false) post = null;
    if (!post && !reserve) dropScene();
    resize();
    return !!post;
  }

  // Резервирует размер холста под будущий эффект, чтобы подключение не меняло его размер.
  function reserveFor(fn) {
    reserve = fn;
    resize();
  }

  function blit() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(copyProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    drawTriangle(copyPos);
  }

  function drawTriangle(position) {
    gl.bindBuffer(gl.ARRAY_BUFFER, tri);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Перерисовывает только дополнительный проход поверх последнего фонового кадра.
  function compose() {
    if (!gl || !post || !scene.ready || !post.busy()) return;
    post.compose(scene.tex);
  }

  function setQuality(q, isSharp) {
    if (q) quality = q;
    if (isSharp !== undefined) sharp = !!isSharp;
    const w = (sharp ? SHARP : QUALITY)[quality] || QUALITY.balanced;
    if (w === maxWidth) return;
    maxWidth = w;
    resize();
  }

  // Повторяет траектории источников из шейдера для упрощённого Canvas 2D.
  function render2d(s) {
    const W = canvas.width, H = canvas.height, asp = W / H, t = s.time;
    const toRGB = (c, a) => `rgba(${c[0] * 255 | 0},${c[1] * 255 | 0},${c[2] * 255 | 0},${a})`;
    const lights = [
      [s.pal.c3, Math.cos(t * 0.021 + 1.0) * 0.30 * asp, Math.cos(t * 0.027 + 2.2) * 0.20, 0.85, 0.65],
      [s.pal.c2, Math.cos(t * 0.033 + 4.1) * 0.36 * asp, Math.sin(t * 0.045 + 3.3) * 0.24, 0.44, 0.80],
      [s.pal.c1, Math.sin(t * 0.041 + 2.4) * 0.42 * asp, Math.cos(t * 0.029 + 0.6) * 0.26, 0.50, 0.85],
      [s.pal.c0, Math.sin(t * 0.050) * 0.38 * asp, Math.sin(t * 0.037 + 1.7) * 0.22, 0.60, 0.90],
    ];
    ctx2d.fillStyle = toRGB(s.pal.base, 1);
    ctx2d.fillRect(0, 0, W, H);
    for (const [c, x, y, r, a] of lights) {
      const cx = (x / asp + 0.5) * W, cy = (0.5 - y) * H, rad = r * 1.6 * H;
      const g = ctx2d.createRadialGradient(cx, cy, 0, cx, cy, rad);
      g.addColorStop(0, toRGB(c, a));
      g.addColorStop(0.45, toRGB(c, a * 0.45));
      g.addColorStop(1, toRGB(c, 0));
      ctx2d.fillStyle = g;
      ctx2d.fillRect(0, 0, W, H);
    }
  }

  function submitted(mode) {
    firstDraw?.('draw.submitted', mode);
    firstDraw = null;
    return true;
  }

  function render(s) {
    if (!gl) {
      if (!ctx2d) return false;
      render2d(s);
      return submitted('2d');
    }
    if (gl.isContextLost()) return false;
    const fx = s.look && lookReady(s.look.kind) ? s.look : null;
    if (fx && fx.kind === 'fluted') renderMesh(s, fx);
    gl.useProgram(fx ? LOOKS[fx.kind].prog : prog);
    const U = fx ? LOOKS[fx.kind].loc : loc;
    if (post || copy) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fb);
      gl.viewport(0, 0, scene.w, scene.h);
      gl.uniform2f(U.u_res, scene.w, scene.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.u_res, canvas.width, canvas.height);
    }
    if (fx) {
      renderLook(s, fx);
      return !gl.isContextLost() && submitted('webgl');
    }
    gl.uniform1f(loc.u_time, s.time);
    gl.uniform1f(loc.u_energy, s.energy);
    gl.uniform1f(loc.u_light, s.light);
    gl.uniform2f(loc.u_shift, s.shift[0], s.shift[1]);
    gl.uniform3fv(loc.u_base, s.pal.base);
    gl.uniform3fv(loc.u_c0, s.pal.c0);
    gl.uniform3fv(loc.u_c1, s.pal.c1);
    gl.uniform3fv(loc.u_c2, s.pal.c2);
    gl.uniform3fv(loc.u_c3, s.pal.c3);
    bindFlow(loc, s);
    drawTriangle(aPos);
    finish();
    return !gl.isContextLost() && submitted('webgl');
  }

  function bindFlow(U, s) {
    const fOn = s.flow && flow.fmt && flow.tex ? 1 : 0;
    gl.uniform1f(U.u_fOn, fOn);
    gl.uniform1f(U.u_fGlow, s.flowGlow || 0);
    // Дополнительные проходы используют тот же слот текстуры.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fOn ? flow.tex : null);
  }

  function finish() {
    if (post) {
      scene.ready = true;
      post.compose(scene.tex);
    } else if (copy) {
      scene.ready = true;
      blit();
    }
  }

  // Запас сетки за краями экрана учитывает преломление, параллакс и смещение от курсора.
  const meshDom = (asp) => [-0.45, -0.08, asp + 0.9, 1.16];

  function sizeMeshTex(w, h) {
    if (meshTex.tex && meshTex.w === w && meshTex.h === h) return;
    const start = gpu && performance.now();
    if (!meshTex.tex) {
      meshTex.tex = gl.createTexture();
      meshTex.fb = gl.createFramebuffer();
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, meshTex.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, meshTex.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, meshTex.tex, 0);
    if (gpu) gpu.texture += performance.now() - start;
    meshTex.w = w;
    meshTex.h = h;
  }

  function setMesh(U, fx, asp) {
    for (let i = 0; i < 5; i++) {
      meshCols.set(toLab(fx.cols[i]), i * 3);
      meshPts.set(fx.pts[i], i * 4);
    }
    gl.uniform1f(U.u_warp, fx.warp);
    gl.uniform1f(U.u_str, fx.strength);
    gl.uniform1f(U.u_sheen, fx.sheen);
    gl.uniform1f(U.u_seed, fx.seed);
    gl.uniform1f(U.u_hard, fx.hard || 1);
    gl.uniform1f(U.u_asp, asp);
    gl.uniform3fv(U.u_bg, toLab(fx.base));
    gl.uniform3fv(U.u_cols, meshCols);
    gl.uniform4fv(U.u_pts, meshPts);
  }

  // Первый проход рифлёного стекла рисует сетку в уменьшенной текстуре.
  function renderMesh(s, fx) {
    const L = LOOKS.meshPass, U = L.loc;
    const sw = post || copy ? scene.w : canvas.width, sh = post || copy ? scene.h : canvas.height;
    const asp = sw / sh, dom = meshDom(asp);
    const w = MESH_TEX[quality] || MESH_TEX.balanced;
    sizeMeshTex(w, Math.max(2, Math.round(w * dom[3] / dom[2])));
    gl.bindFramebuffer(gl.FRAMEBUFFER, meshTex.fb);
    gl.viewport(0, 0, meshTex.w, meshTex.h);
    gl.useProgram(L.prog);
    gl.uniform2f(U.u_res, meshTex.w, meshTex.h);
    gl.uniform1f(U.u_time, fx.time);
    gl.uniform1f(U.u_energy, s.energy);
    gl.uniform4f(U.u_dom, dom[0], dom[1], dom[2], dom[3]);
    setMesh(U, fx, asp);
    drawTriangle(L.pos);
  }

  function renderLook(s, fx) {
    const L = LOOKS[fx.kind], U = L.loc;
    gl.uniform1f(U.u_time, fx.time);
    gl.uniform1f(U.u_energy, s.energy);
    gl.uniform1f(U.u_light, s.light);
    gl.uniform2f(U.u_shift, s.shift[0], s.shift[1]);
    // Цвет свечения задаёт оттенок следа.
    const c0 = s.pal.c0;
    gl.uniform3f(U.u_tint, 0.45 + 0.55 * (c0[0] * 1.7 + 0.12), 0.45 + 0.55 * (c0[1] * 1.7 + 0.12), 0.45 + 0.55 * (c0[2] * 1.7 + 0.12));
    const sw = post || copy ? scene.w : canvas.width, sh = post || copy ? scene.h : canvas.height;
    if (fx.kind === 'flow') setMesh(U, fx, sw / sh);
    if (fx.kind === 'fluted') {
      const dom = meshDom(sw / sh);
      gl.uniform4f(U.u_dom, dom[0], dom[1], dom[2], dom[3]);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, meshTex.tex);
      gl.uniform1f(U.u_rib, fx.rib);
      gl.uniform1f(U.u_bend, fx.bend);
      gl.uniform1f(U.u_shine, fx.shine);
    }
    if (fx.kind === 'iridescent') {
      for (let i = 0; i < 3; i++) filmCols.set(fx.film[i], i * 3);
      gl.uniform3fv(U.u_bg, fx.bg[0]);
      gl.uniform3fv(U.u_bg2, fx.bg[1]);
      gl.uniform3fv(U.u_film, filmCols);
      gl.uniform1f(U.u_size, fx.size);
      gl.uniform1f(U.u_filmStr, fx.filmStr);
      gl.uniform1f(U.u_gloss, fx.gloss);
    }
    bindFlow(U, s);
    drawTriangle(L.pos);
    if (fx.kind === 'fluted') {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    }
    finish();
  }

  const say = (what) => { if (Field.onEvent) Field.onEvent(what); };

  // После потери WebGL-контекста ожидаем восстановление. Если оно не пришло за пять секунд, создаём новый холст и повторяем инициализацию.
  let lostTimer = 0;
  function listen() {
    const observed = canvas;
    canvas.addEventListener('webglcontextlost', (e) => {
      if (observed !== canvas || !gl) return;
      e.preventDefault();
      reportContext?.('context.lost');
      say('context lost');
      clearTimeout(lostTimer);
      lostTimer = setTimeout(rebuild, 5000);
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (observed !== canvas || !gl) return;
      clearTimeout(lostTimer);
      if (initGL()) {
        resize();
        reportContext?.('context.restored', status());
        say('context restored');
      } else {
        rebuild(true);
      }
    });
  }
  function replaceCanvas() {
    const fresh = canvas.cloneNode(false);
    canvas.replaceWith(fresh);
    canvas = fresh;
  }

  function init2D(mark) {
    // Холст, привязанный к WebGL, не выдаст контекст Canvas 2D.
    if (gl) replaceCanvas();
    post?.release();
    gl = null;
    post = null;
    dropScene();
    Field.flowSupported = false;
    ctx2d = getFieldContext('2d', undefined, mark);
  }

  // Один новый холст на событие потери. Если WebGL снова отказал, переходим к Canvas 2D.
  function rebuild(afterFailedRestore = false) {
    if (!afterFailedRestore && gl && !gl.isContextLost()) return;
    replaceCanvas();
    if (initGL()) {
      listen();
      resize();
      say('rebuilt on a fresh canvas');
    } else {
      init2D();
      resize();
      reportContext?.('context.rebuild.failed', status());
      say(ctx2d ? 'fallback 2d' : 'no renderer');
    }
  }

  // Состояние рендера: webgl, потерянный контекст, 2d либо отсутствие поддерживаемого варианта.
  const status = () => (gl ? (gl.isContextLost() ? 'lost' : 'webgl') : ctx2d ? '2d' : 'none');

  function init(mark, measure, event) {
    reportContext = event;
    firstDraw = measure;
    if (measure) gpu = { compile: 0, link: 0, buffer: 0, texture: 0 };
    if (initGL(mark)) listen();
    else init2D(mark);
    resize();
    window.addEventListener('resize', resize);
  }

  function finishStartup() {
    if (gpu) {
      firstDraw = null;
      const stats = gpu;
      gpu = null;
      return JSON.stringify(stats);
    }
  }

  const Field = { init, finishStartup, render, compose, resize, setQuality, lookReady, setFlowSize, uploadFlow, setPost, reserveFor, status, onEvent: null, flowSupported: false };
  return Field;
}
