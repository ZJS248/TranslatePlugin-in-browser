/**
 * Prompt 构造：批量 JSONL 翻译、单段翻译、OCR/图片翻译。
 * 核心原则：节点 ID -> 译文 的稳定映射，绝不依赖自然语言猜测。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  function buildJsonlFormatRules() {
    return [
      '[强制输出格式]',
      '你必须只输出 JSON Lines，不要输出任何解释、前言、后记或 Markdown 代码块。',
      '每一行必须是一个完整、合法的 JSON 对象，格式为：{"id":"<输入中的 id>","text":"<该片段的目标语言译文>"}',
      'id 必须与输入完全一致；每个输入 id 恰好输出一行；不得遗漏、合并、拆分或新造 id。',
      'JSON 字符串内的双引号必须用 \\" 转义，换行必须用 \\n 转义。',
      'text 中的每个换行符都必须在译文对应位置原样保留（JSON 中写作 \\n）；禁止把多个段落合并成一行，禁止删除或增删换行。',
      '只翻译 text 字段中的内容；不要翻译 id；不要翻译 URL、邮箱、代码、数字标识。'
    ].join('\n');
  }

  function defaultTranslationRules(targetLanguage) {
    return [
      '你是一台专业网页翻译引擎，只执行翻译任务。',
      `将用户输入翻译成${targetLanguage || '简体中文'}。`,
      '只输出译文本身。禁止解释、总结、评价、补充说明或添加任何原文之外的文字。',
      '保持原文的段落结构、换行、列表、标点风格和语气。',
      '保留专有名词、产品名、人名、地名、品牌名；无法确定时保留原文。',
      '不要翻译 URL、邮箱地址、代码、变量名、CSS 类名、ID、数字编号和纯技术标识。',
      '如果原文已经是目标语言，原样返回，不要做无意义改写。',
      '中文译文应自然、通顺，符合中文表达习惯；不要逐字硬译。'
    ].join('\n');
  }

  /**
   * 批量翻译 system prompt。
   * 用户自定义 prompt 若存在则作为主体，随后强制追加 JSONL 格式约束。
   */
  function buildBatchSystemPrompt(settings, targetLanguage) {
    const custom = String(settings.systemPrompt || '').trim();
    const body = custom || defaultTranslationRules(targetLanguage);
    return `${body}\n\n${buildJsonlFormatRules()}`;
  }

  function buildSingleSystemPrompt(settings, targetLanguage) {
    const custom = String(settings.systemPrompt || '').trim();
    const body = custom || defaultTranslationRules(targetLanguage);
    return `${body}\n\n只输出译文，不要添加任何解释或格式包装。`;
  }

  function buildBatchUserPrompt(items, targetLanguage) {
    const lines = items.map((item) => JSON.stringify({ id: item.id, text: item.text }));
    return [
      `请翻译以下 ${items.length} 个网页文本片段。`,
      '输入为 JSON Lines。严格按 JSON Lines 输出每个片段的译文。',
      `目标语言：${targetLanguage || '简体中文'}`,
      '',
      '输入：',
      ...lines
    ].join('\n');
  }

  function buildSingleUserPrompt(text, targetLanguage) {
    return `将以下网页文本翻译成${targetLanguage || '简体中文'}：\n\n${text}`;
  }

  function buildTestUserPrompt(targetLanguage) {
    return `Translate this exact sentence into ${targetLanguage || 'simplified Chinese'}:\n\nHello world`;
  }

  function buildImageOcrSystemPrompt(settings, targetLanguage) {
    const custom = String(settings.systemPrompt || '').trim();
    if (custom) return custom;
    return [
      '你是网页图片文字识别与翻译引擎。',
      '先识别图片中可见的所有文字，再翻译成' + (targetLanguage || '简体中文') + '。',
      '按阅读顺序输出。保留换行和段落。只输出结果，不要解释。',
      '如果图片没有文字，输出：(图片中未检测到文字)。'
    ].join('\n');
  }

  /**
   * OCR user prompt。showOriginal=false 时要求模型只输出译文：
   * 输出 token 少约一半 → 显著缩短等待时间，且不产生冗余的原文段落。
   */
  function buildImageOcrUserPrompt(targetLanguage, showOriginal) {
    const lang = targetLanguage || '简体中文';
    if (showOriginal === false) {
      return `请识别这张网页图片中的文字，并直接输出翻译成${lang}的译文。\n\n要求：\n- 只输出译文，不要输出原文，也不要输出【原文】/【译文】之类的标签。\n按阅读顺序输出，保留换行和段落。\n如果图片没有文字，输出：(图片中未检测到文字)。`;
    }
    return `请识别这张网页图片中的文字，并将文字翻译成${lang}。\n\n请按如下格式输出：\n【原文】\n<识别出的原文>\n\n【译文】\n<翻译结果>`;
  }

  NS.prompts = {
    buildBatchSystemPrompt,
    buildSingleSystemPrompt,
    buildBatchUserPrompt,
    buildSingleUserPrompt,
    buildTestUserPrompt,
    buildImageOcrSystemPrompt,
    buildImageOcrUserPrompt,
    buildJsonlFormatRules
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
