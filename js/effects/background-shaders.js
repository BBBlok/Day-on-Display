// Шейдеры Потока, рифлёного стекла и переливчатого стекла.
export const LOOK_HEAD = `
precision highp float;
uniform vec2  u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_light;
uniform vec2  u_shift;
uniform vec3  u_tint;
uniform sampler2D u_flow;
uniform float u_fOn;
uniform float u_fGlow;

float hash(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// The cursor's push (rg, screen fractions, y down) and its wake (b).
vec3 cursorFlow(vec2 uv) {
  if (u_fOn < 0.5) return vec3(0.0);
  return texture2D(u_flow, vec2(uv.x, 1.0 - uv.y)).rgb;
}

// The finish every look shares: the wake in the palette's light, a soft vignette on
// the dark palettes, and a static dither against banding.
vec3 finish(vec3 col, vec2 uv, float asp, vec3 fl, float vig) {
  float v = 1.0 - smoothstep(0.2, 1.3, length((uv - 0.5) * vec2(asp * 0.85, 1.0)));
  col *= mix(1.0, mix(vig, 1.0, v), 1.0 - u_light);
  if (u_fOn > 0.5) {
    float g = clamp(fl.b, 0.0, 1.2);
    col += u_tint * (g * g * 0.35 + g * 0.65) * u_fGlow * mix(0.24, 0.08, u_light);
  }
  col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  return clamp(col, 0.0, 1.0);
}
`;

export const MESH = `
uniform float u_warp;
uniform float u_str;
uniform float u_sheen;
uniform float u_seed;
uniform float u_hard;
uniform float u_asp;
uniform vec3  u_bg;
uniform vec3  u_cols[5];
uniform vec4  u_pts[5];

vec3 m289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec2 m289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec3 perm(vec3 x) { return m289(((x * 34.0) + 1.0) * x); }
float sn(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = m289(i);
  vec3 p = perm(perm(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m; m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

// OKLab to sRGB.
vec3 rgb(vec3 c) {
  float l = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
  float m = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
  float s = c.x - 0.0894841775 * c.y - 1.291485548 * c.z;
  l = l * l * l; m = m * m * m; s = s * s * s;
  vec3 v = clamp(vec3(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
                     -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                     -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s), 0.0, 1.0);
  return mix(v * 12.92, 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, v));
}

// The mesh at p: screen heights across, y down.
vec3 mesh(vec2 p) {
  float t = u_time;
  float asp = u_asp;
// The flow: space bent along a slow, tilted current.
const mat2 R = mat2(0.906, -0.423, 0.423, 0.906);
  vec2 q = (R * p) * vec2(0.55, 1.5) + u_seed;
  vec2 w = vec2(sn(q + vec2(t * 0.05, 0.0)), sn(q + vec2(3.1, 7.7) - vec2(0.0, t * 0.04)));
  vec2 w2 = vec2(sn(q * 2.0 + w * 1.6 + 11.0), sn(q * 2.0 + w * 1.6 + 23.0));
  p += u_warp * (w + 0.4 * w2);

// Music swells every point a little.
  float e = u_energy;
  vec3 acc = u_bg;
  float W = 1.0;
  float rs = clamp(sqrt(asp / 1.4), 0.5, 1.0);
  for (int i = 0; i < 5; i++) {
    float f = float(i);
    vec2 c = vec2(u_pts[i].x * asp, u_pts[i].y)
      + 0.06 * vec2(sin(t * (0.21 + 0.05 * f) + f * 1.7 + u_seed), cos(t * (0.17 + 0.04 * f) + f * 2.9 + u_seed));
    vec2 d = p - c;
    float r = u_pts[i].z * rs * (1.0 + e * 0.08);
    float k = u_pts[i].w * (1.0 + e * 0.3) * exp(-pow(dot(d, d) / (r * r), u_hard));
    acc += k * u_cols[i];
    W += k;
  }
  vec3 lab = acc / W;
  float cov = 1.0 - 1.0 / W;

// The sheen: long, soft folds of light where the colour is.
  float fold = sn((R * p) * vec2(0.8, 3.2) + w * 0.9 + vec2(t * 0.03, u_seed)) * 0.5 + 0.5;
  lab.x += (u_sheen * fold * fold * fold + e * 0.025) * cov;
  return rgb(mix(u_bg, lab, u_str));
}
`;

