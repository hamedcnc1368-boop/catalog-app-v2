/*
 * db.js — Hand-rolled IndexedDB wrapper (no library).
 *
 * Storage design:
 *  - Store "kv": one record {key:'state', value:<whole domain state>}.
 *    Writing the whole state in a single transaction keeps every mutation
 *    atomic; at this app's scale (thousands of products, tens of thousands
 *    of ledger rows) structured-clone writes are fast on weak phones.
 *  - Store "images": {id, productId, blob, thumbBlob, createdAt}.
 *    Photos live as Blobs, never in localStorage.
 *
 * Multi-tab guard (AUD-01): state carries a `revision` counter. saveState
 * and replaceAll take the revision the caller loaded; inside the same
 * read-write transaction the stored revision is re-read and the write is
 * rejected with code 'STALE_STATE' if another tab saved in between, so a
 * stale tab can never silently overwrite newer data.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'catalog-app-v1';
  var DB_VERSION = 1;
  var dbPromise = null;

  // Pure revision check (also unit-tested in Node).
  // Returns the revision to store, or -1 if the write is stale.
  function nextRevision(storedRevision, expectedRevision) {
    var stored = typeof storedRevision === 'number' ? storedRevision : 0;
    if (expectedRevision != null && stored !== expectedRevision) return -1;
    return stored + 1;
  }
  function staleError() {
    var e = new Error('اطلاعات در پنجره دیگری تغییر کرده است');
    e.code = 'STALE_STATE';
    return e;
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('images')) {
          var s = db.createObjectStore('images', { keyPath: 'id' });
          s.createIndex('productId', 'productId', { unique: false });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { dbPromise = null; reject(req.error); };
      req.onblocked = function () {
        dbPromise = null;
        reject(new Error('دیتابیس توسط پنجره دیگری قفل شده است؛ بقیه پنجره‌های برنامه را ببندید'));
      };
    });
    return dbPromise;
  }

  function tx(stores, mode, work) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(stores, mode);
        var result;
        var settled = false;
        t.oncomplete = function () { if (!settled) { settled = true; resolve(result); } };
        t.onerror = function () { if (!settled) { settled = true; reject(t.error); } };
        t.onabort = function () {
          if (!settled) { settled = true; reject(t.error || new Error('transaction aborted')); }
        };
        try {
          result = work(t);
          if (result && typeof result.then === 'function') {
            // Async work (revision check): its rejection (e.g. STALE_STATE)
            // wins over the generic abort error that follows.
            result.then(function (v) { result = v; }, function (e) {
              if (!settled) { settled = true; reject(e); }
            });
          }
        } catch (e) {
          // Abort so earlier requests in this transaction (e.g. clear() during
          // restore) cannot commit a partial write (AUD-09).
          try { t.abort(); } catch (ignore) { /* already finished */ }
          if (!settled) { settled = true; reject(e); }
        }
      });
    });
  }

  function reqToPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function loadState() {
    return open().then(function (db) {
      return reqToPromise(db.transaction('kv', 'readonly').objectStore('kv').get('state'));
    }).then(function (rec) { return rec ? rec.value : null; });
  }

  // Writes state only if the stored revision still equals expectedRevision
  // (pass null to force). Resolves with the new revision; rejects with
  // code 'STALE_STATE' when another tab saved first. The read-check-write
  // happens inside one read-write transaction, so it is atomic.
  function saveState(state, expectedRevision) {
    return tx(['kv'], 'readwrite', function (t) {
      var store = t.objectStore('kv');
      var getReq = store.get('state');
      return new Promise(function (resolve, reject) {
        getReq.onsuccess = function () {
          var stored = getReq.result && getReq.result.value
            ? getReq.result.value.revision : 0;
          var next = nextRevision(stored, expectedRevision);
          if (next === -1) {
            try { t.abort(); } catch (ignore) { /* noop */ }
            reject(staleError());
            return;
          }
          state.revision = next;
          store.put({ key: 'state', value: state });
          resolve(next);
        };
        getReq.onerror = function () { reject(getReq.error); };
      });
    }).then(function (inner) { return inner; });
  }

  function putImage(record) {
    return tx(['images'], 'readwrite', function (t) {
      t.objectStore('images').put(record);
    });
  }

  function deleteImage(id) {
    return tx(['images'], 'readwrite', function (t) {
      t.objectStore('images').delete(id);
    });
  }

  function getAllImages() {
    return open().then(function (db) {
      return reqToPromise(db.transaction('images', 'readonly').objectStore('images').getAll());
    });
  }

  // Atomic replace of everything (used by backup restore, after validation
  // and after a safety snapshot of the current data has been taken).
  // Same revision guard as saveState. Image records are sanity-checked
  // before the transaction starts so a bad record cannot half-commit.
  function replaceAll(state, imageRecords, expectedRevision) {
    (imageRecords || []).forEach(function (rec) {
      if (!rec || !rec.id || !rec.blob) throw new Error('رکورد عکس نامعتبر است');
    });
    return tx(['kv', 'images'], 'readwrite', function (t) {
      var kv = t.objectStore('kv');
      var getReq = kv.get('state');
      return new Promise(function (resolve, reject) {
        getReq.onsuccess = function () {
          var stored = getReq.result && getReq.result.value
            ? getReq.result.value.revision : 0;
          var next = nextRevision(stored, expectedRevision);
          if (next === -1) {
            try { t.abort(); } catch (ignore) { /* noop */ }
            reject(staleError());
            return;
          }
          state.revision = next;
          kv.put({ key: 'state', value: state });
          var imgStore = t.objectStore('images');
          imgStore.clear();
          (imageRecords || []).forEach(function (rec) { imgStore.put(rec); });
          resolve(next);
        };
        getReq.onerror = function () { reject(getReq.error); };
      });
    }).then(function (inner) { return inner; });
  }

  var AppDB = {
    open: open, loadState: loadState, saveState: saveState,
    putImage: putImage, deleteImage: deleteImage,
    getAllImages: getAllImages, replaceAll: replaceAll,
    nextRevision: nextRevision
  };
  global.AppDB = AppDB;
  if (typeof module !== 'undefined' && module.exports) module.exports = AppDB;
})(typeof window !== 'undefined' ? window : globalThis);
