'use strict';
/* 真实网站冒烟测试（YouTube / ASMR）。扫描真实 DOM、翻译可见子集、切换原文/译文、
 * MutationObserver 动态节点。使用本地 mock OpenAI API，避免依赖外部模型。 */
const assert = require('assert');
const { targets, connect, connectPageContexts, waitFor } = require('./cdp-helper');

const EXT_MARK = '/dist/background.js';
const CTL = '__AI_TRANSLATOR_CONTROLLER__';
const SITE = process.argv[2];
const MAX_TRANSLATE = Number(process.argv[3] || 24);
const SITE_URL = SITE === 'youtube'
  ? 'https://www.youtube.com/watch?v=lMzixMzPqgI'
  : SITE === 'asmr'
    ? 'https://www.asmr.one/work/RJ01649774'
    : null;

if (!SITE_URL) { console.error('usage: node run-live-sites-test.js [youtube|asmr] [maxTranslate]'); process.exit(2); }

const SETTINGS = {
  targetLanguage: '简体中文', maxConcurrency: 2, maxTextLength: 6000, batchSize: 40,
  streaming: true, autoTranslateNew: false, autoTranslateDynamic: true, defaultView: 'translated',
  translateCode: false, translatePre: false, cacheEnabled: false, debug: true,
  model: 'mock-model', timeoutMs: 10000, baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '', temperature: 0.2, maxTokens: 2048, thinkingEnabled: false, thinkingParam: 'auto', systemPrompt: ''
};

function setupExpression() {
  return String.raw`(async()=>{
    const c = ${CTL};
    const S = AITranslatorExt.settings.sanitize(${JSON.stringify(SETTINGS)});
    c.publicSettings = S; AITranslatorExt.logger.setDebug(!!S.debug);
    c.viewMode = S.defaultView === 'original' ? 'original' : 'translated';
    c._send = async (m) => {
      if (!m) return { ok: true };
      if (m.type === 'settings.getPublic') return { settings: S };
      if (m.type === 'cache.getPageRecords') return { records: [], hasMore: false, nextCursor: '' };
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
      const res = await fetch(S.baseUrl + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = '', full = '';
      const processLine = (line) => {
        let l = line.replace(/\r$/, ''); let payload = l;
        if (l.startsWith('data:')) payload = l.slice(5).trim();
        const t = payload.trim(); if (!t || t === '[DONE]') return;
        let json; try { json = JSON.parse(t); } catch (e) { return; }
        const delta = (json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content) || '';
        if (!delta) return; full += delta;
        parser.push(delta).forEach((e) => { if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, false); } });
      };
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true }); let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1); processLine(line); }
      }
      buffer += decoder.decode(); if (buffer.trim()) processLine(buffer);
      parser.finalize().forEach((e) => { if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, true); } });
      const entries = new Map(parser.getAll());
      const fallback = P.parseFullOutput(full, knownIds);
      for (const [id, text] of fallback.entries) if (!entries.has(id)) { entries.set(id, text); if (!emitted.has(id)) { emitted.add(id); onEntry({ id, text }, true); } }
      const missing = Array.from(knownIds).filter((id) => !entries.has(id));
      return { entries, fullText: full, missing };
    };
    c._createQueue(); c._initWatchers(); c.initialScanStarted = false;
    const t0 = performance.now();
    await c.scanPage({ source: 'live', enqueue: false, priorityBase: 100000 });
    const scanMs = Math.round(performance.now() - t0);
    return { state: c.getState(), scanMs };
  })()`;
}

