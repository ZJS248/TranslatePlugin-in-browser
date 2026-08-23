'use strict';
/* Node 单元/集成测试：不依赖浏览器 DOM，验证共享模块、解析器、队列、流式 API 客户端。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

function loadModule(context, rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  vm.runInContext(code, context, { filename: rel });
}

function createContext() {
  const ctx = {
    console,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: globalThis.fetch,
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    Blob,
    performance,
    crypto: globalThis.crypto,
    MessageChannel
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return ctx;
}

function loadShared() {
  const ctx = createContext();
  loadModule(ctx, 'src/utils/hash.js');
  loadModule(ctx, 'src/utils/logger.js');
  loadModule(ctx, 'src/utils/dom-utils.js');
  loadModule(ctx, 'src/storage/defaults.js');
  loadModule(ctx, 'src/translation/prompts.js');
  loadModule(ctx, 'src/translation/output-parser.js');
  loadModule(ctx, 'src/translation/priority-queue.js');
  loadModule(ctx, 'src/translation/task-queue.js');
  loadModule(ctx, 'src/translation/api-client.js');
  return ctx;
}

async function testShared() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;

  // hash 确定性 + URL 规范化
  assert.strictEqual(A.hash.hashText('hello'), A.hash.hashText('hello'));
  assert.notStrictEqual(A.hash.hashText('hello'), A.hash.hashText('Hello'));
  const normalized = A.hash.normalizeUrl('https://example.com/path/?b=2&a=1&utm_source=x#section');
  assert.strictEqual(normalized, 'https://example.com/path/?a=1&b=2');
  assert.strictEqual(A.hash.domainOf('https://www.youtube.com/watch?v=x'), 'www.youtube.com');

  // 默认设置：内容脚本公开副本绝不能有 apiKey
  const s = A.settings.sanitize({ apiKey: 'secret', maxConcurrency: 99, maxTextLength: 10, temperature: 9 });
  assert.strictEqual(s.apiKey, 'secret');
  assert.strictEqual(s.maxConcurrency, 8);
  assert.strictEqual(s.maxTextLength, 200);
  assert.strictEqual(s.temperature, 2);
  const pub = A.settings.toPublicSettings(s);
  assert.ok(!('apiKey' in pub));
  assert.ok(!('baseUrl' in pub));

  // 目标语言过滤：目标中文时，纯中文/中文+符号节点跳过翻译，节省算力
  const nt = (text, tl) => A.dom.needsTranslation(text, tl || '简体中文');
  assert.strictEqual(nt('立即购买'), false);          // 纯中文
  assert.strictEqual(nt('价格：￥1,299（含税）'), false); // 中文+符号数字
  assert.strictEqual(nt('这是一个 API 调用'), false);   // 短缩写不算外文词
  assert.strictEqual(nt('说明：Click the button to continue'), true); // 含真实英文句子
  assert.strictEqual(nt('使用 OpenAI 接口'), true);     // 含 >=4 字母外文词
  assert.strictEqual(nt('https://example.com/page'), true); // 纯链接交给原判定
  assert.strictEqual(nt('Hello world', 'English'), true);   // 非中文目标不过滤
  // 关键回归：假名/谚文与汉字同属宽泛 CJK 区间，绝不能被当成"已是中文"过滤掉
  assert.strictEqual(nt('これはテストです', '简体中文'), true);       // 平假名
  assert.strictEqual(nt('作品の紹介ページです。', '简体中文'), true);  // 假名混汉字
  assert.strictEqual(nt('カタカナ', '简体中文'), true);                // 片假名
  assert.strictEqual(nt('안녕하세요', '简体中文'), true);              // 谚文
  // 目标不是中文时不过滤（日文目标下中文原文也照常翻译）
  assert.strictEqual(nt('立即购买', '日本語'), true);
  assert.strictEqual(nt('作品名', '简体中文'), false);   // 无假名的纯汉字串仍跳过（取舍：省算力）

  // Prompt 强制 JSONL 约束
  const sys = A.prompts.buildBatchSystemPrompt(s, '简体中文');
  assert.ok(sys.includes('JSON Lines'));
  assert.ok(sys.includes('"id"'));
  const user = A.prompts.buildBatchUserPrompt([{ id: 'n1', text: 'Hello\n"world"' }], '简体中文');
  assert.ok(user.includes('\\n'));
  assert.ok(user.includes('\\"'));

  // 输出解析：JSONL、数组、代码块、混杂对象、id 过滤
  const ids = new Set(['a', 'b', 'c']);
  let r = A.outputParser.parseFullOutput('{"id":"a","text":"你好"}\n{"id":"b","text":"世界"}', ids);
  assert.strictEqual(r.entries.get('a'), '你好');
  assert.strictEqual(r.missing.length, 1);

  r = A.outputParser.parseFullOutput('```json\n[{"id":"a","text":"x"},{"id":"b","text":"y"}]\n```', ids);
  assert.strictEqual(r.entries.size, 2);

  r = A.outputParser.parseFullOutput('前缀 {"id":"a","text":"ok"} 后缀\n{"id":"b","text":"ok2"}', ids);
  assert.strictEqual(r.entries.size, 2);

  r = A.outputParser.parseFullOutput('{"id":"evil","text":"ignored"}', ids);
  assert.strictEqual(r.entries.size, 0);

  // 流式 JSONL：UTF-8/截断行 + 不完整行的 partial 增量
  const parser = new A.outputParser.StreamingJsonlParser(['x']);
  assert.strictEqual(JSON.stringify(parser.push('{"id":"x",')), '[]'); // 还没有 text 键
  assert.strictEqual(
    JSON.stringify(parser.push('"text":"你')),
    JSON.stringify([{ id: 'x', text: '你', partial: true }])
  );
  const grown = parser.push('好');
  assert.strictEqual(grown.length, 1);
  assert.strictEqual(grown[0].partial, true);
  assert.strictEqual(grown[0].text, '你好');
  const completed = parser.push('"}\n');
  assert.strictEqual(JSON.stringify(completed), JSON.stringify([{ id: 'x', text: '你好' }]));
  assert.strictEqual(parser.finalize().length, 0); // 已完整，无需兜底
  // 不完整 JSON（无闭合引号）不能在 finalize 时乱输出
  const parserBad = new A.outputParser.StreamingJsonlParser(['z']);
  parserBad.push('{"id":"z","text":"半截');
  assert.strictEqual(parserBad.finalize().length, 0);
  // 尾逗号容错：数组元素逐行解析
  r = A.outputParser.parseFullOutput('[\n{"id":"a","text":"x",},\n{"id":"b","text":"y",}\n]', ids);
  assert.strictEqual(r.entries.size, 2);
  const parser2 = new A.outputParser.StreamingJsonlParser(['y']);
  assert.strictEqual(JSON.stringify(parser2.push('{"id":"y","text":"你好"}\n')), JSON.stringify([{ id: 'y', text: '你好' }]));

  // 优先队列
  const pq = new A.priority.PriorityQueue();
  pq.enqueue(10, 1, 'low');
  pq.enqueue(1, 2, 'high');
  pq.enqueue(1, 1, 'high-first');
  assert.strictEqual(pq.dequeue(), 'high-first');
  assert.strictEqual(pq.dequeue(), 'high');
  assert.strictEqual(pq.dequeue(), 'low');

  // 队列重试：首次失败，第二次成功；并发受限。
  let calls = 0;
  const attemptsByTask = new Map();
  let active = 0;
  let maxActive = 0;
  const queue = new A.translation.TranslationTaskQueue({
    concurrency: 2,
    maxRetries: 2,
    backoffBase: 5,
    executeTask: async (task) => {
      calls += 1;
      attemptsByTask.set(task.id, (attemptsByTask.get(task.id) || 0) + 1);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 12));
      if (task.id === 'fail-once' && attemptsByTask.get(task.id) === 1) {
        active -= 1;
        throw new Error('network');
      }
      active -= 1;
      return { missing: [] };
    }
  });
  const done = [];
  queue.onTaskDone = (task) => done.push(task.id);
  queue.start();
  queue.enqueue({ id: 'fail-once', items: [] });
  queue.enqueue({ id: 'ok1', items: [] });
  queue.enqueue({ id: 'ok2', items: [] });
  queue.enqueue({ id: 'ok3', items: [] });
  await new Promise((r) => setTimeout(r, 120));
  await queue.stop();
  assert.ok(done.includes('fail-once'));
  assert.strictEqual(calls, 5); // fail-once twice + 3
  assert.ok(maxActive <= 2);

  // API 客户端：关闭 thinking 时必须向"默认思考"的模型显式发送关闭信号
  const body1 = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'qwen3.5:9b', thinkingEnabled: false, apiKey: '' }), [], { stream: false });
  assert.strictEqual(body1.body.enable_thinking, false); // qwen 系列：显式关
  assert.ok(!('thinking' in body1.body));
  assert.ok(!('reasoning_effort' in body1.body));
  assert.strictEqual(body1.body.max_tokens, 4096);
  const bodyGlmOff = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'glm-4.6', thinkingEnabled: false }), [], {});
  assert.strictEqual(JSON.stringify(bodyGlmOff.body.thinking), '{"type":"disabled"}'); // glm 系列：显式关
  const bodyUnknown = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'some-model', thinkingEnabled: false }), [], {});
  assert.ok(!('enable_thinking' in bodyUnknown.body)); // 未知模型保持不发，避免 400
  const body2 = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'qwen3.5:9b', thinkingEnabled: true, thinkingParam: 'enable_thinking' }), [], { stream: true });
  assert.strictEqual(body2.body.enable_thinking, true);
  // chat_template_kwargs 格式（vLLM / llama.cpp server）：开/关都要显式声明
  const bodyCtkOff = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'gemma-4-12b-uncensored', thinkingEnabled: false, thinkingParam: 'chat_template_kwargs' }), [], { stream: true });
  assert.strictEqual(JSON.stringify(bodyCtkOff.body.chat_template_kwargs), '{"enable_thinking":false}');
  console.log('  shared modules ok');
}

async function testApiStreaming() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;
  let receivedBody = null;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.strictEqual(receivedBody.stream, true);

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const line1 = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    const line2 = Buffer.from('data: {"choices":[{"delta":{"content":"世界"}}]}\n\ndata: [DONE]\n\n');
    // 故意把“好”的 UTF-8 字节拆到两个网络 chunk。
    res.write(line1.subarray(0, line1.length - 4));
    await new Promise((r) => setTimeout(r, 10));
    res.write(line1.subarray(line1.length - 4));
    res.write(line2);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const settings = A.settings.sanitize({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'test',
    apiKey: '',
    streaming: true,
    timeoutMs: 5000
  });
  const deltas = [];
  const result = await A.apiClient.requestChatCompletion(settings, null, {
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: (d) => deltas.push(d)
  });
  assert.strictEqual(result.fullText, '你好世界');
  assert.strictEqual(JSON.stringify(deltas), JSON.stringify(['你好', '世界']));
  assert.strictEqual(receivedBody.model, 'test');
  assert.ok(!('Authorization' in receivedBody));
  server.close();
  console.log('  streaming SSE + split UTF-8 ok');
}

async function testApiErrors() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const settings = A.settings.sanitize({ baseUrl: `http://127.0.0.1:${port}/v1`, streaming: false, timeoutMs: 5000 });
  let threw = null;
  try {
    await A.apiClient.requestChatCompletion(settings, null, { messages: [{ role: 'user', content: 'x' }] });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw);
  assert.ok(threw.message.includes('401'));
  assert.ok(threw.message.includes('Invalid API key'));
  assert.strictEqual(threw.code, 'AUTH_ERROR');
  server.close();

  const timeout = http.createServer(() => { /* never respond */ });
  await new Promise((r) => timeout.listen(0, '127.0.0.1', r));
  const tport = timeout.address().port;
  const externalAbort = new AbortController();
  setTimeout(() => externalAbort.abort(), 80);
  let timeoutErr = null;
  try {
    await A.apiClient.requestChatCompletion(
      A.settings.sanitize({ baseUrl: `http://127.0.0.1:${tport}/v1`, streaming: true, timeoutMs: 5000 }),
      null,
      { messages: [{ role: 'user', content: 'x' }], signal: externalAbort.signal }
    );
  } catch (err) {
    timeoutErr = err;
  }
  assert.ok(timeoutErr);
  assert.ok(timeoutErr.message.includes('超时') || timeoutErr.code === 'TIMEOUT');
  timeout.close();
  console.log('  API errors (auth/timeout) ok');
}

(async () => {
  await testShared();
  await testApiStreaming();
  await testApiErrors();
  console.log('\nAll unit tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
