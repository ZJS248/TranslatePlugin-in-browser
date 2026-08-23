/**
 * 设置默认值与清洗逻辑。该文件被内容脚本、Service Worker、选项页共享。
 * 注意：apiKey 只在 background 使用，内容脚本通过 getPublicSettings 拿到的副本不含 apiKey。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const DEFAULT_SETTINGS = Object.freeze({
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    model: 'qwen3.5:9b',
    visionModel: '',
    temperature: 0.3,
    maxTokens: 4096,
    thinkingEnabled: false,
    // auto | reasoning_effort | enable_thinking | thinking | none
    thinkingParam: 'auto',
    systemPrompt: '',
    targetLanguage: '简体中文',
    timeoutMs: 120000,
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
    debug: false
  });

  const LIMITS = {
    temperature: { min: 0, max: 2 },
    maxTokens: { min: 1, max: 1000000 },
    timeoutMs: { min: 5000, max: 900000 },
    maxConcurrency: { min: 1, max: 8 },
    maxTextLength: { min: 200, max: 100000 },
    batchSize: { min: 1, max: 200 }
  };

  function clamp(value, min, max, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  function str(value, fallback) {
    return typeof value === 'string' ? value : fallback;
  }

  function bool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  function normalizeBaseUrl(url) {
    let v = String(url || '').trim();
    if (!v) return DEFAULT_SETTINGS.baseUrl;
    if (!/^https?:\/\//i.test(v)) {
      if (v.startsWith('localhost') || /^\d{1,3}(\.\d{1,3}){3}/.test(v)) v = 'http://' + v;
      else v = 'https://' + v;
    }
    v = v.replace(/\/+$/, '');
    return v;
  }

  function sanitizeSettings(raw) {
    const d = DEFAULT_SETTINGS;
    raw = raw || {};
    const maxTextLength = clamp(Number(raw.maxTextLength), LIMITS.maxTextLength.min, LIMITS.maxTextLength.max, d.maxTextLength);
    return {
      baseUrl: normalizeBaseUrl(raw.baseUrl || d.baseUrl),
      apiKey: str(raw.apiKey, d.apiKey).trim(),
      model: str(raw.model, d.model).trim() || d.model,
      visionModel: str(raw.visionModel, d.visionModel).trim(),
      temperature: clamp(Number(raw.temperature), LIMITS.temperature.min, LIMITS.temperature.max, d.temperature),
      maxTokens: Math.round(clamp(Number(raw.maxTokens), LIMITS.maxTokens.min, LIMITS.maxTokens.max, d.maxTokens)),
      thinkingEnabled: bool(raw.thinkingEnabled, d.thinkingEnabled),
      thinkingParam: ['auto', 'reasoning_effort', 'enable_thinking', 'thinking', 'chat_template_kwargs', 'none'].includes(raw.thinkingParam)
        ? raw.thinkingParam
        : d.thinkingParam,
      systemPrompt: str(raw.systemPrompt, d.systemPrompt),
      targetLanguage: str(raw.targetLanguage, d.targetLanguage).trim() || d.targetLanguage,
      timeoutMs: Math.round(clamp(Number(raw.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, d.timeoutMs)),
      maxConcurrency: Math.round(clamp(Number(raw.maxConcurrency), LIMITS.maxConcurrency.min, LIMITS.maxConcurrency.max, d.maxConcurrency)),
      maxTextLength: Math.round(maxTextLength),
      batchSize: Math.round(clamp(Number(raw.batchSize), LIMITS.batchSize.min, LIMITS.batchSize.max, d.batchSize)),
      streaming: bool(raw.streaming, d.streaming),
      autoTranslateNew: bool(raw.autoTranslateNew, d.autoTranslateNew),
      autoTranslateDynamic: bool(raw.autoTranslateDynamic, d.autoTranslateDynamic),
      defaultView: raw.defaultView === 'original' ? 'original' : 'translated',
      translateCode: bool(raw.translateCode, d.translateCode),
      translatePre: bool(raw.translatePre, d.translatePre),
      cacheEnabled: bool(raw.cacheEnabled, d.cacheEnabled),
      debug: bool(raw.debug, d.debug)
    };
  }

  /**
   * 返回给内容脚本的公开配置。绝不包含 apiKey。
   */
  function toPublicSettings(settings) {
    const s = sanitizeSettings(settings);
    return {
      targetLanguage: s.targetLanguage,
      maxConcurrency: s.maxConcurrency,
      maxTextLength: s.maxTextLength,
      batchSize: s.batchSize,
      streaming: s.streaming,
      autoTranslateNew: s.autoTranslateNew,
      autoTranslateDynamic: s.autoTranslateDynamic,
      defaultView: s.defaultView,
      translateCode: s.translateCode,
      translatePre: s.translatePre,
      cacheEnabled: s.cacheEnabled,
      debug: s.debug,
      model: s.model,
      timeoutMs: s.timeoutMs
    };
  }

  NS.settings = {
    DEFAULT_SETTINGS,
    LIMITS,
    sanitize: sanitizeSettings,
    normalizeBaseUrl,
    toPublicSettings,
    clamp,
    str,
    bool
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
