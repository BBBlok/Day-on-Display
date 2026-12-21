// Транспорт браузерных стендов. CEF работает через нативный мост.
export function createTasksHTTP(fetchRequest) {
  let token = '';
  async function request(path, options = {}) {
    const response = await fetchRequest(path, { ...options, cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(7000) });
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error || 'request_failed');
      error.status = response.status;
      throw error;
    }
    return data;
  }
  // Для записи нужна новая сессия: сервер мог перезапуститься после последнего чтения.
  async function mutate(path, body, method) {
    token = (await request('/api/session')).token;
    return request(path, { method, headers: { 'Content-Type': 'application/json', 'X-DoD-Token': token }, body: JSON.stringify(body) });
  }
  return {
    async read() {
      if (!token) token = (await request('/api/session')).token;
      return request('/api/notes');
    },
    save: document => mutate('/api/notes', document, 'PUT'),
    launchEditor: language => mutate('/api/editor', { language }, 'POST'),
    acknowledgeEditor: body => mutate('/api/editor-ready', body, 'POST'),
    resetSession() { token = ''; },
  };
}
