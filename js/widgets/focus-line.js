import { dayKey } from '../ui/tool-pill.js';
import { createElementFactory } from '../ui/element.js';
// Исходная строка под часами владеет собственными отметками дня; она не читает и не меняет файловый документ Task Manager.
  export function createFocusLine({ settings, runtime, I, units, reduceMotion, flowBloom, playChime }) {
    const $ = (id) => document.getElementById(id);

    const tr = I.t, msg = I.message;
    const h = createElementFactory(I);

    // Исходная строка задач берёт список из параметра запуска --focus с разделителем «;». Она независима от файловой карточки задач и хранит свои отметки до смены дня.

    const TASK_KEY = 'dod.tasks.v1';
    const CHEERS = Array.from({ length: 7 }, (_, i) => msg(`task.cheer${i}`));

    const task = {
      el: $('intent'), row: $('intentRow'), check: $('intentCheck'), text: $('intentText'), cheer: $('intentCheer'),
      list: [], done: new Set(), day: dayKey(), shown: null, celebrating: false, timers: [], lastCheer: -1, token: 0,
    };
    try {
      const s = JSON.parse(localStorage.getItem(TASK_KEY) || '{}');
      if (s.day === task.day) task.done = new Set(s.done || []);
    } catch (err) { }

    const saveTasks = () => {
      try { localStorage.setItem(TASK_KEY, JSON.stringify({ day: task.day, done: [...task.done] })); } catch (err) { }
    };
    const nextTask = () => task.list.find((t) => !task.done.has(t)) || null;
    const doneCount = () => task.list.filter((t) => task.done.has(t)).length;
    const later = (ms, fn) => task.timers.push(setTimeout(fn, ms));
    // Отменяет отложенные переключения и текущую анимацию исходной строки задач.
    function clearTaskTimers() {
      task.timers.forEach(clearTimeout);
      task.timers = [];
      task.token++;
      task.row.getAnimations().forEach((a) => a.cancel());
    }

    function showTask(text, done) {
      task.shown = text;
      task.text.textContent = text;
      task.el.classList.toggle('is-done', !!done);
      task.el.setAttribute('aria-label', tr(done ? 'task.doneLabel' : 'task.pendingLabel', { text }));
    }

    // Синхронизирует строку с изменённым списком без анимации завершения.
    function applyFocus() {
      task.list = runtime.focus.split(/[;\n|]/).map((s) => s.trim()).filter(Boolean);
      const on = settings.showFocus && task.list.length > 0;
      task.el.classList.toggle('is-off', !on);
      if (!on || task.celebrating) return;
      const next = nextTask();
      if (next) showTask(next, false);
      else showTask(task.list[task.list.length - 1], true);
    }

    function cheer(main, sub, ms) {
      task.cheer.textContent = '';
      task.cheer.append(h('span', 'cheer-main', null, main));
      if (sub) task.cheer.append(h('span', 'cheer-sub', null, sub));
      task.cheer.classList.add('is-on');
      if (ms) later(ms, () => task.cheer.classList.remove('is-on'));
    }

    function pickCheer() {
      let i;
      do { i = Math.floor(Math.random() * CHEERS.length); } while (i === task.lastCheer);
      task.lastCheer = i;
      return CHEERS[i];
    }

    // Создаёт короткую анимацию завершения и импульс фонового света.
    function celebrate() {
      task.check.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(.78)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }],
        { duration: 640, easing: 'cubic-bezier(.3, 1.4, .5, 1)' },
      );
      if (!settings.celebrate || reduceMotion) return;
      $('intentBurst').animate(
        [{ transform: 'scale(1)', opacity: 0.9 }, { transform: 'scale(2.9)', opacity: 0 }],
        { duration: 800, easing: 'cubic-bezier(.2, .7, .3, 1)' },
      );
      const fx = $('intentFx');
      for (let i = 0; i < 12; i++) {
        const s = h('i', 'spark');
        const a = (i / 12) * Math.PI * 2 + Math.random() * 0.45;
        const d = (24 + Math.random() * 24) * units.k;
        fx.appendChild(s);
        s.animate(
          [{ transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
           { transform: `translate(calc(-50% + ${(Math.cos(a) * d).toFixed(1)}px), calc(-50% + ${(Math.sin(a) * d).toFixed(1)}px)) scale(0)`, opacity: 0 }],
          { duration: 650 + Math.random() * 350, easing: 'cubic-bezier(.2, .7, .3, 1)' },
        ).onfinish = () => s.remove();
      }
      const r = task.check.getBoundingClientRect();
      flowBloom(r.left + r.width / 2, r.top + r.height / 2, 1.6);
    }

    function swapTo(next) {
      const token = task.token;
      const out = task.row.animate(
        [{ opacity: 1, transform: 'translateY(0px)', filter: 'blur(0px)' },
         { opacity: 0, transform: 'translateY(-10px)', filter: 'blur(6px)' }],
        { duration: 420, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' },
      );
      out.onfinish = () => {
        if (token !== task.token) return;
        task.celebrating = false;
        showTask(next, false);
        task.row.getAnimations().forEach((a) => a.cancel());
        task.row.animate(
          [{ opacity: 0, transform: 'translateY(10px)', filter: 'blur(6px)' },
           { opacity: 1, transform: 'translateY(0px)', filter: 'blur(0px)' }],
          { duration: 620, easing: 'cubic-bezier(.2, .8, .2, 1)' },
        );
      };
    }

    function completeTask() {
      const t = task.shown;
      if (!t || task.done.has(t)) return;
      clearTaskTimers();
      task.done.add(t);
      saveTasks();
      task.celebrating = true;
      showTask(t, true);
      celebrate();
      if (settings.taskSound) playChime([784, 1046.5, 1568]);
      const next = nextTask();
      const many = task.list.length > 1;
      if (next) {
        // Следующая задача показывается с задержкой; отмена выполнения должна отменить и этот переход.
        cheer(pickCheer(), many ? msg('task.progress', () => ({ done: I.number(doneCount()), total: I.number(task.list.length) })) : '', 0);
        later(3400, () => {
          task.cheer.classList.remove('is-on');
          swapTo(next);
        });
      } else {
        cheer(many ? msg('task.allDone') : pickCheer(), msg('task.addHint'), 9000);
        later(800, () => { task.celebrating = false; });
      }
    }

    function undoTask() {
      const t = task.shown;
      clearTaskTimers();
      task.done.delete(t);
      saveTasks();
      task.celebrating = false;
      task.cheer.classList.remove('is-on');
      showTask(t, false);
    }

    task.el.addEventListener('click', () => (task.el.classList.contains('is-done') ? undoTask() : completeTask()));

    // Смена местного дня очищает отметки только исходной строки задач.
    function taskRollover() {
      const day = dayKey();
      if (task.day === day) return;
      task.day = day;
      task.done.clear();
      saveTasks();
      clearTaskTimers();
      task.celebrating = false;
      applyFocus();
    }

    I.subscribe(() => { if (task.shown) task.el.setAttribute('aria-label', tr(task.done.has(task.shown) ? 'task.doneLabel' : 'task.pendingLabel', { text: task.shown })); });

    return { apply: applyFocus, rollover: taskRollover };
  }
