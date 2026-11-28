'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const silent = { log() { }, warn() { }, error() { }, debug() { } };
function part(file, start, end) {
  const src = read(file); const a = src.indexOf(start); const b = src.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, file + ': source boundaries'); return src.slice(a, b);
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function settleUntil(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setImmediate(r)); } throw Error('Probe did not reach expected pause'); }
function element() { return { value: '', textContent: '', innerHTML: '', style: {}, dataset: {}, classList: { add() { }, remove() { }, toggle() { }, contains() { return false; } }, removeAttribute() { }, getBoundingClientRect() { return {}; } }; }
function memoryDB() {
  const stores = new Map(); const map = name => { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); };
  const api = {
    stores, failNextCommit: false,
    get: async (s, id) => structuredClone(map(s).get(id)),
    put: async (s, item) => { map(s).set(item.id, structuredClone(item)); return structuredClone(item); },
    delete: async (s, id) => map(s).delete(id),
    query: async (s, p) => Array.from(map(s).values()).filter(p).map(x => structuredClone(x)),
    getAll: async s => Array.from(map(s).values()).map(x => structuredClone(x)),
    getByNotionId: async (s, id) => structuredClone(Array.from(map(s).values()).find(x => x.notionId === id))
  };
  api.open = async () => ({
    transaction(names, mode) {
      names = Array.isArray(names) ? names : [names];
      const staged = new Map(names.map(name => [name, structuredClone(map(name))]));
      const fail = mode === 'readwrite' && api.failNextCommit; if (fail) api.failNextCommit = false;
      let active = true, pending = 0, scheduled = false;
      const tx = {
        error: null, abort() { if (!active) return; active = false; tx.error = Error('Transaction aborted'); setImmediate(() => tx.onabort?.()); }, objectStore(name) {
          assert.ok(staged.has(name)); const records = staged.get(name);
          return {
            get: id => request(() => records.get(id)), getAll: () => request(() => Array.from(records.values())),
            put: item => { const cloned = structuredClone(item); return request(() => { records.set(cloned.id, cloned); return cloned.id; }); },
            delete: id => request(() => records.delete(id)), clear: () => request(() => records.clear())
          };
        }
      };
      function complete() {
        if (!active || pending || scheduled) return; scheduled = true; setImmediate(() => {
          scheduled = false; if (!active || pending) return;
          if (fail) { tx.abort(); return; }
          if (mode === 'readwrite') for (const [name, records] of staged) stores.set(name, records);
          active = false; tx.oncomplete?.();
        });
      }
      function request(fn) {
        const req = {}; pending++; setImmediate(() => {
          if (!active) return;
          try { req.result = structuredClone(fn()); req.onsuccess?.(); } catch (error) { req.error = error; tx.error = error; req.onerror?.(); tx.onerror?.(); tx.abort(); }
          pending--; complete();
        }); return req;
      }
      complete(); return tx;
    }
  });
  return api;
}
function petContext() {
  const ctx = { console: silent, crypto: require('node:crypto').webcrypto, navigator: { onLine: true }, setTimeout, clearTimeout, localStorage: { getItem() { return null; }, setItem() { } } }; ctx.window = ctx;
  vm.createContext(ctx); vm.runInContext(read('pet-tracker/js/storage.js'), ctx); vm.runInContext(read('pet-tracker/js/sync.js'), ctx);
  const db = memoryDB(); Object.assign(ctx.PetTracker.DB, db); const sy = ctx.PetTracker.Sync;
  ctx.PetTracker.Settings.get = () => ({ dataSources: { events: 'source' } }); sy.toNotionProperties = async (_store, p) => p; sy.cleanupUploadedLocalBlobsForRecord = async () => { }; sy.waitForRateLimit = async () => { }; sy.updatePendingCount = async () => { };
  return { ctx, db, sy, q: ctx.PetTracker.SyncQueue };
}

module.exports = { read, part, silent, deferred, settleUntil, element, memoryDB, petContext };
