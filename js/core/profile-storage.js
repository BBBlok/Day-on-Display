export function createProfileStorage(indexedDB, timeout = 0, measure) {
  let opening;
  function open() {
    opening ??= new Promise((resolve, reject) => {
      measure?.('idb.open');
      const request = indexedDB.open('dod.profile', 1);
      let abandoned = false;
      const fail = error => {
        abandoned = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = timeout && setTimeout(() => fail(Error('Profile storage open timed out')), timeout);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => {
        measure?.('idb.opened');
        clearTimeout(timer);
        if (abandoned) request.result.close();
        else resolve(request.result);
      };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(Error('Profile storage is blocked'));
    });
    return opening;
  }

  function watch(tx, complete, reject) {
    const timer = timeout && setTimeout(() => {
      // После завершения транзакции её результат уже определён. Ждём событие.
      try { tx.abort(); } catch (_) {}
    }, timeout);
    tx.oncomplete = () => { clearTimeout(timer); complete(); };
    tx.onabort = () => { clearTimeout(timer); reject(tx.error ?? Error('Profile transaction aborted')); };
  }

  return {
    get: keys => open().then(db => new Promise((resolve, reject) => {
      measure?.('idb.read');
      const tx = db.transaction('kv', 'readonly');
      const result = {};
      for (const key of keys) {
        const request = tx.objectStore('kv').get(key);
        request.onsuccess = () => { result[key] = request.result; };
      }
      watch(tx, () => { measure?.('idb.done'); resolve(result); }, reject);
    })),
    put: items => open().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('kv');
      watch(tx, resolve, reject);
      try {
        for (const [key, value] of Object.entries(items)) store.put(value, key);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    })),
    close() { opening?.then(db => db.close(), () => {}); },
  };
}
