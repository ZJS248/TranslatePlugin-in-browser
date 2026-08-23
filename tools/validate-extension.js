'use strict';
/* 加载前静态校验：manifest、引用文件、HTML 资源。 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

function fail(msg) {
  console.error('FAIL:', msg);
  process.exitCode = 1;
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

function exists(rel) {
  if (!rel) return false;
  return fs.existsSync(path.join(ROOT, rel));
}

// 基本信息
if (manifest.manifest_version !== 3) fail('manifest_version 必须为 3');
if (!manifest.background || !manifest.background.service_worker) fail('缺少 background.service_worker');
if (!exists(manifest.background.service_worker)) fail(`background 文件不存在: ${manifest.background.service_worker}`);
if (manifest.background.type === 'module') fail('本扩展使用经典 worker + 预打包脚本，不应声明 module');
for (const icon of Object.values(manifest.icons || {})) {
  if (!exists(icon)) fail(`图标不存在: ${icon}`);
}
if (!Array.isArray(manifest.content_scripts)) fail('缺少 content_scripts');
for (const cs of manifest.content_scripts || []) {
  for (const js of cs.js || []) {
    if (!exists(js)) fail(`content script 不存在: ${js}`);
  }
}
if (!exists(manifest.action && manifest.action.default_popup)) fail('popup 不存在');
if (!exists(manifest.options_page)) fail('options 不存在');

// HTML 引用的本地资源
const HTML_FILES = ['src/popup/popup.html', 'src/options/options.html', 'src/ocr/ocr.html'];
for (const htmlRel of HTML_FILES) {
  const html = fs.readFileSync(path.join(ROOT, htmlRel), 'utf8');
  const dir = path.dirname(htmlRel);
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^https?:|^data:|^#/.test(u));
  for (const ref of refs) {
    const p = path.posix.normalize(path.posix.join(dir, ref));
    if (!exists(p)) fail(`${htmlRel} 引用的资源不存在: ${ref}`);
  }
}

// dist/background.js 是否包含最新模块（简单校验末尾与模块标志）
const dist = fs.readFileSync(path.join(ROOT, 'dist/background.js'), 'utf8');
for (const marker of ['AITranslatorExt', 'contextMenus', 'ocrService', 'messageRouter', 'cacheStore']) {
  if (!dist.includes(marker)) fail(`dist/background.js 缺少 ${marker}`);
}

console.log('extension static validation ok');
