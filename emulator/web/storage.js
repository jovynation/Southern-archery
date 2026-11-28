// Per-browser persistence: game saves and the last ROM in IndexedDB, with a
// localStorage mirror of saves as a backup. Every call fails soft.

const DB_NAME = 'pocket32';
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('saves')) db.createObjectStore('saves');
        if (!db.objectStoreNames.contains('roms')) db.createObjectStore('roms');
        if (!db.objectStoreNames.contains('states')) db.createObjectStore('states');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await openDB();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => resolve(undefined);
      t.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function toB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(s) {
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

export async function getSave(key) {
  const rec = await tx('saves', 'readonly', (s) => s.get(key));
  if (rec && rec.data) return { data: new Uint8Array(rec.data), updated: rec.updated };
  try {
    const raw = localStorage.getItem('pocket32:save:' + key);
    if (raw) {
      const obj = JSON.parse(raw);
      return { data: fromB64(obj.data), updated: obj.updated };
    }
  } catch { /* storage unavailable */ }
  return null;
}

export async function putSave(key, data) {
  const updated = Date.now();
  const copy = new Uint8Array(data);
  const ok = await tx('saves', 'readwrite', (s) => s.put({ data: copy, updated }, key));
  let mirrored = false;
  try {
    localStorage.setItem('pocket32:save:' + key, JSON.stringify({ data: toB64(copy), updated }));
    mirrored = true;
  } catch { /* quota or unavailable */ }
  return ok !== undefined || mirrored ? updated : 0;
}

export async function getLastRom() {
  const rec = await tx('roms', 'readonly', (s) => s.get('last'));
  return rec && rec.data ? rec : null;
}

export async function putLastRom(rec) {
  return tx('roms', 'readwrite', (s) => s.put(rec, 'last'));
}

export async function forgetLastRom() {
  return tx('roms', 'readwrite', (s) => s.delete('last'));
}

export async function getState(key, slot) {
  return (await tx('states', 'readonly', (s) => s.get(`${key}:${slot}`))) || null;
}

export async function putState(key, slot, state) {
  return tx('states', 'readwrite', (s) => s.put(state, `${key}:${slot}`));
}

export async function deleteState(key, slot) {
  return tx('states', 'readwrite', (s) => s.delete(`${key}:${slot}`));
}

export function loadSettings() {
  try { return JSON.parse(localStorage.getItem('pocket32:settings') || '{}'); } catch { return {}; }
}

export function saveSettings(obj) {
  try { localStorage.setItem('pocket32:settings', JSON.stringify(obj)); } catch { /* ignore */ }
}
