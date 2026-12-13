let database;
const maxBytes = 100 * 1048576;
let lastPrune = 0;
function open() {
  return database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('screensh-images', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('images');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = null; reject(request.error); };
  });
}
// New records are {screenshImage:1,data,at,size}; older ones are the bare data.
const wrapped = value => value && typeof value === 'object' && value.screenshImage === 1;
const sizeOf = data => typeof data === 'string' ? data.length : data?.byteLength ?? data?.size ?? 0;
export async function readCachedImage(key) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction('images').objectStore('images').get(key);
    request.onsuccess = () => {
      const value = request.result;
      if (!wrapped(value)) { resolve(value); return; }
      if (Date.now() - value.at > 86400000) void touch(key, value).catch(() => {});
      resolve(value.data);
    };
    request.onerror = () => reject(request.error);
  });
}
async function touch(key, value) {
  const db = await open();
  db.transaction('images', 'readwrite').objectStore('images').put({ ...value, at: Date.now() }, key);
}
export async function pruneCachedImages(limit = maxBytes) {
  const db = await open(), entries = [];
  await new Promise((resolve, reject) => {
    const tx = db.transaction('images', 'readwrite'), store = tx.objectStore('images');
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        const value = cursor.value, ok = wrapped(value);
        entries.push({ key: cursor.key, at: ok ? value.at : 0, size: ok ? value.size : sizeOf(value) });
        cursor.continue(); return;
      }
      let total = entries.reduce((sum, item) => sum + item.size, 0);
      for (const item of entries.sort((a, b) => a.at - b.at)) {
        if (total <= limit) break;
        store.delete(item.key); total -= item.size;
      }
    };
    tx.oncomplete = resolve; tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
export async function saveCachedImage(key, data) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction('images', 'readwrite');
    transaction.objectStore('images').put({ screenshImage: 1, data, at: Date.now(), size: sizeOf(data) }, key);
    transaction.oncomplete = resolve; transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
  if (!lastPrune || Date.now() - lastPrune > 60000) { lastPrune = Date.now(); void pruneCachedImages().catch(() => {}); }
}
