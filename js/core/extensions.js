// Непрозрачные данные будущих версий. Никогда не подмешиваем их в рабочие настройки.
export function validExtensions(value) {
  function valid(item, depth) {
    if (depth > 24) return false;
    if (typeof item === 'number') return Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item));
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true;
    return typeof item === 'object' && Object.entries(item).every(([key, child]) =>
      !['__proto__', 'prototype', 'constructor'].includes(key) && valid(child, depth + 1));
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) && valid(value, 0);
}
