// Keep only the opaque idempotency key. A read/write transaction makes checks
// across tabs atomic. Wait for completion before allowing a POST onto the wire.
function update(key: string, next?: string, expected?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('无法安全保存待查请求号，请检查浏览器存储后重试'));
    let open: IDBOpenDBRequest;
    try {
      open = indexedDB.open('phoenix-pilot-intents', 1);
    } catch {
      fail();
      return;
    }
    open.onupgradeneeded = () => open.result.createObjectStore('pending');
    open.onerror = fail;
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('pending', 'readwrite', { durability: 'strict' });
        const store = tx.objectStore('pending');
        const get = store.get(key);
        let saved = '';
        get.onsuccess = () => {
          saved = get.result || '';
          if (next && !saved) {
            saved = next;
            store.add(saved, key);
          } else if (expected && saved === expected) {
            saved = '';
            store.delete(key);
          }
        };
        tx.oncomplete = () => resolve(saved);
        tx.onabort = fail;
      } catch {
        fail();
      } finally {
        db.close();
      }
    };
  });
}

export const pendingRequest = (key: string) => update(key);
export const reserveRequest = (key: string, id: string) => update(key, id);
export const releaseRequest = (key: string, id: string) => update(key, undefined, id);
