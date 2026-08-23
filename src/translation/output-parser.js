/**
 * JSONL / JSON 输出解析器。
 * 流式增量解析完整行；最终兜底解析整个输出，支持：
 * - {"id":"x","text":"y"}
 * - ```json ... ```
 * - JSON 数组 [{...}, {...}]
 * - 文本中混杂多个 JSON 对象
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  function stripFences(text) {
    let t = String(text || '').trim();
    t = t.replace(/^```(?:json|jsonl)?\s*/i, '').replace(/\s*```$/i, '');
    return t.trim();
  }

  /**
   * 从一个字符串中提取第一个平衡 JSON 对象或数组。
   * 扫描时考虑双引号内的转义，不做完整 JSON 解析，因此可容忍对象前后有自然语言。
   */
  function extractBalancedJson(input, startFrom) {
    const s = String(input || '');
    let start = startFrom || 0;
    while (start < s.length) {
      const ch = s[start];
      if (ch === '{' || ch === '[') {
        const stack = [];
        let inString = false;
        let escaped = false;
        for (let i = start; i < s.length; i += 1) {
          const c = s[i];
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (c === '\\') {
              escaped = true;
            } else if (c === '"') {
              inString = false;
            }
            continue;
          }
          if (c === '"') {
            inString = true;
          } else if (c === '{' || c === '[') {
            stack.push(c);
          } else if (c === '}' || c === ']') {
            if (!stack.length) break;
            const open = stack.pop();
            if ((open === '{' && c !== '}') || (open === '[' && c !== ']')) return null;
            if (!stack.length) {
              return { raw: s.slice(start, i + 1), end: i + 1 };
            }
          }
        }
        return null;
      }
      start += 1;
    }
    return null;
  }

  /**
   * 引号感知地移除 } / ] 前的尾逗号（模型经常输出 {"a":1,} 这种带尾逗号的 JSON）。
   */
  function stripTrailingCommas(text) {
    const s = String(text || '');
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < s.length; i += 1) {
      const c = s[i];
      if (inString) {
        out += c;
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
        out += c;
        continue;
      }
      if (c === ',') {
        let j = i + 1;
        while (j < s.length && /\s/.test(s[j])) j += 1;
        if (s[j] === '}' || s[j] === ']') continue; // 跳过尾逗号
      }
      out += c;
    }
    return out;
  }

  function tryParseJsonObject(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') return v;
    } catch (e) {
      // fall through
    }
    const extracted = extractBalancedJson(t);
    if (!extracted) return null;
    try {
      const v = JSON.parse(extracted.raw);
      if (v && typeof v === 'object') return v;
    } catch (e) {
      try {
        const v = JSON.parse(stripTrailingCommas(extracted.raw));
        if (v && typeof v === 'object') return v;
      } catch (e2) { /* ignore */ }
      return null;
    }
    return null;
  }

  /** 解码一个尚未闭合的 JSON 字符串字面量（从开头到当前位置），支持常见转义与完整的 \uXXXX。 */
  function decodePartialJsonString(rawBody) {
    let out = '';
    let i = 0;
    while (i < rawBody.length) {
      const c = rawBody[i];
      if (c === '"') break; // 字符串在此处闭合（不应发生：调用方保证未闭合）
      if (c !== '\\') {
        out += c;
        i += 1;
        continue;
      }
      const next = rawBody[i + 1];
      if (next === undefined) break;
      if (next === 'u') {
        const hex = rawBody.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else {
          break; // \u 序列不完整，等待更多数据
        }
        continue;
      }
      const map = { '"': '"', '\\': '\\', '/': '/', 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t' };
      if (next in map) {
        out += map[next];
        i += 2;
      } else {
        out += next; // 未识别转义，原样保留
        i += 2;
      }
    }
    return sanitizeText(out);
  }

  /**
   * 从一段"尚未完成"的输出尾部提取正在生成的 {id, text} 条目。
   * 兼容 JSONL 行、JSON 数组元素（自动定位第一个 '{'）。
   * @returns {{id:string,text:string,partial:boolean}|null}
   */
  function parsePartialEntry(bufferText) {
    let s = String(bufferText || '');
    const brace = s.indexOf('{');
    if (brace < 0) return null;
    s = s.slice(brace);
    if (s.length < 8) return null;

    // 提取 id（id 键必须已完整出现）
    const idMatch = s.match(/"(?:id|node_id)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (!idMatch) return null;
    let id = idMatch[1];
    try { id = JSON.parse('"' + id + '"'); } catch (e) { /* keep raw */ }
    if (!id) return null;

    // 提取正在增长的 text / translation 值
    const textMatch = s.match(/"(?:text|translation)"\s*:\s*"/);
    if (!textMatch) return null;
    const body = s.slice(textMatch.index + textMatch[0].length);
    // 找到未转义的闭合引号 => 其实已是完整字符串，交给完整行逻辑处理
    let closedAt = -1;
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] === '\\') { i += 1; continue; }
      if (body[i] === '"') { closedAt = i; break; }
    }
    if (closedAt >= 0) return null;
    const text = decodePartialJsonString(body);
    if (!text || !text.trim()) return null;
    return { id, text, partial: true };
  }

  function sanitizeText(value) {
    if (typeof value !== 'string') return null;
    // 文本通过 node.nodeValue 写入，不存在 HTML 注入。仅去掉首尾多余控制字符。
    return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  }

  function objectToEntry(obj, knownIds) {
    if (!obj || typeof obj !== 'object') return null;
    const id = obj.id !== undefined ? String(obj.id) : (obj.node_id !== undefined ? String(obj.node_id) : '');
    if (!id) return null;
    const text = sanitizeText(obj.text !== undefined ? obj.text : obj.translation);
    if (text === null) return null;
    if (knownIds && !knownIds.has(id)) return null;
    return { id, text };
  }

  /**
   * 解析任意完整输出，返回 Map(id -> text) 与缺失 id 列表。
   * 支持对象、数组、JSONL、代码块和多个混杂对象。
   */
  function parseFullOutput(output, knownIds) {
    const result = new Map();
    const raw = stripFences(output);
    if (!raw) return { entries: result, missing: [...(knownIds || [])] };

    const direct = tryParseJsonObject(raw);
    if (direct) {
      if (Array.isArray(direct)) {
        for (const item of direct) {
          const e = objectToEntry(item, knownIds);
          if (e && !result.has(e.id)) result.set(e.id, e.text);
        }
      } else {
        const e = objectToEntry(direct, knownIds);
        if (e) result.set(e.id, e.text);
      }
    }

    // 逐行 JSONL
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const obj = tryParseJsonObject(trimmed);
      if (!obj) continue;
      if (Array.isArray(obj)) {
        for (const item of obj) {
          const e = objectToEntry(item, knownIds);
          if (e && !result.has(e.id)) result.set(e.id, e.text);
        }
      } else {
        const e = objectToEntry(obj, knownIds);
        if (e && !result.has(e.id)) result.set(e.id, e.text);
      }
    }

    // 最后扫描混杂在自然语言中的对象。
    let cursor = 0;
    let guard = 0;
    while (guard < 5000) {
      guard += 1;
      const extracted = extractBalancedJson(raw, cursor);
      if (!extracted) break;
      const obj = tryParseJsonObject(extracted.raw);
      if (obj) {
        const list = Array.isArray(obj) ? obj : [obj];
        for (const item of list) {
          const e = objectToEntry(item, knownIds);
          if (e && !result.has(e.id)) result.set(e.id, e.text);
        }
      }
      if (extracted.end <= cursor) break;
      cursor = extracted.end;
    }

    const known = knownIds ? Array.from(knownIds) : [];
    return { entries: result, missing: known.filter((id) => !result.has(id)) };
  }

  /**
   * 流式 JSONL 增量解析器。
   */
  class StreamingJsonlParser {
    constructor(knownIds) {
      this.knownIds = new Set(knownIds || []);
      this.buffer = '';
      this.entries = new Map();
      this.emitted = new Set();
      this.partialText = new Map(); // id -> 上次发出的 partial 长度
    }

    /**
     * @returns {Array<{id:string,text:string,partial?:boolean}>}
     *   完整条目（每 id 只发一次）+ 当前不完整行的增量 partial 条目（可重复发）。
     */
    push(chunk) {
      const emitted = [];
      this.buffer += String(chunk || '');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() || '';
      for (const line of lines) {
        const entries = this._parseLine(line);
        for (const e of entries) emitted.push(e);
      }
      // 不完整尾部：发出正在生成的部分译文（真正的逐字流式）。
      const partial = parsePartialEntry(this.buffer);
      if (partial && !this.emitted.has(partial.id)
        && (!this.knownIds.size || this.knownIds.has(partial.id))) {
        const prevLen = this.partialText.get(partial.id) || 0;
        if (partial.text.length > prevLen) {
          this.partialText.set(partial.id, partial.text.length);
          emitted.push(partial);
        }
      }
      return emitted;
    }

    /**
     * 流结束：尝试解析不完整最后一行。
     */
    finalize() {
      const emitted = [];
      if (this.buffer.trim()) {
        const entries = this._parseLine(this.buffer);
        for (const e of entries) emitted.push(e);
        this.buffer = '';
      }
      return emitted;
    }

    _parseLine(line) {
      const emitted = [];
      const trimmed = line.trim();
      if (!trimmed) return emitted;
      const obj = tryParseJsonObject(trimmed);
      if (!obj) return emitted;
      const list = Array.isArray(obj) ? obj : [obj];
      for (const item of list) {
        const e = objectToEntry(item, this.knownIds);
        if (!e) continue;
        // 同一 id 若模型重复输出，只采用第一个完整行结果。
        if (this.emitted.has(e.id)) continue;
        this.emitted.add(e.id);
        this.entries.set(e.id, e.text);
        emitted.push(e);
      }
      return emitted;
    }

    getMissing() {
      return Array.from(this.knownIds).filter((id) => !this.entries.has(id));
    }

    getAll() {
      return new Map(this.entries);
    }
  }

  NS.outputParser = {
    StreamingJsonlParser,
    parseFullOutput,
    tryParseJsonObject,
    parsePartialEntry,
    sanitizeText
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
