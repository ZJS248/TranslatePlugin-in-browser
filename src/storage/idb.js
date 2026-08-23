/**
 * IndexedDB Promise 封装 + 版本迁移。
 * 页面缓存和翻译结果都存储在 IndexedDB，chrome.storage.local 只保存设置。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const DB_NAME = 'ai-page-translator-db';
  const DB_VERSION = 1;

  const MIGRATIONS = [
    {
      version: 1,
      migrate(db) {
        if (!db.objectStoreNames.contains('pageMeta')) {
          const meta = db.createObjectStore('pageMeta', { keyPath: 'pageKey' });
          meta.createIndex('domain', 'domain', { unique: false });
          meta.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('records')) {
          const records = db.createObjectStore('records', { keyPath: 'id' });
          records.createIndex('pageKey', 'pageKey', { unique: false });
          records.createIndex('domain', 'domain', { unique: false });
          records.createIndex('originalHash', 'originalHash', { unique: false });
          records.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
      }
    }
  ];

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!root.indexedDB) {
        reject(new Error('当前环境不支持 IndexedDB'));
        return;
      }
      const request = root.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        const oldVersion = event.oldVersion || 0;
        for (const migration of MIGRATIONS) {
          if (migration.version > oldVersion && migration.version <= (event.newVersion || DB_VERSION)) {
            migration.migrate(db, event);
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB 打开失败'));
      request.onblocked = () => reject(new Error('IndexedDB 升级被其他页面阻塞'));
    });
  }

  function tx(db, storeNames, mode) {
    const t = db.transaction(storeNames, mode || 'readonly');
    return t;
  }

  function requestAsPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB 请求失败'));
    });
  }

  function transactionDone(t) {
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error || new Error('IndexedDB 事务失败'));
      t.onabort = () => reject(t.error || new Error('IndexedDB 事务中止'));
    });
  }

  async function put(db, storeName, value) {
    const t = db.transaction(storeName, 'readwrite');
    t.objectStore(storeName).put(value);
    await transactionDone(t);
  }

  async function bulkPut(db, storeName, values) {
    if (!values || !values.length) return;
    const t = db.transaction(storeName, 'readwrite');
    const store = t.objectStore(storeName);
    for (const value of values) store.put(value);
    await transactionDone(t);
  }

  async function get(db, storeName, key) {
    const t = db.transaction(storeName, 'readonly');
    const result = await requestAsPromise(t.objectStore(storeName).get(key));
    return result;
  }

  async function getAllByIndex(db, storeName, indexName, key, limit) {
    const t = db.transaction(storeName, 'readonly');
    const index = t.objectStore(storeName).index(indexName);
    const range = key === undefined ? undefined : IDBKeyRange.only(key);
    const request = limit ? index.getAll(range, limit) : index.getAll(range);
    return requestAsPromise(request);
  }

  async function clearStore(db, storeName) {
    const t = db.transaction(storeName, 'readwrite');
    t.objectStore(storeName).clear();
    await transactionDone(t);
  }

  NS.idb = {
    DB_NAME,
    DB_VERSION,
    openDatabase,
    put,
    bulkPut,
    get,
    getAllByIndex,
    clearStore,
    requestAsPromise,
    transactionDone
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
