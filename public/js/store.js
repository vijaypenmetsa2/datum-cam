// Tiny IndexedDB key/value store for model files (kept locally in the browser only).
const open = () => new Promise((resolve, reject) => {
  const r = indexedDB.open('aicam', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('files');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
export async function put(key, value) {
  const db = await open();
  return new Promise((res, rej) => { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').put(value, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
export async function get(key) {
  const db = await open();
  return new Promise((res, rej) => { const q = db.transaction('files').objectStore('files').get(key); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
export async function del(key) {
  const db = await open();
  return new Promise((res, rej) => { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').delete(key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
