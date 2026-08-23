'use strict';
/* 本地 OpenAI-compatible mock，供浏览器/自动化测试使用。 */
const http = require('http');

const stats = { chat: 0, stream: 0, ocr: 0, errors: 0, lastBody: null, bodies: [] };

const DICT = new Map([
  ['Hello world', '你好，世界'],
  ['Hello World', '你好，世界'],
  ['This is a test', '这是一个测试'],
  ['Visible title', '可见标题'],
  ['Hidden comment', '隐藏评论'],
  ['Dynamic comment one', '动态评论一'],
  ['Dynamic comment two', '动态评论二'],
  ['YouTube comment sample', 'YouTube 评论示例'],
  ['This is a product title', '这是一个商品标题'],
  ['Buy now', '立即购买']
]);

function translate(text) {
  const t = String(text || '').trim();
  if (DICT.has(t)) return DICT.get(t);
  if (/^[\u3400-\u9fff]+$/.test(t)) return t;
  return `【译】${t}`;
}

function extractItems(body) {
  const items = [];
  if (!body || !body.messages) return items;
  for (const msg of body.messages) {
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
    for (const line of String(content).split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith('{')) continue;
      try {
        const obj = JSON.parse(s);
        if (obj && obj.id && typeof obj.text === 'string') items.push(obj);
      } catch (e) { /* ignore */ }
    }
  }
  return items;
}

function hasImage(body) {
  return JSON.stringify(body.messages || []).includes('image_url');
}

function jsonl(items) {
  return items.map((it) => JSON.stringify({ id: it.id, text: translate(it.text) })).join('\n');
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204); res.end(); return;
  }
  if (req.url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats)); return;
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = null; }
      stats.chat += 1;
      stats.lastBody = body;
      stats.bodies.push(body);
      if (!body) {
        stats.errors += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad json' } })); return;
      }
      if (hasImage(body)) {
        stats.ocr += 1;
        const result = '【原文】\nHELLO WORLD\n\n【译文】\n你好，世界';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: result }, finish_reason: 'stop' }] }));
        return;
      }
      const items = extractItems(body);
      const text = jsonl(items);
      if (body.stream) {
        stats.stream += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        let i = 0;
        const timer = setInterval(() => {
          if (i >= items.length) {
            clearInterval(timer);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          // OpenAI-compatible SSE：delta.content 中是完整 JSONL 行。
          const content = JSON.stringify({ id: items[i].id, text: translate(items[i].text) }) + '\n';
          const line = JSON.stringify({ choices: [{ delta: { content } }] });
          // 在同一 SSE 事件内故意分成两个 TCP 写入，覆盖跨 chunk/截断行。
          res.write('data: ' + line.slice(0, Math.max(1, Math.floor(line.length / 2))));
          setTimeout(() => {
            res.write(line.slice(Math.max(1, Math.floor(line.length / 2))) + '\n\n');
          }, 5);
          i += 1;
        }, 40);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      }
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

if (require.main === module) {
  const port = Number(process.argv[2] || 11434);
  server.listen(port, '127.0.0.1', () => console.log(`mock openai listening on ${port}`));
}
module.exports = { server, stats };
