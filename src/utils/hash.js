/**
 * 跨环境共享的确定性字符串哈希。
 * 内容脚本与 Service Worker 都使用经典脚本加载（IIFE 挂到 AITranslatorExt）。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  // cyrb53：快速、稳定、53 bit 分布良好。两次不同 seed 拼接为 64 bit hex。
  function cyrb53(str, seed) {
    seed = seed === undefined ? 0 : seed;
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const a = (h2 >>> 0).toString(16).padStart(8, '0');
    const b = (h1 >>> 0).toString(16).padStart(8, '0');
    return a + b;
  }

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /**
   * 规范化 URL，用于同一页面缓存键：
   * - 去掉 hash
   * - 去掉 utm_* / fbclid / gclid 等跟踪参数
   * - query 排序
   */
  function normalizeUrl(url) {
    if (!url) return '';
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return String(url).split('#')[0];
    }
    const TRACKING = /^(utm_|fbclid|gclid|dclid|msclkid|igshid|ref_|spm$|scm$)/i;
    const params = [];
    u.searchParams.forEach((value, key) => {
      if (TRACKING.test(key)) return;
      params.push([key, value]);
    });
    params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const qs = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    let path = u.pathname;
    if (!path.endsWith('/')) path += '/';
    return `${u.origin}${path}${qs ? '?' + qs : ''}`;
  }

  function domainOf(url) {
    try {
      return new URL(url).hostname || url || '';
    } catch (e) {
      return String(url || '');
    }
  }

  function shortHash(text, len) {
    const h = cyrb53(String(text), 7);
    return len ? h.slice(0, len) : h.slice(0, 12);
  }

  NS.hash = {
    cyrb53,
    fnv1a,
    hashText: (text) => cyrb53(String(text), 7),
    normalizeUrl,
    domainOf,
    shortHash
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
