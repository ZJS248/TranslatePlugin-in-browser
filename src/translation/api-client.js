/**
 * OpenAI-compatible Chat Completions API 客户端（仅在 background 运行，持有 API Key）。
 *
 * 特点：
 * - 动态生成请求体，不向未知模型强制塞 reasoning 参数
 * - SSE 增量解析：UTF-8 跨 chunk、不完整行缓存、[DONE]
 * - 非流式与流式（无 SSE content-type 时自动降级）
 * - 统一可读错误（HTTP 4xx/5xx / timeout / JSON 失败 / 中断）
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const settingsLib = NS.settings;

  class ApiError extends Error {
    constructor(message, options) {
      super(message);
      this.name = 'ApiError';
      options = options || {};
      this.code = options.code || 'API_ERROR';
      this.status = options.status || 0;
      this.detail = options.detail || '';
      this.requestUrl = options.requestUrl || '';
    }
  }

  function normalizeBaseUrl(baseUrl) {
    return settingsLib.normalizeBaseUrl(baseUrl);
  }

  function endpointFor(baseUrl) {
    const base = normalizeBaseUrl(baseUrl);
    if (/\/chat\/completions$/i.test(base)) return base;
    return base + '/chat/completions';
  }

  function isReasoningModelName(model) {
    const m = String(model || '').toLowerCase();
    return /(^|[^a-z0-9])(o1|o3|o4|gpt-5|gpt-oss|reasoning|reasoner)([^a-z0-9]|$)/i.test(m);
  }

  function resolveThinking(settings) {
    const s = settingsLib.sanitize(settings || {});
    let param = s.thinkingParam;
    if (param === 'auto') {
      const m = s.model.toLowerCase();
      if (/(^|[^a-z0-9])(o1|o3|o4|gpt-5)([^a-z0-9]|$)/i.test(m)) param = 'reasoning_effort';
      else if (/qwen|qwq/i.test(m)) param = 'enable_thinking';
      else if (/glm|kimi|thinking|reasoner|deepseek-r1/i.test(m)) param = 'thinking';
      else param = 'none'; // 未知模型不发送任何 thinking 参数，避免 400。用户可在设置中显式选择格式。
    }
    // enabled=false 时同样保留 param：向默认开启思考的模型（Qwen3/GLM 等）
    // 显式发送"关闭"信号，而不是什么都不发。
    return { enabled: !!(s.thinkingEnabled && param !== 'none'), param, model: s.model };
  }

  function buildMessages(settings, userContent) {
    const messages = [];
    const system = String(settings.systemPrompt || '').trim();
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: userContent });
    return messages;
  }

  /**
   * 动态生成 Chat Completions 请求体。
   * options: {stream, maxTokens, forceSystem?, messages?, temperatureDisable?}
   */
  function buildRequestBody(settings, messages, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const thinking = resolveThinking(s);
    const body = {
      model: options.model || s.model,
      messages
    };

    if (options.stream !== undefined) body.stream = !!options.stream;
    else body.stream = !!s.streaming;

    const reasoningStyle = thinking.param === 'reasoning_effort' && isReasoningModelName(thinking.model);
    if (!options.omitTemperature && !reasoningStyle) {
      body.temperature = s.temperature;
    }

    const maxTokens = Math.round(Number(options.maxTokens !== undefined ? options.maxTokens : s.maxTokens) || 0);
    const useCompletionTokens = reasoningStyle;
    if (useCompletionTokens) {
      body.max_completion_tokens = maxTokens;
    } else {
      body.max_tokens = maxTokens;
    }

    // 无论开启还是关闭，都按所选格式显式声明 thinking 状态：
    // - 关闭时不发参数会导致 Qwen3/GLM-4.x 等"默认思考"的模型照常输出思维链。
    if (thinking.param === 'reasoning_effort' && reasoningStyle) {
      if (thinking.enabled) {
        body.reasoning_effort = 'medium';
      } else {
        const m = String(thinking.model || '').toLowerCase();
        body.reasoning_effort = /gpt-5/i.test(m) ? 'minimal' : 'low';
      }
    } else if (thinking.param === 'enable_thinking') {
      body.enable_thinking = thinking.enabled;
    } else if (thinking.param === 'thinking') {
      body.thinking = { type: thinking.enabled ? 'enabled' : 'disabled' };
    } else if (thinking.param === 'chat_template_kwargs') {
      // vLLM / llama.cpp server 等本地推理服务通用的模板变量格式。
      body.chat_template_kwargs = { enable_thinking: thinking.enabled };
    }
    return { body, endpoint: endpointFor(s.baseUrl), settings: s };
  }

  function headersFor(settings) {
    const h = { 'Content-Type': 'application/json' };
    if (settings.apiKey) h['Authorization'] = `Bearer ${settings.apiKey}`;
    return h;
  }

  async function readErrorResponse(res) {
    let text = '';
    let detail = '';
    try {
      text = await res.text();
      detail = text.slice(0, 1200);
      try {
        const json = JSON.parse(text);
        const e = json.error || json;
        detail = (e && (e.message || e.msg || e.error)) || JSON.stringify(e).slice(0, 1200);
      } catch (e) { /* not json */ }
    } catch (e) { /* ignore */ }
    return detail || `HTTP ${res.status} ${res.statusText}`;
  }

  function httpError(res, detail, url) {
    const msg = `API 请求失败（HTTP ${res.status}）\n${detail}`;
    return new ApiError(msg, {
      code: res.status === 401 || res.status === 403 ? 'AUTH_ERROR' : res.status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR',
      status: res.status,
      detail,
      requestUrl: url
    });
  }

  function createController(signal, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(5000, timeoutMs || 120000));
    let externalHandler = null;
    if (signal) {
      externalHandler = () => controller.abort(signal.reason);
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', externalHandler);
    }
    return {
      controller,
      cleanup() {
        clearTimeout(timer);
        if (signal && externalHandler) signal.removeEventListener('abort', externalHandler);
      }
    };
  }

  function extractDeltaContent(json) {
    if (!json || typeof json !== 'object') return '';
    const choices = Array.isArray(json.choices) ? json.choices : [];
    if (!choices.length) {
      if (typeof json.response === 'string') return json.response;
      if (typeof json.output_text === 'string') return json.output_text;
      return '';
    }
    const c = choices[0];
    if (c.delta) {
      if (typeof c.delta.content === 'string') return c.delta.content;
      if (typeof c.delta.text === 'string') return c.delta.text;
      if (c.delta.message && typeof c.delta.message.content === 'string') return c.delta.message.content;
    }
    if (c.message) {
      if (typeof c.message.content === 'string') return c.message.content;
      if (Array.isArray(c.message.content)) {
        return c.message.content.map((p) => (p && p.text) ? p.text : '').join('');
      }
    }
    if (typeof c.text === 'string') return c.text;
    return '';
  }

  /** 提取思维链增量（reasoning_content / reasoning）。译文正文不包含这部分。 */
  function extractReasoningDelta(json) {
    if (!json || typeof json !== 'object') return '';
    const choices = Array.isArray(json.choices) ? json.choices : [];
    if (!choices.length) return '';
    const d = choices[0].delta || choices[0].message || {};
    if (typeof d.reasoning_content === 'string') return d.reasoning_content;
    if (typeof d.reasoning === 'string') return d.reasoning;
    return '';
  }

  async function fetchJson(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) throw httpError(res, await readErrorResponse(res), url);
    try {
      return await res.json();
    } catch (err) {
      throw new ApiError(`API 返回了无法解析的 JSON：${err.message || err}`, { code: 'BAD_JSON', requestUrl: url });
    }
  }

  /**
   * 核心请求。onDelta 会在每个 SSE 增量解析后同步调用。
   */
  async function requestChatCompletion(settings, userContent, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const messages = options.messages || buildMessages(s, userContent);
    const { body, endpoint } = buildRequestBody(s, messages, {
      stream: options.stream !== undefined ? options.stream : s.streaming,
      maxTokens: options.maxTokens,
      omitTemperature: options.omitTemperature,
      model: options.model
    });
    const timeoutMs = Number(options.timeoutMs || s.timeoutMs) || 120000;
    const { controller, cleanup } = createController(options.signal, timeoutMs);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: headersFor(s),
        body: JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store'
      });

      if (!res.ok) {
        const detail = await readErrorResponse(res);
        throw httpError(res, detail, endpoint);
      }

      if (!body.stream) {
        let data;
        try {
          data = await res.json();
        } catch (err) {
          throw new ApiError(`API 返回了无法解析的 JSON：${err.message || err}`, { code: 'BAD_JSON', requestUrl: endpoint });
        }
        if (data && data.error) {
          const e = data.error;
          throw new ApiError(String(e.message || e.msg || JSON.stringify(e)), {
            code: 'API_ERROR', status: 0, detail: JSON.stringify(e).slice(0, 1200), requestUrl: endpoint
          });
        }
        const text = extractDeltaContent(data);
        if (!text) {
          throw new ApiError('API 响应中未找到 choices[0].message.content（模型可能未返回文本）', {
            code: 'EMPTY_RESPONSE', detail: JSON.stringify(data).slice(0, 800), requestUrl: endpoint
          });
        }
        return { fullText: text, raw: data };
      }

      // ---- 流式读取。无论 content-type 是否严格 SSE，都按行解析 data: / 裸 JSON。 ----
      if (!res.body || !res.body.getReader) {
        // 某些实现虽然请求了 stream 但返回普通 JSON。
        const data = await res.json();
        const text = extractDeltaContent(data);
        if (!text) throw new ApiError('流式 API 未返回可读取内容', { code: 'EMPTY_RESPONSE', requestUrl: endpoint });
        return { fullText: text, raw: data };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let rawText = '';
      let fullText = '';
      let sawAny = false;
      let reasoningChars = 0;

      const processLine = (line) => {
        let l = line.replace(/\r$/, '');
        if (!l.trim() || l.trimStart().startsWith(':')) return;
        let payload = l;
        if (/^data:\s*/i.test(l)) payload = l.replace(/^data:\s*/i, '');
        const trimmed = payload.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let json = null;
        try {
          json = JSON.parse(trimmed);
        } catch (e) {
          // 某些服务端会输出 "data: {...}" 以外的日志文本，忽略单行。
          return;
        }
        sawAny = true;
        const rdelta = extractReasoningDelta(json);
        if (rdelta && options.onReasoning) {
          reasoningChars += rdelta.length;
          try { options.onReasoning(rdelta, reasoningChars); } catch (e) { /* 回调异常不应中断请求 */ }
        }
        const delta = extractDeltaContent(json);
        if (delta) {
          fullText += delta;
          if (options.onDelta) {
            try { options.onDelta(delta, fullText); } catch (e) { /* 回调异常不应中断请求 */ }
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        rawText += decoded;
        buffer += decoded;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          processLine(line);
        }
      }
      const tail = decoder.decode();
      rawText += tail;
      buffer += tail;
      if (buffer.trim()) processLine(buffer);

      // 某些兼容服务虽然返回 stream:true，但实际响应为单个 JSON（可能带缩进）。
      if (!fullText && rawText.trim()) {
        try {
          const data = JSON.parse(rawText.trim());
          const text = extractDeltaContent(data);
          if (text) {
            fullText = text;
            if (options.onDelta) {
              try { options.onDelta(text, fullText); } catch (e) { /* ignore */ }
            }
          }
        } catch (e) { /* ignore */ }
      }

      if (!fullText && !sawAny) {
        throw new ApiError('流式 API 未返回任何可解析的 SSE 数据', { code: 'EMPTY_STREAM', requestUrl: endpoint });
      }
      return { fullText, raw: null };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && err.name === 'AbortError') {
        throw new ApiError(`请求超时或已中止（${Math.round(timeoutMs / 1000)}s）`, {
          code: 'TIMEOUT', timeoutMs, requestUrl: endpoint
        });
      }
      if (err && err.name === 'TypeError' && /fetch|network|Failed to fetch/i.test(String(err.message || err))) {
        throw new ApiError(`无法连接到 API：${endpoint}\n请检查 Base URL、服务是否启动、防火墙/证书设置。`, {
          code: 'NETWORK_ERROR', detail: String(err.message || err), requestUrl: endpoint
        });
      }
      throw new ApiError(err && err.message ? err.message : String(err), {
        code: 'API_ERROR', requestUrl: endpoint
      });
    } finally {
      cleanup();
    }
  }

  async function testConnection(settings) {
    const started = Date.now();
    const s = settingsLib.sanitize(settings || {});
    const messages = [
      { role: 'system', content: 'You are a translation API connection test. Reply with exactly: OK' },
      { role: 'user', content: 'Reply with exactly: OK' }
    ];
    const result = await requestChatCompletion(s, null, {
      messages,
      stream: false,
      maxTokens: 16,
      timeoutMs: Math.min(s.timeoutMs, 30000)
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      sample: (result.fullText || '').slice(0, 200)
    };
  }

  /**
   * 多模态 OCR 翻译（OpenAI image_url 格式）。options.signal 用于取消。
   */
  async function ocrTranslateImage(settings, imageDataUrl, targetLanguage, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const model = s.visionModel || s.model;
    const system = NS.prompts.buildImageOcrSystemPrompt(s, targetLanguage);
    // showOriginal=false: 只要译文，模型输出量减半，等待时间更短
    const userText = NS.prompts.buildImageOcrUserPrompt(targetLanguage, options.showOriginal);
    const messages = [
      { role: 'system', content: system },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } }
        ]
      }
    ];
    // 流式：把模型的增量输出（含 reasoning）实时回调出去，供 OCR 弹窗展示，
    // 避免"模型在输出但用户在等无响应的请求"的观感问题。
    const streaming = !!(options.stream || options.onDelta || options.onReasoning);
    const result = await requestChatCompletion(s, null, {
      messages,
      model,
      stream: streaming,
      maxTokens: Math.max(1024, Math.min(8000, s.maxTokens * 2)),
      timeoutMs: s.timeoutMs,
      signal: options.signal,
      onDelta: options.onDelta,
      onReasoning: options.onReasoning
    });
    return {
      ok: true,
      model,
      result: result.fullText,
      fullText: result.fullText,
      latencyMs: 0
    };
  }

  NS.apiClient = {
    ApiError,
    requestChatCompletion,
    testConnection,
    ocrTranslateImage,
    buildRequestBody,
    endpointFor,
    normalizeBaseUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
