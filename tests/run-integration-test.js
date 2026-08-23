'use strict';
/* 真实 Chrome + 本地 mock API 集成测试。
 *
 * 该测试运行在“单进程 headless Chrome”里。单进程模式下 chrome.runtime 消息与
 * storage API 会受到 Chrome 测试环境限制，因此测试脚本通过 CDP 直接调用内容脚本
 * isolated world 中的控制器，并注入一个等价于 background Port 的本地流式请求
 * 实现；真实 background 的 API Client / SSE 解析已由 tests/run-unit-tests.js 覆盖。
 */
const assert = require('assert');
const { targets, connect, connectPageContexts, waitFor } = require('./cdp-helper');

const FIXTURE = 'http://127.0.0.1:7777/test.html';
const EXT_MARK = '/dist/background.js';
const CTL = '__AI_TRANSLATOR_CONTROLLER__';
// mock API 端口默认 11434；被占用（如本机真实 Ollama）时可用 MOCK_PORT 覆盖。
const MOCK_PORT = process.env.MOCK_PORT || '11434';

const TEST_SETTINGS = {
  targetLanguage: '简体中文',
  maxConcurrency: 2,
  maxTextLength: 6000,
  batchSize: 40,
  streaming: true,
  autoTranslateNew: false,
  autoTranslateDynamic: true,
  defaultView: 'translated',
  translateCode: false,
  translatePre: false,
  cacheEnabled: true,
  debug: true,
  model: 'mock-model',
  timeoutMs: 10000,
  baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
  apiKey: '',
  temperature: 0.2,
  maxTokens: 2048,
  thinkingEnabled: false,
  thinkingParam: 'auto',
  systemPrompt: ''
};

function quote(str) { return JSON.stringify(str); }

async function swTarget() {
  const list = await targets();
  return list.find((t) => t.type === 'service_worker' && t.url.includes(EXT_MARK));
}

async function pageInfo() {
  const list = await targets();
  return list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:7777/test.html'));
}

async function getPageContext() {
  const info = await pageInfo();
  if (!info) return null;
  const pc = await connectPageContexts(info);
  return { info, ...pc };
}

async function navigateToFixture() {
  const list = await targets();
  let info = list.find((t) => t.type === 'page' && (t.url.includes('about:blank') || t.url.includes('127.0.0.1:7777/test.html')));
  if (!info) {
    const version = await new Promise((resolve, reject) => {
      require('http').get('http://127.0.0.1:9222/json/version', (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => resolve(JSON.parse(d))); }).on('error', reject);
    });
    const browser = await connect(version.webSocketDebuggerUrl);
    await browser.call('Target.createTarget', { url: FIXTURE });
    browser.close();
  } else {
    const opener = await connect(info.webSocketDebuggerUrl);
    await opener.call('Page.navigate', { url: FIXTURE });
    opener.close();
  }
  await waitFor(pageInfo, 15000);
}

async function getStats(sw) {
  return sw.eval(`(async()=> (await (await fetch('http://127.0.0.1:${MOCK_PORT}/stats')).json()))()`);
}

// 直接在内容脚本 isolated world 中替换 _send 与 _runPortTranslation。
// 缓存通过页面 localStorage 持久化，可跨 reload 验证控制器缓存恢复逻辑。
function setupExpression() {
  return String.raw`(async()=>{
    const c = ${CTL};
    const S = AITranslatorExt.settings.sanitize(${JSON.stringify(TEST_SETTINGS)});
    c.publicSettings = S;
    AITranslatorExt.logger.setDebug(!!S.debug);
    c.viewMode = S.defaultView === 'original' ? 'original' : 'translated';

    const cacheKey = 'ait-test-cache:' + c.pageKey;
    c._send = async (m) => {
      if (!m) return { ok: true };
      if (m.type === 'settings.getPublic') return { settings: S };
      if (m.type === 'cache.getPageRecords') {
        try {
          const list = JSON.parse(localStorage.getItem(cacheKey) || '[]');
          return { records: list, hasMore: false, nextCursor: '' };
        } catch (e) { return { records: [], hasMore: false, nextCursor: '' }; }
      }
      if (m.type === 'cache.saveRecords') {
        try {
          const list = JSON.parse(localStorage.getItem(cacheKey) || '[]');
          const map = new Map(list.map((r) => [r.id, r]));
          for (const rec of (m.records || [])) map.set(rec.id, rec);
          localStorage.setItem(cacheKey, JSON.stringify(Array.from(map.values())));
        } catch (e) { /* ignore */ }
        return { ok: true };
      }
      return { ok: true, records: [], hasMore: false };
    };

    c._runPortTranslation = async (task, signal, onEntry) => {
      const P = AITranslatorExt.outputParser;
      const knownIds = new Set(task.items.map((it) => it.id));
      const parser = new P.StreamingJsonlParser(knownIds);
      const emitted = new Set();
      const messages = [
        { role: 'system', content: 'You are a translation engine. Output JSON Lines only.' },
        { role: 'user', content: AITranslatorExt.prompts.buildBatchUserPrompt(task.items, S.targetLanguage) }
      ];
      const body = { model: S.model, messages, stream: true, temperature: S.temperature, max_tokens: S.maxTokens };
      const res = await fetch(S.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let full = '';
      const processLine = (line) => {
        let l = line.replace(/\r$/, '');
        let payload = l;
        if (l.startsWith('data:')) payload = l.slice(5).trim();
        const t = payload.trim();
        if (!t || t === '[DONE]') return;
        let json;
        try { json = JSON.parse(t); } catch (e) { return; }
        const delta = (json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content) || '';
        if (!delta) return;
        full += delta;
        parser.push(delta).forEach((e) => {
          if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, false); }
        });
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          processLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processLine(buffer);
      parser.finalize().forEach((e) => {
        if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, true); }
      });
      const entries = new Map(parser.getAll());
      const fallback = P.parseFullOutput(full, knownIds);
      for (const [id, text] of fallback.entries) {
        if (!entries.has(id)) {
          entries.set(id, text);
          if (!emitted.has(id)) { emitted.add(id); onEntry({ id, text }, true); }
        }
      }
      const missing = Array.from(knownIds).filter((id) => !entries.has(id));
      return { entries, fullText: full, missing };
    };

    c._createQueue();
    c._initWatchers();
    c.initialScanStarted = false;
    await c._loadCacheForPage();
    await c.scanPage({ source: 'init', enqueue: false, priorityBase: 100000 });
    return c.getState();
  })()`;
}

