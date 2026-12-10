/** Minimaler IndexedDB-Wrapper: Seiten-Cache, Baum-Snapshot, Offline-Queue. Ohne IndexedDB: No-Op. */
import type { Page } from '../contracts';
import type { TreeData } from './api';

const DB_NAME = 'knowdock';
const VERSION = 1;

let dbp: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}

function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest | void): Promise<T | null> {
  return open().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const tx = db.transaction(store, mode);
          const r = fn(tx.objectStore(store));
          tx.oncomplete = () => resolve(r ? (r.result as T) : null);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

/** Namespace pro Benutzer und Ursprung (Mock vs. echter Server), damit sich Konten keine Daten teilen */
let ns = '';
export function setNamespace(n: string): void {
  ns = n;
}

export const idb = {
  getPage: (id: string) => run<Page>('pages', 'readonly', (s) => s.get(ns + id)).then((p) => (p ? { ...p, id } : null)),
  putPage: (p: Page) => run('pages', 'readwrite', (s) => s.put({ ...p, id: ns + p.id })),
  deletePage: (id: string) => run('pages', 'readwrite', (s) => s.delete(ns + id)),
  getTree: () => run<TreeData>('kv', 'readonly', (s) => s.get(ns + 'tree')),
  putTree: (t: TreeData) => run('kv', 'readwrite', (s) => s.put(t, ns + 'tree')),
  getQueue: () => run<QueuedSave[]>('kv', 'readonly', (s) => s.get(ns + 'queue')),
  putQueue: (q: QueuedSave[]) => run('kv', 'readwrite', (s) => s.put(q, ns + 'queue')),
};

export interface QueuedSave {
  id: string;
  /** rev, auf dem die lokale Änderung basiert */
  rev: number;
  title?: string;
  content?: string;
  icon?: string | null;
}
