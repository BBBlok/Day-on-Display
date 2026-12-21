import { messages as en } from '../locales/editor-en.js';
import { messages as ru } from '../locales/editor-ru.js';
import { messages as es } from '../locales/editor-es.js';
import { createI18n } from '../i18n.js';
import { createTasksClient } from './client.js';
import { createTaskCalendar } from './calendar.js';
import { initTaskEditor } from './editor.js';
import { initTaskPwa } from './pwa.js';
import { createEditorDraft } from './draft.js';
import { cefRequest, cefTasksTransport } from '../core/cef-scene.js';
import { cefCandidate } from '../core/build-target.js';

const I = createI18n(window, { en, ru, es });
const cef = location.href === 'https://day-on-display.invalid/editor/tasks-editor.html' && typeof window.cefQuery === 'function';
const ask = (op, value) => cefRequest(window, op, value);
const transport = cef ? cefTasksTransport(window) : undefined;
const client = createTasksClient({ getLanguage: () => I.language, host: window, transport });
// Диагностика изолированных browser-стендов; внутренние компоненты получают эти же экземпляры аргументами.
window.dodI18n = I;
window.dodTasksClient = client;
async function start() {
  if (cefCandidate && !cef) return;
  const options = { I, client, calendar: createTaskCalendar({ I }) };
  if (cef) {
    options.autoSave = true;
    const applyAppearance = ({ language, light }) => {
      document.body.dataset.editorTheme = light ? 'light' : 'dark';
      document.documentElement.style.colorScheme = light ? 'light' : 'dark';
      I.setLanguage(language);
    };
    window.dodEditorReceiveAppearance = applyAppearance;
    applyAppearance(await ask('editor.appearance'));
    document.querySelector('.ne-language').hidden = true;
    options.draftStore = createEditorDraft(window, await ask('editor.scope'));
    try { options.recovered = await options.draftStore.read(); } catch (_) { options.draftError = true; }
    const editor = initTaskEditor(options);
    window.dodEditorRequestClose = async () => {
      const allowed = await editor.allowClose(() => { ask('editor-close-confirm').catch(console.error); });
      await ask(allowed ? 'editor-close' : 'editor-stay');
    };
    await client.start();
    await ask('editor-dom-ready');
  } else if (!cefCandidate) {
    client.start();
    initTaskEditor(options);
    initTaskPwa({ I, client });
  }
}

start().catch(console.error);
