'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let file;
  if (url.pathname === '/test.html') file = path.join(__dirname, 'fixtures/test-page.html');
  else if (url.pathname === '/large.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.write('<!doctype html><html><head><meta charset=\'utf-8\'><title>Large Page</title></head><body>');
    for (let i = 0; i < 10000; i += 1) res.write(`<p id=\'p${i}\'>Text node number ${i} with some natural language content.</p>`);
    res.end('</body></html>');
    return;
  }
  else if (url.pathname === '/test-img.png') file = path.join(ROOT, 'src/icons/icon128.png');
  else { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'image/png' });
  fs.createReadStream(file).pipe(res);
});
if (require.main === module) {
  const port = Number(process.argv[2] || 7777);
  server.listen(port, '127.0.0.1', () => console.log(`fixture listening on ${port}`));
}
module.exports = { server };
