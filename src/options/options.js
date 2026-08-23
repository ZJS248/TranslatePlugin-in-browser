(function () {
  'use strict';
  const NS = window.AITranslatorExt;
  const settingsLib = NS.settings;
  const defaults = settingsLib.DEFAULT_SETTINGS;
  const $ = (id) => document.getElementById(id);
  const statusBox = $('status');

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else if (resp && resp.__error) reject(new Error(resp.__error));
          else resolve(resp || {});
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function setStatus(text, cls) {
    statusBox.textContent = text;
    statusBox.className = 'status ' + cls;
    statusBox.classList.remove('hidden');
  }

  function hideStatus() {
    statusBox.classList.add('hidden');
  }

  /* 「模型思考」单选下拉 <-> 存储字段（thinkingEnabled + thinkingParam）的双向映射。 */
  const THINKING_MODE_MAP = {
    off_auto: [false, 'auto'],
    off_enable_thinking: [false, 'enable_thinking'],
    off_thinking: [false, 'thinking'],
    off_chat_template_kwargs: [false, 'chat_template_kwargs'],
    off_reasoning_effort: [false, 'reasoning_effort'],
    off_none: [false, 'none'],
    on_auto: [true, 'auto'],
    on_enable_thinking: [true, 'enable_thinking'],
    on_thinking: [true, 'thinking'],
    on_chat_template_kwargs: [true, 'chat_template_kwargs'],
    on_reasoning_effort: [true, 'reasoning_effort']
  };

  function readThinkingMode() {
    const mode = $('thinkingMode').value;
    const pair = THINKING_MODE_MAP[mode] || [false, 'auto'];
    return { thinkingEnabled: pair[0], thinkingParam: pair[1] };
  }

  function fillThinkingMode(thinkingEnabled, thinkingParam) {
    for (const [mode, [en, param]] of Object.entries(THINKING_MODE_MAP)) {
      if (en === thinkingEnabled && param === thinkingParam) {
        $('thinkingMode').value = mode;
        return;
      }
    }
    // 组合不在映射里（例如 enabled=true + param=none，该组合本就不发参数），就近回落。
    $('thinkingMode').value = thinkingEnabled ? 'on_auto' : 'off_auto';
  }

  /**
   * 思考设置实时预览：根据「模型思考 + 模型名」计算实际会发送的
   * reasoning 参数，用大白话告诉用户会发生什么，避免"明明关了还在思考"的困惑。
   */
  function updateThinkingPreview() {
    const preview = $('thinkingPreview');
    if (!preview) return;
    const raw = Object.assign({ model: $('model').value }, readThinkingMode());
    const s = settingsLib.sanitize(raw);
    let body;
    try {
      body = NS.apiClient.buildRequestBody(s, [], {}).body;
    } catch (e) {
      preview.textContent = '';
      return;
    }
    const parts = [];
    if ('enable_thinking' in body) parts.push(`enable_thinking=${body.enable_thinking}`);
    if ('thinking' in body) parts.push(`thinking=${JSON.stringify(body.thinking)}`);
    if ('reasoning_effort' in body) parts.push(`reasoning_effort="${body.reasoning_effort}"`);
    if ('chat_template_kwargs' in body) parts.push(`chat_template_kwargs=${JSON.stringify(body.chat_template_kwargs)}`);

    if (parts.length && !s.thinkingEnabled) {
      preview.textContent = `✅ 将向 API 显式要求关闭思考（发送 ${parts.join('、')}）。`
        + '如果你的服务端不支持该字段并报错，请换一个厂商适配项。';
    } else if (parts.length && s.thinkingEnabled) {
      preview.textContent = `ℹ️ 将允许模型思考（发送 ${parts.join('、')}），翻译前会先等待模型输出思维链。`;
    } else if (!parts.length && !s.thinkingEnabled) {
      const reason = s.thinkingParam !== 'auto'
        ? '你选择了"不发任何参数"'
        : `扩展无法从模型名「${s.model}」识别厂商`;
      preview.textContent = `⚠️ 不会发送任何 thinking 参数（${reason}），`
        + '服务端默认开启思考的模型仍会思考。建议改选具体厂商适配项。';
    } else {
      preview.textContent = '⚠️ 未发送任何 thinking 参数，模型将按服务端默认行为决定是否思考。';
    }
  }

  function readForm() {
    return Object.assign({
      baseUrl: $('baseUrl').value,
      apiKey: $('apiKey').value,
      model: $('model').value,
      visionModel: $('visionModel').value,
      temperature: parseFloat($('temperature').value),
      maxTokens: parseInt($('maxTokens').value, 10),
      systemPrompt: $('systemPrompt').value,
      targetLanguage: $('targetLanguage').value,
      timeoutMs: parseInt($('timeoutMs').value, 10),
      maxConcurrency: parseInt($('maxConcurrency').value, 10),
      maxTextLength: parseInt($('maxTextLength').value, 10),
      batchSize: parseInt($('batchSize').value, 10),
      streaming: $('streaming').value === 'true',
      autoTranslateNew: $('autoTranslateNew').value === 'true',
      autoTranslateDynamic: $('autoTranslateDynamic').value === 'true',
      defaultView: $('defaultView').value,
      translateCode: $('translateCode').value === 'true',
      translatePre: $('translatePre').value === 'true',
      cacheEnabled: $('cacheEnabled').value === 'true',
      debug: $('debug').value === 'true'
    }, readThinkingMode());
  }

  function fillForm(settings) {
    const s = settingsLib.sanitize(settings);
    $('baseUrl').value = s.baseUrl;
    $('apiKey').value = s.apiKey;
    $('model').value = s.model;
    $('visionModel').value = s.visionModel;
    $('temperature').value = s.temperature;
    $('maxTokens').value = s.maxTokens;
    fillThinkingMode(s.thinkingEnabled, s.thinkingParam);
    $('systemPrompt').value = s.systemPrompt;
    $('targetLanguage').value = s.targetLanguage;
    $('timeoutMs').value = s.timeoutMs;
    $('maxConcurrency').value = s.maxConcurrency;
    $('maxTextLength').value = s.maxTextLength;
    $('batchSize').value = s.batchSize;
    $('streaming').value = s.streaming ? 'true' : 'false';
    $('autoTranslateNew').value = s.autoTranslateNew ? 'true' : 'false';
    $('autoTranslateDynamic').value = s.autoTranslateDynamic ? 'true' : 'false';
    $('defaultView').value = s.defaultView;
    $('translateCode').value = s.translateCode ? 'true' : 'false';
    $('translatePre').value = s.translatePre ? 'true' : 'false';
    $('cacheEnabled').value = s.cacheEnabled ? 'true' : 'false';
    $('debug').value = s.debug ? 'true' : 'false';
    updateThinkingPreview();
  }

  async function load() {
    try {
      const resp = await send({ type: 'settings.get' });
      fillForm(resp.settings);
    } catch (err) {
      setStatus('读取设置失败：' + err.message, 'err');
    }
    refreshCacheStats();
  }

  async function save() {
    try {
      setStatus('正在保存…', 'busy');
      const resp = await send({ type: 'settings.save', settings: readForm() });
      fillForm(resp.settings);
      setStatus('设置已保存。已打开的网页会自动应用部分行为设置；API 配置下次翻译即时生效。', 'ok');
    } catch (err) {
      setStatus('保存失败：' + err.message, 'err');
    }
  }

  async function testConnection() {
    try {
      setStatus('正在保存并测试 API 连接…', 'busy');
      await send({ type: 'settings.save', settings: readForm() });
      const result = await send({ type: 'translation.test' });
      setStatus(`连接成功（${result.latencyMs}ms）\n模型返回示例：${result.sample}`, 'ok');
    } catch (err) {
      setStatus('连接失败：\n' + err.message, 'err');
    }
  }

  async function refreshCacheStats() {
    try {
      const stats = await send({ type: 'cache.getStats' });
      $('cacheStats').textContent = `${stats.records} 条翻译记录 / ${stats.pages} 个页面`;
    } catch (err) {
      $('cacheStats').textContent = '读取失败：' + err.message;
    }
  }

  async function currentDomain() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tabs && tabs[0] ? tabs[0].url : '';
      return NS.hash.domainOf(url || '');
    } catch (e) {
      return '';
    }
  }

  async function clearDomain() {
    const domain = await currentDomain();
    if (!domain || domain.startsWith('chrome')) {
      setStatus('当前标签页不是普通网页，无法清除网站缓存。', 'err');
      return;
    }
    if (!confirm(`确定清除 ${domain} 的全部翻译缓存吗？`)) return;
    try {
      const result = await send({ type: 'cache.clearDomain', domain });
      setStatus(`已清除 ${domain} 的 ${result.deleted} 条缓存。`, 'ok');
      refreshCacheStats();
    } catch (err) {
      setStatus('清除失败：' + err.message, 'err');
    }
  }

  async function clearAll() {
    if (!confirm('确定清除全部网站的全部翻译缓存吗？此操作不可恢复。')) return;
    try {
      await send({ type: 'cache.clearAll' });
      setStatus('已清除全部缓存。', 'ok');
      refreshCacheStats();
    } catch (err) {
      setStatus('清除失败：' + err.message, 'err');
    }
  }

  async function resetDefaults() {
    if (!confirm('恢复默认设置？')) return;
    fillForm(defaults);
    await save();
  }

  $('save').addEventListener('click', save);
  $('test').addEventListener('click', testConnection);
  $('clearDomain').addEventListener('click', clearDomain);
  $('clearAll').addEventListener('click', clearAll);
  $('reset').addEventListener('click', resetDefaults);
  for (const id of ['thinkingMode', 'model']) {
    const el = $(id);
    if (el) {
      el.addEventListener('change', updateThinkingPreview);
      el.addEventListener('input', updateThinkingPreview);
    }
  }
  load();
})();
