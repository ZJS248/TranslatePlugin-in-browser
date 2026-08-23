'use strict';
/* 极简 Chrome DevTools Protocol 客户端，供无浏览器自动化依赖的集成测试使用。
 *
 * 注意：某些环境下（headless Edge 等）page/worker 级 WebSocket 端点只收不发。
 * 因此除浏览器级端点外，所有连接统一改走浏览器端点 +
 * Target.attachToTarget(flatten) 会话路由，对调用方透明。
 */
const http = require('http');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function targets() {
  return getJson('http://127.0.0.1:9222/json/list');
}

function openBrowserSocket() {
  return getJson('http://127.0.0.1:9222/json/version').then((version) => new Promise((resolve, reject) => {
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('WebSocket error (browser endpoint)'));
  }));
}

/**
 * 通过浏览器端点 attach 到指定 target，返回带 sessionId 路由的客户端。
 */
async function attachSession(targetId, options) {
  const eventHandlers = (options && options.eventHandlers) || {};
  const ws = await openBrowserSocket();
  let nextId = 1;
  const pending = new Map();
  let sessionId = null;

  const callInternal = (payload, timeoutMs, label) => new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`CDP timeout: ${label}`));
    }, timeoutMs || 20000);
    pending.set(id, { res, rej, timer });
    payload.id = id;
    ws.send(JSON.stringify(payload));
  });

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'));
      else p.res(msg.result);
    } else if (msg.method && msg.sessionId === sessionId) {
      const handler = eventHandlers[msg.method];
      if (handler) handler(msg.params || {});
    }
  };

  sessionId = await callInternal(
    { method: 'Target.attachToTarget', params: { targetId, flatten: true } },
    20000,
    'Target.attachToTarget'
  ).then((r) => r.sessionId);

  return {
    ws,
    call(method, params, timeoutMs) {
      return callInternal({ method, params: params || {}, sessionId }, timeoutMs, method);
    },
    async eval(expression, timeoutMs, contextId) {
      const params = { expression, awaitPromise: true, returnByValue: true };
      if (contextId !== undefined) params.contextId = contextId;
      const r = await this.call('Runtime.evaluate', params, timeoutMs);
      if (r.exceptionDetails) {
        const detail = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
        throw new Error(detail || r.exceptionDetails.text || 'CDP eval exception');
      }
      return r.result && r.result.value;
    },
    close() { try { ws.close(); } catch (e) { /* ignore */ } }
  };
}

/** 浏览器级端点的直连客户端（该端点在此环境下收发正常）。 */
function rawConnect(wsUrl, options) {
  options = options || {};
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const eventHandlers = options.eventHandlers || {};
    ws.onopen = () => {
      resolve({
        ws,
        call(method, params, timeoutMs) {
          const id = nextId++;
          const payload = { id, method, params: params || {} };
          ws.send(JSON.stringify(payload));
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP timeout: ${method}`));
            }, timeoutMs || 20000);
            pending.set(id, { res, rej, timer });
          });
        },
        async eval(expression, timeoutMs, contextId) {
          const params = { expression, awaitPromise: true, returnByValue: true };
          if (contextId !== undefined) params.contextId = contextId;
          const r = await this.call('Runtime.evaluate', params, timeoutMs);
          if (r.exceptionDetails) {
            const detail = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
            throw new Error(detail || r.exceptionDetails.text || 'CDP eval exception');
          }
          return r.result && r.result.value;
        },
        close() { try { ws.close(); } catch (e) { /* ignore */ } }
      });
    };
    ws.onerror = () => reject(new Error('WebSocket error'));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'));
        else p.res(msg.result);
      } else if (msg.method) {
        const handler = eventHandlers[msg.method];
        if (handler) handler(msg.params || {});
      }
    };
  });
}

/**
 * 兼容三种入参：
 * - 浏览器 ws URL（/devtools/browser/）→ 直连
 * - page/worker ws URL → 自动改为 attach 会话（规避页面级端点无响应的环境问题）
 * - targets() 返回的 target 对象 → 同上
 */
function connect(wsUrlOrTargetInfo, options) {
  if (wsUrlOrTargetInfo && typeof wsUrlOrTargetInfo === 'object') {
    const tid = wsUrlOrTargetInfo.targetId || wsUrlOrTargetInfo.id;
    if (tid) return attachSession(tid, options);
  }
  const url = String(wsUrlOrTargetInfo);
  if (/\/devtools\/browser\//i.test(url)) return rawConnect(url, options);
  const m = url.match(/\/devtools\/(?:page|worker)\/([A-Za-z0-9-]+)/);
  if (m) return attachSession(m[1], options);
  return rawConnect(url, options);
}

async function connectPageContexts(info) {
  const contexts = [];
  const client = await connect(info.webSocketDebuggerUrl, {
    eventHandlers: {
      'Runtime.executionContextCreated': (params) => contexts.push(params.context),
      'Runtime.executionContextDestroyed': (params) => {
        const i = contexts.findIndex((c) => c.id === params.executionContextId);
        if (i >= 0) contexts.splice(i, 1);
      }
    }
  });
  await client.call('Runtime.enable');
  await new Promise((r) => setTimeout(r, 250));
  return {
    client,
    contexts,
    isolated: contexts.find((c) => c.auxData && c.auxData.type === 'isolated'),
    default: contexts.find((c) => c.auxData && c.auxData.type === 'default'),
    extension: contexts.find((c) => c.origin && c.origin.startsWith('chrome-extension://'))
  };
}

async function waitFor(predicate, timeoutMs, intervalMs) {
  const end = Date.now() + (timeoutMs || 15000);
  while (Date.now() < end) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, intervalMs || 200));
  }
  throw new Error('waitFor timeout');
}

module.exports = { targets, connect, attachSession, connectPageContexts, waitFor };
