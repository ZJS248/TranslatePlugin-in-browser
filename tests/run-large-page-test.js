'use strict';
/* 10,000+ 文本节点性能测试：分片扫描、DOM 结构保护、批量翻译。 */
const assert = require('assert');
const { targets, connect, connectPageContexts, waitFor } = require('./cdp-helper');
const CTL = '__AI_TRANSLATOR_CONTROLLER__';
const URL = 'http://127.0.0.1:7777/large.html';
const SETTINGS = {
  targetLanguage: '简体中文', maxConcurrency: 2, maxTextLength: 6000, batchSize: 40,
  streaming: true, autoTranslateNew: false, autoTranslateDynamic: true, defaultView: 'translated',
  translateCode: false, translatePre: false, cacheEnabled: false, debug: false,
  model: 'mock-model', timeoutMs: 10000, baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '', temperature: 0.2, maxTokens: 2048, thinkingEnabled: false, thinkingParam: 'auto', systemPrompt: ''
};

function setupExpression() {
  return String.raw`(async()=>{
    const c = ${CTL};
    const S = AITranslatorExt.settings.sanitize(${JSON.stringify(SETTINGS)});
    c.publicSettings = S; AITranslatorExt.logger.setDebug(!!S.debug); c.viewMode = 'translated';
    c._send = async (m) => ({ ok: true, records: [], hasMore: false });
    c._runPortTranslation = async (task, signal, onEntry) => {
      const P = AITranslatorExt.outputParser; const knownIds = new Set(task.items.map((it) => it.id));
      const parser = new P.StreamingJsonlParser(knownIds); const emitted = new Set();
      const body = { model: S.model, messages: [{ role: 'system', content: 'Output JSON Lines only.' }, { role: 'user', content: AITranslatorExt.prompts.buildBatchUserPrompt(task.items, S.targetLanguage) }], stream: true };
      const res = await fetch(S.baseUrl + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = '', full = '';
      const processLine = (line) => {
        let payload = line.replace(/\r$/, ''); if (payload.startsWith('data:')) payload = payload.slice(5).trim();
        const t = payload.trim(); if (!t || t === '[DONE]') return;
        let json; try { json = JSON.parse(t); } catch (e) { return; }
        const delta = (json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content) || '';
        if (!delta) return; full += delta;
        parser.push(delta).forEach((e) => { if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, false); } });
      };
      while (true) { const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); let idx; while ((idx = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1); processLine(line); } }
      buffer += decoder.decode(); if (buffer.trim()) processLine(buffer);
      parser.finalize().forEach((e) => { if (!emitted.has(e.id)) { emitted.add(e.id); onEntry(e, true); } });
      const entries = new Map(parser.getAll()); const fallback = P.parseFullOutput(full, knownIds); for (const [id, text] of fallback.entries) if (!entries.has(id)) entries.set(id, text);
      return { entries, fullText: full, missing: Array.from(knownIds).filter((id) => !entries.has(id)) };
    };
    c._createQueue(); c._initWatchers(); c.initialScanStarted = false;
    const t0 = performance.now(); await c.scanPage({ source: 'large', enqueue: false, priorityBase: 100000 }); const scanMs = Math.round(performance.now() - t0);
    return { state: c.getState(), scanMs };
  })()`;
}

async function main() {
  const list = await targets();
  let info = list.find((t) => t.type === 'page');
  const opener = await connect(info.webSocketDebuggerUrl);
  await opener.call('Page.navigate', { url: URL });
  opener.close();
  await waitFor(async () => (await targets()).find((t) => t.type === 'page' && t.url.includes('/large.html')), 20000);
  info = (await targets()).find((t) => t.type === 'page' && t.url.includes('/large.html'));
  const pc = await connectPageContexts(info);
  pc.isolated = pc.extension || pc.isolated;
  if (pc.isolated && pc.isolated.auxData) pc.default = pc.contexts.find((c) => c.auxData && c.auxData.type === 'default' && c.auxData.frameId === pc.isolated.auxData.frameId);

  const result = await pc.client.eval(setupExpression(), 60000, pc.isolated.id);
  console.log('large scan:', JSON.stringify({ detected: result.state.detected, pending: result.state.pending, hidden: result.state.hidden, scanMs: result.scanMs }));
  assert.ok(result.state.detected >= 10000, '应检测到 10000 个文本节点');
  assert.ok(result.scanMs < 15000, '扫描时间过长: ' + result.scanMs + 'ms');

  const main = pc.default ? pc.default.id : undefined;
  const pBefore = await pc.client.eval(`document.querySelectorAll('p').length`, 5000, main);
  assert.strictEqual(pBefore, 10000);

  // 翻译前 200 个节点，验证批处理与并发限制
  await pc.client.eval(`(async()=>{ const c=${CTL}; c.sessionActive=true; c.queue.start(); const idle=[...c.recordsById.values()].filter(r=>r.status==='idle').slice(0,200); for(const r of idle){c._enqueueRecord(r, c._priorityForElement(r.node.parentElement,0));} })()`, 10000, pc.isolated.id);
  await waitFor(async () => { const st = await pc.client.eval(`${CTL}.getState()`, 5000, pc.isolated.id); return st && st.translated >= 200; }, 60000, 400);
  const st = await pc.client.eval(`${CTL}.getState()`, 5000, pc.isolated.id);
  const pAfter = await pc.client.eval(`document.querySelectorAll('p').length`, 5000, main);
  assert.strictEqual(pAfter, 10000, '翻译后 <p> 数量发生变化');
  assert.strictEqual(await pc.client.eval(`document.getElementById('p0').tagName`, 5000, main), 'P');
  console.log('large translation state:', { detected: st.detected, translated: st.translated, failed: st.failed, queueSize: st.queueSize });
  console.log('\nLarge page performance test passed');
  pc.client.close();
  process.exit(0);
}
main().catch((e) => { console.error(e.stack || e); process.exit(1); });
