export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Пружина может выйти за границы интервала.
export const lerp = (a, b, t) => a + (b - a) * t;

// Для затухания текста песни границы идут в обратном порядке.
export function smooth(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
