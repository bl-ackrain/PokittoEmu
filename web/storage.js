// IndexedDB persistence for per-ROM EEPROM and SD card images.

const DB_NAME = 'pokittoemu';
const DB_VERSION = 1;
const STORE_NAME = 'saves';

export function hasIndexedDb() {
  return typeof indexedDB !== 'undefined';
}

export async function hashBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (globalThis.crypto && globalThis.crypto.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
      const view = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < 16; ++i) {
        hex += view[i].toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      // Fall through to the non-crypto hash (e.g. insecure context).
    }
  }

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < data.length; ++i) {
    h1 ^= data[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= data[i] + ((i * 31) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

export function makeRomId(hash, name) {
  const base = String(name || 'rom')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'rom';
  return `${hash}-${base}`;
}

export class SaveStore {
  constructor() {
    this.dbPromise = null;
    this.db = null;
    this.error = null;
  }

  async open() {
    if (!hasIndexedDb()) {
      throw new Error('IndexedDB is not available in this browser.');
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        let request;
        try {
          request = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (err) {
          reject(err);
          return;
        }
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not open IndexedDB.'));
        request.onblocked = () => reject(new Error('IndexedDB access is blocked.'));
      }).then((db) => {
        this.db = db;
        db.onversionchange = () => {
          db.close();
          this.db = null;
          this.dbPromise = null;
        };
        return db;
      });
      this.dbPromise.catch((err) => {
        this.error = err;
      });
    }
    return this.dbPromise;
  }

  async request(mode, operation) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(STORE_NAME, mode);
      } catch (err) {
        reject(err);
        return;
      }
      const store = tx.objectStore(STORE_NAME);
      let result;
      try {
        result = operation(store);
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction was aborted.'));
    });
  }

  async getEeprom(romId) {
    const record = await this.request('readonly', (store) =>
      store.get(`eeprom:${romId}`)
    );
    if (record && record.data instanceof Uint8Array) {
      return record.data;
    }
    return null;
  }

  async saveEeprom(romId, bytes) {
    const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    await this.request('readwrite', (store) =>
      store.put({ data, updatedAt: Date.now() }, `eeprom:${romId}`)
    );
  }

  async getSdImage(romId) {
    const record = await this.request('readonly', (store) =>
      store.get(`sd:${romId}`)
    );
    if (record && record.data instanceof Uint8Array) {
      return record.data;
    }
    return null;
  }

  async saveSdImage(romId, bytes) {
    const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    await this.request('readwrite', (store) =>
      store.put({ data, updatedAt: Date.now() }, `sd:${romId}`)
    );
  }

  async loadRomSave(romId) {
    const [eeprom, sdImage] = await Promise.all([
      this.getEeprom(romId).catch(() => null),
      this.getSdImage(romId).catch(() => null),
    ]);
    return { eeprom, sdImage };
  }

  async deleteRomSave(romId) {
    await this.request('readwrite', (store) => {
      store.delete(`eeprom:${romId}`);
      store.delete(`sd:${romId}`);
    });
  }
}
