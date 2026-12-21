// Календарь отдельного Chromium-редактора: локальные дата и время хранятся отдельно от переведённого отображения.
export function createTaskCalendar({ I }) {
  const t = key => I.t('tasks.calendar' + key);
  const pad = value => String(value).padStart(2, '0');
  // setFullYear избегает особого преобразования годов 0–99 конструктором Date. Часы задаются в местном поясе.
  function localDate(year, month, day, hour = 0, minute = 0) {
    const date = new Date(0); date.setFullYear(year, month, day); date.setHours(hour, minute, 0, 0); return date;
  }
  const format = date => `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  // Разбирает машинную локальную дату и сверяет компоненты после Date, отвергая нормализацию неверного дня или часа.
  function parse(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value || '');
    if (!match) return null;
    const [, y, m, d, h, min] = match.map(Number);
    const date = localDate(y, m - 1, d, h, min);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d && date.getHours() === h && date.getMinutes() === min ? date : null;
  }
  function element(tag, cls, text) {
    const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node;
  }
  function button(cls, action) { const node = element('button', cls); node.type = 'button'; node.addEventListener('click', action); return node; }
  // Присоединяет отдельный диалог к полю редактора. Выбор внутри диалога остаётся локальным до commit; отмена и закрытие не вызывают onChange. Возвращаемый интерфейс управляет тем же экземпляром.
  function attach(input, options = {}) {
    input.type = 'hidden';
    const label = () => options.label ? options.label() : '';
    const trigger = button('ntc-trigger', open);
    input.after(trigger);
    const dialog = element('dialog', 'ntc-dialog');
    const title = element('h2', 'ntc-title');
    title.id = 'ntc-' + crypto.randomUUID(); dialog.setAttribute('aria-labelledby', title.id);
    const header = element('div', 'ntc-monthbar');
    const prev = button('ntc-nav', () => moveMonth(-1)); prev.textContent = '‹';
    const next = button('ntc-nav', () => moveMonth(1)); next.textContent = '›';
    const month = element('p', 'ntc-month'); month.setAttribute('aria-live', 'polite');
    header.append(prev, month, next);
    const weekdays = element('div', 'ntc-weekdays'); weekdays.setAttribute('aria-hidden', 'true');
    const grid = element('div', 'ntc-grid'); grid.setAttribute('role', 'group');
    const time = element('div', 'ntc-time');
    const hourLabel = element('label'), minuteLabel = element('label');
    const hourText = element('span'), minuteText = element('span');
    const hours = element('select'), minutes = element('select');
    for (let i = 0; i < 24; i++) { const node = element('option', '', pad(i)); node.value = String(i); hours.append(node); }
    for (let i = 0; i < 60; i++) { const node = element('option', '', pad(i)); node.value = String(i); minutes.append(node); }
    hourLabel.append(hourText, hours); minuteLabel.append(minuteText, minutes); time.append(hourLabel, minuteLabel);
    const today = button('ntc-today', () => { const now = new Date(); picked = localDate(now.getFullYear(), now.getMonth(), now.getDate()); view = localDate(picked.getFullYear(), picked.getMonth(), 1); renderDays(true); });
    const timeError = element('p', 'ntc-time-error'); timeError.setAttribute('role', 'status');
    const actions = element('div', 'ntc-actions');
    const clear = button('ntc-clear', () => commit(''));
    const cancel = button('ntc-cancel', () => dialog.close());
    const apply = button('ntc-apply', () => {
      if (!validTime()) return;
      const date = localDate(picked.getFullYear(), picked.getMonth(), picked.getDate(), +hours.value, +minutes.value);
      commit(format(date));
    });
    actions.append(clear, cancel, apply); dialog.append(title, header, weekdays, grid, time, timeError, today, actions); document.body.append(dialog);
    let picked = new Date(), view = new Date();
    // Проверяет обратное преобразование местного времени: пропущенный час перехода DST нельзя молча сдвигать вперёд.
    function validTime() {
      const date = localDate(picked.getFullYear(), picked.getMonth(), picked.getDate(), +hours.value, +minutes.value);
      const valid = date.getFullYear() >= 0 && date.getFullYear() <= 9999 && date.getHours() === +hours.value && date.getMinutes() === +minutes.value && date.getDate() === picked.getDate();
      apply.disabled = !valid; timeError.hidden = valid; timeError.textContent = valid ? '' : t('InvalidTime'); return valid;
    }
    hours.addEventListener('change', validTime); minutes.addEventListener('change', validTime);
    function refresh() {
      const date = parse(input.value);
      trigger.textContent = date ? I.date(date, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : t('Choose');
      trigger.setAttribute('aria-label', label() + ': ' + trigger.textContent);
      trigger.setAttribute('aria-haspopup', 'dialog'); trigger.disabled = input.disabled;
    }
    function open() {
      if (input.disabled || dialog.open) return;
      picked = parse(input.value) || new Date(); view = localDate(picked.getFullYear(), picked.getMonth(), 1);
      hours.value = String(picked.getHours()); minutes.value = String(picked.getMinutes()); translate(); dialog.showModal();
      grid.querySelector('[tabindex="0"]')?.focus();
    }
    // Единственная точка применения выбора: обновляет поле, закрывает диалог и уведомляет владельца.
    function commit(value) {
      input.value = value; refresh(); dialog.close();
      options.onChange?.(value);
    }
    function moveMonth(delta) {
      view = localDate(view.getFullYear(), view.getMonth() + delta, 1); renderDays(false);
    }
    function renderDays(focus) {
      month.textContent = I.date(view, { month: 'long', year: 'numeric' }); grid.setAttribute('aria-label', month.textContent);
      grid.replaceChildren();
      // Неделя начинается с понедельника; названия дней берутся из текущей локали.
      const offset = (view.getDay() + 6) % 7;
      for (let i = 0; i < offset; i++) { const blank = element('span'); blank.setAttribute('aria-hidden', 'true'); grid.append(blank); }
      const total = localDate(view.getFullYear(), view.getMonth() + 1, 0).getDate();
      const selectedHere = picked.getFullYear() === view.getFullYear() && picked.getMonth() === view.getMonth();
      const now = new Date();
      for (let day = 1; day <= total; day++) {
        const date = localDate(view.getFullYear(), view.getMonth(), day);
        const node = button('ntc-day', () => { picked = new Date(date); renderDays(true); }); node.textContent = String(day);
        node.dataset.day = String(day); node.tabIndex = selectedHere ? (day === picked.getDate() ? 0 : -1) : (day === 1 ? 0 : -1);
        node.setAttribute('aria-label', I.date(date, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }));
        node.setAttribute('aria-pressed', String(selectedHere && day === picked.getDate()));
        if (date.toDateString() === now.toDateString()) node.setAttribute('aria-current', 'date');
        node.addEventListener('keydown', event => {
          let step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 })[event.key];
          if (event.key === 'Home') step = -(date.getDay() + 6) % 7;
          if (event.key === 'End') step = 6 - (date.getDay() + 6) % 7;
          if (step === undefined) return;
          event.preventDefault(); const destination = new Date(date); destination.setDate(date.getDate() + step);
          // Клавиатурная навигация относится к отдельному редактору: стрелки перемещают фокус, Enter/Space подтверждают выбор.
          view = localDate(destination.getFullYear(), destination.getMonth(), 1); renderDays(false);
          const target = grid.querySelector(`[data-day="${destination.getDate()}"]`); grid.querySelectorAll('button').forEach(item => { item.tabIndex = item === target ? 0 : -1; }); target?.focus();
        }); grid.append(node);
      }
      if (focus) grid.querySelector('[tabindex="0"]')?.focus();
      validTime();
    }
    function translate() {
      const focusedDay = dialog.open && grid.contains(document.activeElement) ? document.activeElement.dataset.day : null;
      refresh(); title.textContent = label(); prev.setAttribute('aria-label', t('Previous')); next.setAttribute('aria-label', t('Next'));
      hourText.textContent = t('Hour'); minuteText.textContent = t('Minute'); today.textContent = t('Today');
      clear.textContent = t('Clear'); cancel.textContent = t('Cancel'); apply.textContent = t('Apply');
      weekdays.replaceChildren(); for (let day = 1; day <= 7; day++) weekdays.append(element('span', '', I.weekday(day % 7, 'short')));
      renderDays(false);
      // Перевод пересоздаёт дни, но не должен терять позицию клавиатуры открытого диалога.
      if (focusedDay) {
        const target = grid.querySelector(`[data-day="${focusedDay}"]`);
        grid.querySelectorAll('button').forEach(node => { node.tabIndex = node === target ? 0 : -1; });
        target?.focus({ preventScroll: true });
      }
    }
    dialog.addEventListener('close', () => trigger.focus());
    new MutationObserver(refresh).observe(input, { attributes: true, attributeFilter: ['disabled'] });
    I.subscribe(translate); translate();
    return { setValue(value) { input.value = value || ''; refresh(); }, close: () => { if (dialog.open) dialog.close(); } };
  }
  return { attach };
}
