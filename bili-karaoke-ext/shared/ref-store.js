// 参考文件存储（IndexedDB，同一扩展源下的 offscreen / sidepanel 共用）
// 记录结构：{ key, title, source, filename, importedAt, ref: { f0: Float32Array|number[], hopMs, startMs, ... } }
const REF_DB_NAME = 'bkRefs';
const REF_STORE = 'refs';
let refDbPromise = null;

function openRefDb() {
  if (!refDbPromise) {
    refDbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(REF_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(REF_STORE)) db.createObjectStore(REF_STORE, { keyPath: 'key' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
      } catch (e) {
        reject(e);
      }
    });
  }
  return refDbPromise;
}

function refDbRequest(mode, fn) {
  return openRefDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        try {
          const tx = db.transaction(REF_STORE, mode);
          const store = tx.objectStore(REF_STORE);
          const req = fn(store);
          tx.oncomplete = () => resolve(req ? req.result : undefined);
          tx.onerror = () => reject(tx.error || new Error('参考存储读写失败'));
          tx.onabort = () => reject(tx.error || new Error('参考存储事务中止'));
        } catch (e) {
          reject(e);
        }
      })
  );
}

export async function loadRefRecord(key) {
  if (!key) return null;
  try {
    return (await refDbRequest('readonly', (s) => s.get(key))) || null;
  } catch (e) {
    return null;
  }
}

export async function saveRefRecord(record) {
  await refDbRequest('readwrite', (s) => s.put(record));
}

export async function deleteRefRecord(key) {
  if (!key) return;
  try {
    await refDbRequest('readwrite', (s) => s.delete(key));
  } catch (e) {}
}
