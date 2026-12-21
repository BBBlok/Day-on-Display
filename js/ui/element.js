// Переводчик принадлежит странице. Привязка текста не заменяет соседние узлы.
export function createElementFactory(I) {
  return function h(tag, cls, attrs, kids) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v?.i18nKey) I.bind(e, k, v);
      else e.setAttribute(k, v);
    }
    if (kids != null) [].concat(kids).forEach((c) => {
      if (c?.i18nKey) {
        const text = document.createTextNode('');
        I.bind(text, 'textContent', c);
        e.append(text);
      } else e.append(c);
    });
    return e;
  };
}