export const FLOW_MAIN = `
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  float asp = u_res.x / u_res.y;
  vec3 fl = cursorFlow(uv);
// Screen fractions, y down; the cursor's push and the parallax move the whole mesh.
  vec2 st = vec2(uv.x, 1.0 - uv.y) - fl.rg + vec2(u_shift.x, -u_shift.y);
  vec3 col = mesh(vec2(st.x * asp, st.y));
  gl_FragColor = vec4(finish(col, uv, asp, fl, 0.7), 1.0);
}`;

  /* Reeded glass, as real fluted panels and the design tools that copy them draw it
     (2026-11, after the refs): upright ribs, each a cylindrical lens. Through a rib
     the scene behind shows as a slice, mirrored and squeezed, its edges bent hardest;
     so colour edges step from rib to rib. The glass also smears what's behind it along
     the ribs, so the scene is stretched upright. The light is one-sided: each rib
     darkens toward its right edge, and a thin bright line marks where the next rib
     starts. Red and blue bend a little differently. The glass stays put; the scene
     behind it takes the cursor and the parallax. */
export const FLUTED_MAIN = `
uniform float u_rib;
uniform float u_bend;
uniform float u_shine;
uniform sampler2D u_mesh;
uniform vec4  u_dom;

// What's behind the glass: the mesh, drawn small each frame over u_dom (x, y, width,
// height in screen heights, y down), a margin wider than the screen so the ribs'
// bending never reads past its edge. It's soft and smeared, so small is enough.
vec3 behind(vec2 p) {
  vec2 t = (p - u_dom.xy) / u_dom.zw;
  return texture2D(u_mesh, vec2(t.x, 1.0 - t.y)).rgb;
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  float asp = u_res.x / u_res.y;
  vec3 fl = cursorFlow(uv);
  vec2 st = vec2(uv.x, 1.0 - uv.y);
  float x = st.x * asp;
  float k = x / u_rib;
  float c = fract(k);
  float f = c - 0.5;
// How wide a pixel is across a rib, for clean lines.
  float px = 1.0 / (u_rib * u_res.y);

// The lens: a cubic, so the slice bends hardest at the rib's edges.
  float m = (1.4 + 0.16 / u_rib) * u_bend * 1.4;
  float lens = (f + 1.6 * f * f * f) * u_rib * m;
  float spread = f * u_rib * m * 0.07;
  vec2 move = (vec2(u_shift.x, -u_shift.y) - fl.rg) * vec2(asp, 1.0);
// Smeared along the ribs: the scene behind is stretched upright.
  vec2 p = vec2(x - lens, 0.5 + (st.y - 0.5) * 0.7 + f * f * u_bend * 0.05) + move;
  vec3 a = behind(p + vec2(spread, 0.0));
  vec3 b = behind(p - vec2(spread, 0.0));
  vec3 col = vec3(a.r, (a.g + b.g) * 0.5, b.b);

// One-sided light: a little brighter where the rib starts, shading toward its end.
  float e = u_energy;
  float amp = u_shine * mix(1.0, 0.55, u_light);
  col *= 1.0 + amp * (0.1 - 0.42 * pow(c, 1.3));
// The thin line where each rib starts, and its soft glow into the rib.
  float line = 1.0 - smoothstep(0.0, 1.4 * px, c);
  float glow = exp(-c * 9.0);
  col += (line * 0.5 + glow * 0.07) * amp * (1.0 + e * 0.4) * (0.35 + col);
// A hairline of shade just before it, where the rib turns away.
  col *= 1.0 - smoothstep(1.0 - 2.5 * px, 1.0 - 0.6 * px, c) * 0.25 * amp;

  gl_FragColor = vec4(finish(col, uv, asp, fl, 0.72), 1.0);
}`;

