const sceneURL = 'https://day-on-display.invalid/index.html?dod-host=1';
const channels = new WeakMap();

export function cefRequest(root, op, value) {
  const request = op === 'tasks.save' ? 'tasks.save ' + JSON.stringify(value) : JSON.stringify({ op, value });
  return new Promise((resolve, reject) => {
    const timer = root.setTimeout(() => {
      root.cefQueryCancel?.(query);
      reject(new Error('timeout'));
    }, 7000);
    let query;
    try {
      query = root.cefQuery({
        request,
        onSuccess(raw) {
          root.clearTimeout(timer);
          try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
        },
        onFailure(status, message) {
          root.clearTimeout(timer);
          const error = new Error(message || 'unavailable');
          if (status >= 400 && status <= 599) error.status = status;
          reject(error);
        },
      });
    } catch (error) {
      root.clearTimeout(timer);
      reject(error);
    }
  });
}

export function cefSceneChannel(root) {
  if (root.location.href !== sceneURL || typeof root.cefQuery !== 'function') return null;
  if (channels.has(root)) return channels.get(root);
  const events = new root.EventTarget();
  Object.defineProperty(root, 'dodCefReceive', {
    value: data => events.dispatchEvent(new root.MessageEvent('message', { data: JSON.stringify(data) })),
  });
  const ask = (op, value) => cefRequest(root, op, value);

  const channel = {
    addEventListener: events.addEventListener.bind(events),
    postMessage(value) { ask('signal', value).catch(() => {}); },
    setAppearance: value => ask('scene.appearance', value),
    tasks: {
      ...cefTasksTransport(root),
      launchEditor: language => ask('tasks.editor', language),
    },
  };
  channels.set(root, channel);
  return channel;
}

export function cefTasksTransport(root) {
  return {
    read: () => cefRequest(root, 'tasks.read'),
    save: document => cefRequest(root, 'tasks.save', document),
    async watch(listener) {
      root.addEventListener('dod-cef-tasks-changed', listener);
      let watching = false;
      try {
        watching = await cefRequest(root, 'tasks.watch');
        return watching;
      } finally {
        if (!watching) root.removeEventListener('dod-cef-tasks-changed', listener);
      }
    },
  };
}