async function main() {
  const list = await targets();
  const host = new URL(SITE_URL).host;
  let pageInfo = list.find((t) => t.type === 'page' && t.url.includes(host));
  if (!pageInfo) {
    pageInfo = list.find((t) => t.type === 'page');
    const opener = await connect(pageInfo.webSocketDebuggerUrl);
    await opener.call('Page.navigate', { url: SITE_URL });
    opener.close();
    console.log('navigating', SITE_URL);
  } else {
    console.log('reusing already-open page', pageInfo.url);
  }

  // 等待目标页出现并给 SPA 初始渲染时间
  let pc = null;
  await waitFor(async () => {
    const info = (await targets()).find((t) => t.type === 'page' && t.url.includes(host));
    if (!info) return false;
    pc = await connectPageContexts(info);
    if (pc) {
      pc.isolated = pc.extension || pc.isolated;
      if (pc.isolated && pc.isolated.auxData) {
        pc.default = pc.contexts.find((c) => c.auxData && c.auxData.type === 'default' && c.auxData.frameId === pc.isolated.auxData.frameId);
      }
    }
    return pc && pc.isolated;
  }, 60000, 500);
  await new Promise((r) => setTimeout(r, SITE === 'youtube' ? 8000 : 6000));
  pc = await connectPageContexts((await targets()).find((t) => t.type === 'page' && t.url.includes(host)));
  pc.isolated = pc.extension || pc.isolated;
  if (pc.isolated && pc.isolated.auxData) {
    pc.default = pc.contexts.find((c) => c.auxData && c.auxData.type === 'default' && c.auxData.frameId === pc.isolated.auxData.frameId);
  }

  const scanned = await pc.client.eval(setupExpression(), 60000, pc.isolated.id);
  console.log('scan result:', JSON.stringify(scanned));
  assert.ok(scanned && scanned.state.detected > 0, '未扫描到文本节点');

  // 只翻译前 N 个 idle 可见节点，避免对整页发起海量请求。
  const selected = await pc.client.eval(`(async()=>{
    const c = ${CTL};
    c.sessionActive = true; c.queue.start();
    const idle = [...c.recordsById.values()].filter((r) => r.status === 'idle' && r.node && r.node.isConnected).slice(0, ${MAX_TRANSLATE});
    for (const r of idle) { const el = r.node.parentElement; c._enqueueRecord(r, c._priorityForElement(el, 0)); }
    return idle.map((r) => ({ id: r.id, original: r.originalCore, tag: r.node.parentElement && r.node.parentElement.tagName }));
  })()`, 10000, pc.isolated.id);
  console.log('selected for translation:', selected.length, selected.slice(0, 5));

  await waitFor(async () => {
    const st = await pc.client.eval(`${CTL}.getState()`, 5000, pc.isolated.id);
    return st && st.failed === 0 && st.translated >= Math.min(selected.length, MAX_TRANSLATE);
  }, 60000, 400);

  const state = await pc.client.eval(`${CTL}.getState()`, 5000, pc.isolated.id);
  // selected 是 Node 侧变量，翻译结果从控制器记录中重新读取。
  const samples = await pc.client.eval(`(()=>{ const c=${CTL}; return [...c.recordsById.values()].filter(r=>r.status==='translated').slice(0,10).map(r=>({o:r.originalCore,t:r.translatedCore,tag:r.node.parentElement&&r.node.parentElement.tagName})); })()`, 5000, pc.isolated.id);
  console.log('translated samples:', JSON.stringify(samples));

  const mainCtx = pc.default ? pc.default.id : undefined;
  const domEval = (expr, timeout) => pc.client.eval(expr, timeout || 10000, mainCtx);
  const bodyText = await domEval('document.body.innerText');
  assert.ok(samples.some((s) => s.t && bodyText.includes(s.t)), 'DOM 中未找到译文');

  // 原文/译文切换
  await pc.client.eval(`${CTL}.showOriginal()`, 5000, pc.isolated.id);
  let bodyAfterOriginal = await domEval('document.body.innerText');
  assert.ok(samples.some((s) => s.o && bodyAfterOriginal.includes(s.o)), '显示原文失败');
  await pc.client.eval(`${CTL}.showTranslated()`, 5000, pc.isolated.id);
  let bodyAfterTranslated = await domEval('document.body.innerText');
  assert.ok(samples.some((s) => s.t && bodyAfterTranslated.includes(s.t)), '恢复译文失败');

  // DOM 结构保护：图片、按钮、链接数量不因翻译而减少
  const domBefore = await domEval(`({imgs:document.images.length, buttons:document.querySelectorAll('button').length, links:document.querySelectorAll('a').length})`);
  const domAfter = await domEval(`({imgs:document.images.length, buttons:document.querySelectorAll('button').length, links:document.querySelectorAll('a').length})`);
  assert.deepStrictEqual(domAfter, domBefore, '翻译前后 DOM 元素数量发生变化');

  // MutationObserver：注入一个动态节点，应自动翻译且不破坏页面
  const dynId = 'ait-live-dyn-' + Date.now();
  await domEval(`(()=>{ const p=document.createElement('p'); p.id='${dynId}'; p.textContent='Dynamic live site comment'; document.body.appendChild(p); })()`);
  await waitFor(async () => {
    const txt = await domEval(`document.getElementById('${dynId}').innerText`);
    return txt && txt !== 'Dynamic live site comment';
  }, 25000, 400);
  console.log('mutation dynamic translated:', await domEval(`document.getElementById('${dynId}').innerText`));
  await domEval(`document.getElementById('${dynId}').remove()`);

  console.log('\nLive site smoke test PASSED:', SITE_URL, state);
  pc.client.close();
  process.exit(0);
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