export const IRI_MAIN = `
uniform vec3  u_bg;
uniform vec3  u_bg2;
uniform vec3  u_film[3];
uniform float u_size;
uniform float u_filmStr;
uniform float u_gloss;

// Smooth union that also carries each shape's thickness (y), so joins stay round.
vec2 U(vec2 a, vec2 b, float k) {
  float h = clamp(0.5 + 0.5 * (b.x - a.x) / k, 0.0, 1.0);
  return vec2(mix(b.x, a.x, h) - k * h * (1.0 - h), mix(b.y, a.y, h));
}
float seg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}
// The distance to an arc's line: turned by ang, sweeping ap either side, radius ra.
float arc(vec2 p, float ang, float ap, float ra) {
  float c = cos(ang), s = sin(ang);
  p = mat2(c, s, -s, c) * p;
  p.x = abs(p.x);
  vec2 sc = vec2(sin(ap), cos(ap));
  return (sc.y * p.x > sc.x * p.y) ? length(p - sc * ra) : abs(length(p) - ra);
}
vec2 tube(float d, float r) { return vec2(d - r, r); }

// The glass, in screen heights from the middle, y up. Each piece sits near an edge
// (placed from the screen's sides, so wide screens keep the middle clear) and
// drifts on its own slow path.
vec2 scene(vec2 q) {
  float t = u_time, S = u_size, A = 0.5 * u_res.x / u_res.y;
  float e = u_energy * 0.012;
  vec2 o;
// Top left: a hook curling in from the corner.
  o = vec2(-A + 0.13, 0.4) + 0.025 * vec2(sin(t * 0.23), cos(t * 0.19));
  vec2 r = tube(arc(q - o, 2.3 + 0.3 * sin(t * 0.11), 1.75, 0.2 * S), 0.052 * S + e);
// Hanging from the top: a short stem with a drop on its end.
  o = vec2(-A * 0.42, 0.58) + 0.02 * vec2(sin(t * 0.17 + 1.0), 0.0);
  vec2 tip = o + vec2(0.07 * sin(t * 0.13), -0.2 * S - 0.02 * sin(t * 0.21));
  r = U(r, tube(seg(q, o, tip), 0.04 * S + e), 0.05);
  r = U(r, tube(length(q - tip), 0.06 * S + e), 0.07);
// Top right: a wide C, half off the screen.
  o = vec2(A - 0.04, 0.38) + 0.025 * vec2(cos(t * 0.15), sin(t * 0.2));
  r = U(r, tube(arc(q - o, -1.2 + 0.25 * sin(t * 0.09 + 2.0), 1.45, 0.25 * S), 0.062 * S + e), 0.06);
// Right: a teardrop leaning in.
  o = vec2(A + 0.03, -0.02);
  tip = vec2(A - 0.15, -0.1) + 0.03 * vec2(sin(t * 0.18 + 3.0), cos(t * 0.16));
  r = U(r, tube(seg(q, o, tip), 0.035 * S + e), 0.08);
  r = U(r, tube(length(q - tip), 0.072 * S + e), 0.08);
// Bottom right: an S, two arcs joined.
  o = vec2(A - 0.36, -0.56) + 0.02 * vec2(sin(t * 0.12), cos(t * 0.14));
  r = U(r, tube(arc(q - o, 0.2 + 0.2 * sin(t * 0.1), 1.3, 0.16 * S), 0.058 * S + e), 0.06);
  r = U(r, tube(arc(q - o - vec2(0.3 * S, 0.06), 3.3 + 0.2 * sin(t * 0.1), 1.3, 0.16 * S), 0.058 * S + e), 0.06);
// Bottom left: a ring, mostly below the edge.
  o = vec2(-A + 0.33, -0.6) + 0.025 * vec2(cos(t * 0.16 + 1.0), sin(t * 0.13));
  r = U(r, tube(abs(length(q - o) - 0.2 * S), 0.07 * S + e), 0.06);
// Left: a drop coming in from the side.
  o = vec2(-A - 0.02, -0.12) + 0.02 * vec2(0.0, sin(t * 0.2 + 2.0));
  tip = vec2(-A + 0.1, -0.2) + 0.025 * vec2(cos(t * 0.17), sin(t * 0.15 + 1.0));
  r = U(r, tube(seg(q, o, tip), 0.05 * S + e), 0.09);
  r = U(r, tube(length(q - tip), 0.065 * S + e), 0.08);
  return r;
}

// The thin film's colour, cycling through its three.
vec3 film(float x) {
  x = fract(x) * 3.0;
  vec3 a = x < 1.0 ? u_film[0] : x < 2.0 ? u_film[1] : u_film[2];
  vec3 b = x < 1.0 ? u_film[1] : x < 2.0 ? u_film[2] : u_film[0];
  float f = fract(x);
  return mix(a, b, f * f * (3.0 - 2.0 * f));
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  float asp = u_res.x / u_res.y;
  vec3 fl = cursorFlow(uv);
  vec2 q0 = (uv - 0.5) * vec2(asp, 1.0);
// The glass is nearer than the backdrop, so it takes more of the parallax.
  vec2 q = q0 - vec2(fl.r * asp, -fl.g) + u_shift * 2.0;
  float t = u_time, e = u_energy;

  vec3 bg = mix(u_bg2, u_bg, 1.0 - smoothstep(0.0, 1.0, length(q0 * vec2(0.75, 1.0))));

  vec2 sd = scene(q);
  float d = sd.x, R = sd.y;
  float px = 1.5 / u_res.y;
// A soft shadow under the glass, down and to the right.
// The shadow reaches no further than its offset plus its softness; past that, most
// of the screen, there's nothing more to work out.
  if (d < 0.11) {
    float sh = scene(q + vec2(-0.025, 0.035)).x;
    bg *= 1.0 - (1.0 - smoothstep(-0.02, 0.06, sh)) * mix(0.55, 0.16, u_light);
  }

  vec3 col = bg;
  if (d < px) {
    vec2 g = normalize(vec2(scene(q + vec2(px, 0.0)).x - d, scene(q + vec2(0.0, px)).x - d) + 1e-6);
    float s = clamp(1.0 + d / R, 0.0, 1.0);
    vec3 n = vec3(g * s, sqrt(max(0.0, 1.0 - s * s)));
    float ndv = n.z;
    float fr = pow(1.0 - ndv, 2.2);
    // A studio's light in the glass: a softbox above, strips at the sides, a key spot.
    vec3 rf = vec3(2.0 * n.z * n.x, 2.0 * n.z * n.y, 2.0 * n.z * n.z - 1.0);
    float box = smoothstep(0.2, 0.7, rf.y) * (1.0 - smoothstep(0.75, 1.0, rf.y) * 0.4);
    float strip = (1.0 - smoothstep(0.04, 0.22, abs(rf.x + 0.6))) * smoothstep(-0.6, 0.2, rf.y);
    float strip2 = (1.0 - smoothstep(0.03, 0.16, abs(rf.x - 0.7))) * smoothstep(-0.2, 0.4, -rf.y) * 0.6;
    float spot = pow(max(dot(rf, normalize(vec3(0.5, 0.6, 0.62))), 0.0), 60.0);
    float env = box * 0.95 + strip * 0.75 + strip2;

    // The film thickens toward the edges and drifts slowly across the glass.
    float th = 0.6 * (1.0 - ndv) + 0.22 * q.x - 0.16 * q.y + 0.08 * sin(t * 0.21 + q.y * 4.0) + t * 0.006 + e * 0.04;
    vec3 fc = film(th);
    fc = mix(vec3(dot(fc, vec3(0.3, 0.59, 0.11))), fc, u_filmStr);

    // Light passing through: it enters from above and gathers in a bright band along
    // the far, lower inside of each tube, split into colour (each channel bends a
    // little differently, more so with more film).
    vec3 tr;
    float side = clamp(-g.y * 0.85 - g.x * 0.35, 0.0, 1.0);
    for (int i = 0; i < 3; i++) {
      float sk = s * (1.0 + (float(i) - 1.0) * 0.07 * (0.3 + u_filmStr));
      tr[i] = smoothstep(0.42, 0.7, sk) * (1.0 - smoothstep(0.76, 0.93, sk)) * side;
    }
    vec3 through = bg * mix(0.62, 1.0, ndv) + fc * 0.03 + tr * 0.85 * u_gloss;

    // What it reflects: the studio, its brightest parts white, the rest in the film.
    float R = 0.24 + 0.76 * fr;
    vec3 refl = env * mix(fc, vec3(1.0), smoothstep(0.7, 1.3, env)) + spot * 2.4;
    vec3 dark = through * (1.0 - R * 0.5) + (refl * (0.35 + R) + fc * fr * 0.9) * u_gloss * (1.0 + e * 0.2);
    // On the light palettes, glass on paper: shaded rims, the film in them, white light.
    vec3 lite = bg * mix(0.7, 1.0, ndv) * (1.0 - fr * 0.25) + tr * 0.12
      + fc * fr * 0.6 * u_gloss
      + vec3(1.0) * (env * 0.2 + spot * 1.4) * u_gloss;
    vec3 glass = mix(dark, lite, u_light);
    col = mix(bg, glass, 1.0 - smoothstep(-px, px, d));
  }
  gl_FragColor = vec4(finish(col, uv, asp, fl, 0.75), 1.0);
}`;

// The mesh alone, drawn over u_dom into the small texture Fluted reads.
export const MESH_PASS_MAIN = `
uniform vec4 u_dom;
void main() {
  vec2 t = gl_FragCoord.xy / u_res;
  gl_FragColor = vec4(mesh(u_dom.xy + vec2(t.x, 1.0 - t.y) * u_dom.zw), 1.0);
}`;