async function waitState(ctx, predicate, label, timeoutMs) {
  await waitFor(async () => {
    const st = await ctx.client.eval(`${CTL}.getState()`, 5000, ctx.isolated.id);
    return predicate(st) ? st : null;
  }, timeoutMs || 25000, 300).catch(() => {
    throw new Error(`等待状态超时: ${label}`);
  });
}

async function main() {
  await navigateToFixture();
  console.log('fixture navigated');

  const swInfo = await waitFor(swTarget, 20000);
  const sw = await connect(swInfo.webSocketDebuggerUrl);
  console.log('sw connected');

  // 设置内存 settings（单进程 Chrome 中 storage API 受限，router 有内存兜底）
  const settings = Object.assign({}, TEST_SETTINGS, {
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    visionModel: 'mock-vision',
    timeoutMs: 10000
  });
  let r = await sw.eval(`(async()=> new Promise((resolve) => {
    const handled = self.AITranslatorExt.messageRouter.handleMessage(
      { type: 'settings.save', settings: ${JSON.stringify(settings)} },
      {},
      (resp) => resolve(resp || { ok: false })
    );
    if (handled !== true) setTimeout(() => resolve({ ok: false, __error: 'handler did not accept' }), 3000);
  }))()`);
  assert.ok(r && r.ok && r.settings && r.settings.baseUrl.includes(String(MOCK_PORT)), 'settings.save failed: ' + JSON.stringify(r));
  console.log('settings saved');

  let pc = await getPageContext();
  assert.ok(pc && pc.isolated, '未找到内容脚本 isolated context');
  console.log('content isolated context', pc.isolated.id);
  // 清掉上一轮测试持久化的页面 localStorage 缓存，确保首轮会真实调用 API。
  await pc.client.eval('localStorage.clear()', 5000, pc.default ? pc.default.id : undefined);

  // 初始化内容控制器并完成低优先级扫描
  const initial = await pc.client.eval(setupExpression(), 30000, pc.isolated.id);
  assert.ok(initial.detected >= 4, '初始扫描 detected 数量异常: ' + JSON.stringify(initial));
  console.log('initial scan', { detected: initial.detected, pending: initial.pending, hidden: initial.hidden });

  const before = await getStats(sw);
  const chatBefore = before.chat;

  // 1) 翻译整页
  await pc.client.eval(`${CTL}.translatePage()`, 40000, pc.isolated.id);
  await waitState(pc, (s) => s.status === 'completed' && s.pending === 0 && s.failed === 0, '整页翻译完成', 50000);
  console.log('page translated');

  const mainCtx = pc.default ? pc.default.id : undefined;
  const domEval = (expr, timeout) => pc.client.eval(expr, timeout || 10000, mainCtx);
  let body = await domEval('document.body.innerText');
  assert.ok(body.includes('可见标题'), '标题未翻译');
  assert.ok(body.includes('你好，世界'), 'Hello world 未翻译');
  assert.ok(body.includes('这是一个测试'), 'span 未翻译');
  assert.ok(body.includes('const x = 1;'), 'code 不应翻译');
  assert.ok(body.includes('Preformatted text should stay'), 'pre 不应翻译');
  assert.ok(body.includes('user@example.com'), '邮箱不应翻译');
  assert.ok(body.includes('https://example.com/x'), 'URL 不应翻译');
  assert.ok(body.includes('12345'), '纯数字不应翻译');
  assert.ok(body.includes('立即购买'), '链接文本未翻译');

  const after = await getStats(sw);
  assert.ok(after.chat > chatBefore, '没有产生 API 请求');
  assert.ok(after.stream > 0, '未使用流式请求');

  // DOM 完整性
  assert.strictEqual(await domEval(`document.getElementById('link').getAttribute('href')`), '/link');
  await domEval(`document.getElementById('addComment').click()`);
  await waitFor(async () => (await domEval(`document.getElementById('dynamic').innerText`)).includes('动态评论一'), 20000, 250);
  console.log('dynamic node translated');

  // 2) 隐藏内容显示后自动翻译
  await domEval(`document.getElementById('showHidden').click()`);
  await waitFor(async () => (await domEval(`document.getElementById('hidden').innerText`)).includes('隐藏评论'), 20000, 300);
  console.log('hidden visible translated');

  // 3) 原文/译文切换不请求 API
  const chatBeforeToggle = (await getStats(sw)).chat;
  await pc.client.eval(`${CTL}.showOriginal()`, 5000, pc.isolated.id);
  assert.ok((await domEval(`document.getElementById('title').innerText`)).includes('Visible title'), '显示原文失败');
  assert.ok((await domEval(`document.getElementById('para').innerText`)).includes('Hello world'), '原文恢复失败');
  await pc.client.eval(`${CTL}.showTranslated()`, 5000, pc.isolated.id);
  assert.ok((await domEval(`document.getElementById('title').innerText`)).includes('可见标题'), '恢复译文失败');
  assert.strictEqual((await getStats(sw)).chat, chatBeforeToggle, '原文/译文切换不应请求 API');
  console.log('view toggle ok');

  // 4) 选区翻译
  await domEval(`(() => { const n = document.getElementById('para').firstChild; const r = document.createRange(); r.selectNodeContents(n); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
  r = await pc.client.eval(`${CTL}.translateSelection('Hello world')`, 30000, pc.isolated.id);
  assert.ok(r && r.ok, 'selection translate failed: ' + JSON.stringify(r));
  await waitFor(async () => {
    const txt = await domEval(`(document.querySelector('[data-ai-translator-overlay]') && document.querySelector('[data-ai-translator-overlay]').shadowRoot.textContent) || ''`);
    return txt.includes('你好，世界');
  }, 15000, 250);
  console.log('selection overlay ok');

  // 5) 图片捕获 + OCR
  const capture = await pc.client.eval(`AITranslatorExt.imageCapture.captureImageByUrl('http://127.0.0.1:7777/test-img.png')`, 15000, pc.isolated.id);
  assert.ok(capture && capture.ok && capture.dataUrl, '图片捕获失败: ' + JSON.stringify(capture));
  const ocr = await sw.eval(`(async()=>{
    const A = self.AITranslatorExt;
    const s = A.settings.sanitize(${JSON.stringify(settings)});
    return await A.apiClient.ocrTranslateImage(s, ${quote(capture.dataUrl)}, '简体中文');
  })()`, 30000);
  assert.ok(ocr && ocr.ok && ocr.result.includes('你好，世界'), 'OCR 翻译失败: ' + JSON.stringify(ocr));
  assert.ok((await getStats(sw)).ocr >= 1, 'OCR 请求未发出');
  console.log('image capture + ocr ok');

  // 6) 缓存：重载后直接显示译文，不重新请求
  const chatBeforeReload = (await getStats(sw)).chat;
  await domEval('location.reload()');
  pc.client.close();
  await new Promise((res) => setTimeout(res, 700));
  pc = await getPageContext();
  assert.ok(pc && pc.isolated, '重载后未找到 isolated context');
  const mainCtx2 = pc.default ? pc.default.id : undefined;
  const domEval2 = (expr, timeout) => pc.client.eval(expr, timeout || 10000, mainCtx2);
  const reloadState = await pc.client.eval(setupExpression(), 30000, pc.isolated.id);
  assert.ok(reloadState.cacheHits >= 4, '缓存命中数异常: ' + JSON.stringify(reloadState));
  await waitFor(async () => (await domEval2(`document.getElementById('title').innerText`)).includes('可见标题'), 15000, 250);
  assert.strictEqual((await getStats(sw)).chat, chatBeforeReload, '重载页面不应重新请求 API');
  console.log('cache restore ok', { cacheHits: reloadState.cacheHits, translated: reloadState.translated });

  // 7) 页面内容变化后只翻译变化节点
  await domEval2(`document.getElementById('replaceText').click()`);
  await pc.client.eval(`${CTL}.translatePage()`, 40000, pc.isolated.id);
  await waitFor(async () => (await domEval2(`document.getElementById('react').innerText`)).includes('这是一个商品标题'), 25000, 300);
  console.log('changed node translated');

  // 8) 停止
  await pc.client.eval(`${CTL}.stopTranslation()`, 10000, pc.isolated.id);
  const stoppedState = await pc.client.eval(`${CTL}.getState()`, 5000, pc.isolated.id);
  assert.ok(stoppedState.sessionActive === false, 'stopTranslation 后 session 未关闭');
  console.log('stop ok');

  pc.client.close();
  sw.close();
  console.log('\nAll browser integration tests passed');
  process.exit(0);
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
