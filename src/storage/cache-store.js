/**
 * IndexedDB 页面缓存。
 *
 * 设计：
 * - pageMeta:  页面级元数据（pageKey 为规范化 URL）
 * - records:   原文 -> 译文映射，索引 pageKey / domain / originalHash
 *
 * 缓存只存数据，不存 DOM 节点引用。恢复时由内容脚本做 hash + fingerprint 多重匹配。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const idb = NS.idb;
  const hash = NS.hash;

  let dbPromise = null;

  async function db() {
    if (!dbPromise) dbPromise = idb.openDatabase();
    return dbPromise;
  }

  async function init() {
    try {
      await db();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  /**
   * 分页读取某个 pageKey 的全部翻译记录。cursor 为上一页最后一条记录的主键 id。
   */
  async function getPageRecords(pageKey, cursor, limit) {
    const database = await db();
    const pageSize = Math.min(1000, Math.max(100, Number(limit) || 800));
    return new Promise((resolve, reject) => {
      const t = database.transaction('records', 'readonly');
      const store = t.objectStore('records');
      const index = store.index('pageKey');
      const range = IDBKeyRange.only(pageKey);
      const request = index.openCursor(range, 'next');
      const records = [];
      let skippedCursor = !cursor;
      let nextCursor = '';

      request.onsuccess = () => {
        const cur = request.result;
        if (!cur) {
          resolve({ records, hasMore: false, nextCursor: '' });
          return;
        }
        const rec = cur.value;
        if (!skippedCursor) {
          if (rec.id === cursor) {
            skippedCursor = true;
            cur.continue();
          } else {
            cur.continue();
          }
          return;
        }
        if (records.length < pageSize) {
          records.push(rec);
          nextCursor = rec.id;
          cur.continue();
        } else {
          resolve({ records, hasMore: true, nextCursor });
        }
      };
      request.onerror = () => reject(request.error || new Error('读取页面缓存失败'));
    });
  }

  async function lookupByHashes(domain, hashes, lang) {
    if (!hashes || !hashes.length) return [];
    const database = await db();
    const unique = Array.from(new Set(hashes)).slice(0, 800);
    const results = new Map();
    await Promise.all(unique.map(async (h) => {
      try {
        const t = database.transaction('records', 'readonly');
        const index = t.objectStore('records').index('originalHash');
        const list = await idb.requestAsPromise(index.getAll(IDBKeyRange.only(h), 5));
        for (const rec of list || []) {
          if (domain && rec.domain !== domain) continue;
          if (lang && rec.lang !== lang) continue;
          if (!results.has(h) || (rec.updatedAt || 0) > (results.get(h).updatedAt || 0)) {
            results.set(h, rec);
          }
        }
      } catch (e) { /* 单个 hash 失败不影响其它 */ }
    }));
    return Array.from(results.values());
  }

  async function saveRecords(options) {
    const database = await db();
    const records = (options && options.records) || [];
    if (!records.length) return { ok: true };
    const t = database.transaction(['records', 'pageMeta'], 'readwrite');
    const recordStore = t.objectStore('records');
    for (const rec of records) {
      if (!rec || !rec.id || !rec.originalHash) continue;
      recordStore.put(rec);
    }
    if (options && options.pageKey) {
      const metaStore = t.objectStore('pageMeta');
      const now = Date.now();
      const meta = {
        pageKey: options.pageKey,
        url: options.pageUrl || '',
        domain: options.domain || '',
        title: options.pageTitle || '',
        lang: options.lang || '',
        model: options.model || '',
        updatedAt: now
      };
      metaStore.put(meta);
    }
    await idb.transactionDone(t);
    return { ok: true, saved: records.length };
  }

  async function getPageMeta(pageKey) {
    const database = await db();
    return idb.get(database, 'pageMeta', pageKey);
  }

  /**
   * 清除单个 pageKey 的全部记录与元数据（供"清缓存重译本页"使用）。
   */
  async function clearPage(pageKey) {
    const database = await db();
    const target = String(pageKey || '');
    if (!target) return { ok: false, error: 'pageKey 不能为空' };
    const t = database.transaction(['records', 'pageMeta'], 'readwrite');
    const recordStore = t.objectStore('records');
    const metaStore = t.objectStore('pageMeta');
    let count = 0;
    await new Promise((resolve, reject) => {
      const request = recordStore.index('pageKey').openCursor(IDBKeyRange.only(target));
      request.onsuccess = () => {
        const cur = request.result;
        if (!cur) { resolve(); return; }
        cur.delete();
        count += 1;
        cur.continue();
      };
      request.onerror = () => reject(request.error || new Error('清除页面缓存失败'));
    });
    metaStore.delete(target);
    await idb.transactionDone(t);
    return { ok: true, deleted: count };
  }

  async function clearDomain(domain) {
    const database = await db();
    const target = String(domain || '');
    if (!target) return { ok: false, error: '域名不能为空' };
    const t = database.transaction(['records', 'pageMeta'], 'readwrite');
    const recordStore = t.objectStore('records');
    const metaStore = t.objectStore('pageMeta');
    let count = 0;
    await new Promise((resolve, reject) => {
      const request = recordStore.index('domain').openCursor(IDBKeyRange.only(target));
      request.onsuccess = () => {
        const cur = request.result;
        if (!cur) { resolve(); return; }
        cur.delete();
        count += 1;
        cur.continue();
      };
      request.onerror = () => reject(request.error || new Error('清除域名缓存失败'));
    });
    await new Promise((resolve, reject) => {
      const request = metaStore.index('domain').openCursor(IDBKeyRange.only(target));
      request.onsuccess = () => {
        const cur = request.result;
        if (!cur) { resolve(); return; }
        cur.delete();
        cur.continue();
      };
      request.onerror = () => reject(request.error || new Error('清除域名缓存失败'));
    });
    await idb.transactionDone(t);
    return { ok: true, deleted: count };
  }

  async function clearAll() {
    const database = await db();
    await idb.clearStore(database, 'records');
    await idb.clearStore(database, 'pageMeta');
    return { ok: true };
  }

  async function getCacheStats() {
    const database = await db();
    const t = database.transaction(['records', 'pageMeta'], 'readonly');
    const recordStore = t.objectStore('records');
    const metaStore = t.objectStore('pageMeta');
    const [records, metas] = await Promise.all([
      idb.requestAsPromise(recordStore.count()),
      idb.requestAsPromise(metaStore.count())
    ]);
    return { records, pages: metas };
  }

  NS.cacheStore = {
    init,
    getPageRecords,
    lookupByHashes,
    saveRecords,
    getPageMeta,
    clearPage,
    clearDomain,
    clearAll,
    getCacheStats,
    pageKeyOf: hash.normalizeUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
