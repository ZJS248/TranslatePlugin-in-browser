(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let jobId = null;
  let originalText = '';
  let translatedText = '';
  let showOriginal = true; // 是否展示原文对照（默认开，记忆在 chrome.storage.local）

  const SHOW_ORIGINAL_KEY = 'ocrShowOriginal';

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

  function showError(msg) {
    $('error').textContent = msg;
    $('error').classList.remove('hidden');
  }

  function clearError() {
    $('error').classList.add('hidden');
  }

  function setBusy(busy) {
    $('loading').classList.toggle('hidden', !busy);
    $('translate').disabled = busy;
  }

  function parseSections(result) {
    // 模型通常会返回【原文】和【译文】两段；解析失败时保留完整输出。
    const text = String(result || '').trim();
    const m = text.match(/【原文】\s*([\s\S]*?)【译文】\s*([\s\S]*)$/i);
    if (m) {
      originalText = m[1].trim();
      translatedText = m[2].trim();
    } else {
      const lines = text.split(/\n+/);
      if (lines.length >= 2) {
        originalText = lines[0].trim();
        translatedText = lines.slice(1).join('\n').trim();
      } else {
        originalText = text;
        translatedText = text;
      }
    }
  }

  let autoStarted = false;
  let resizeTimer = null;

  function reportWindowSize() {
    // 记住用户调整过的弹窗尺寸，下次打开时由 background 恢复。
    try {
      chrome.runtime.sendMessage({
        type: 'ocr.resize',
        width: window.outerWidth,
        height: window.outerHeight
      }, () => {});
    } catch (e) { /* ignore */ }
  }

  async function load() {
    const params = new URLSearchParams(location.search);
    jobId = params.get('job') || '';
    if (!jobId) {
      showError('缺少 OCR 任务 ID。请重新右键图片选择“翻译图片中的文字”。');
      return;
    }
    // 恢复"显示原文"记忆
    try {
      const saved = await new Promise((resolve) => {
        chrome.storage.local.get(SHOW_ORIGINAL_KEY, (d) => resolve(d && d[SHOW_ORIGINAL_KEY]));
      });
      if (typeof saved === 'boolean') {
        showOriginal = saved;
        const cb = $('showOriginal');
        if (cb) cb.checked = saved;
      }
    } catch (e) { /* 存储不可用则用默认 */ }
    try {
      const resp = await send({ type: 'ocr.getPending', jobId });
      const job = resp.job;
      if (!job) throw new Error('OCR 任务不存在或已过期。');
      $('source').textContent = job.pageUrl || job.srcUrl || '';
      if (job.dataUrl) {
        $('preview').src = job.dataUrl;
      } else {
        $('previewSection').classList.add('hidden');
      }
      if (job.error) {
        showError(job.error);
        return;
      }
      // 有图即自动开始识别翻译，无需手动点击；按钮保留用于手动重试。
      if (job.dataUrl && !autoStarted) {
        autoStarted = true;
        translate();
      }
    } catch (err) {
      showError(err.message);
    }
  }

  async function translate() {
    if (!jobId) return;
    clearError();
    setBusy(true);
    hideStream();
    // 通过 Port 流式接收：模型增量（正文 + 思维链）实时显示，让用户能看见"模型在工作"，
    // 而不是盯着无响应的请求干等。
    const port = chrome.runtime.connect({ name: 'ocr-translate' });
    let settled = false;

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'reasoning') {
        showThinking(String(msg.delta || ''), Number(msg.total) || 0);
      } else if (msg.type === 'delta') {
        showStreamDelta(String(msg.delta || ''));
      } else if (msg.type === 'done') {
        if (settled) return;
        settled = true;
        hideThinking();
        setBusy(false);
        try { port.disconnect(); } catch (e) { /* ignore */ }
        if (!msg.ok) {
          if (msg.cancelled) return; // 主动取消不显示错误
          showError('OCR/翻译失败：\n' + (msg.error || '未知错误'));
          return;
        }
        finishResult(msg.result || '');
      }
    });

    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      hideThinking();
      setBusy(false);
      showError('OCR 翻译进程已中断（后台可能已重启），请重试。');
    });

    try {
      port.postMessage({ type: 'translate', jobId, showOriginal });
    } catch (err) {
      settled = true;
      hideThinking();
      setBusy(false);
      showError('OCR 翻译启动失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  /* ---- 流式增量 UI ---- */

  function showThinking(delta, total) {
    const box = $('thinking');
    const text = $('thinkingText');
    if (!box || !text || !delta) return;
    box.classList.remove('hidden');
    text.textContent += delta;
    // 只保留最近 8000 字符，防止思维链太长撑爆 DOM
    if (text.textContent.length > 8000) text.textContent = text.textContent.slice(-8000);
    text.scrollTop = text.scrollHeight;
    const head = box.querySelector('.think-head');
    if (head) head.textContent = total > 0 ? `🧠 模型思考中…（${total} 字）` : '🧠 模型思考中…';
  }

  function hideThinking() {
    const box = $('thinking');
    if (box) box.classList.add('hidden');
    const text = $('thinkingText');
    if (text) text.textContent = '';
  }

  function showStreamDelta(delta) {
    const box = $('stream');
    const text = $('streamText');
    if (!box || !text || !delta) return;
    box.classList.remove('hidden');
    text.textContent += delta;
    text.scrollTop = text.scrollHeight;
  }

  function hideStream() {
    const box = $('stream');
    if (box) box.classList.add('hidden');
    const text = $('streamText');
    if (text) text.textContent = '';
  }

  /** 流式结束：把完整输出解析成 原文/译文 并填充正式结果区 */
  function finishResult(result) {
    if (showOriginal) {
      parseSections(result);
      $('resultOriginal').classList.remove('hidden');
      $('resultOriginal').querySelector('pre').textContent = originalText || '(未识别到文字)';
      $('copyOriginal').classList.remove('hidden');
    } else {
      // 不展示原文：只解析译文段。模型可能仍输出【原文】标签，稳妥起见优先取【译文】段。
      originalText = '';
      translatedText = extractTranslated(result);
      $('resultOriginal').classList.add('hidden');
      $('resultTranslated').classList.remove('hidden');
      $('copyOriginal').classList.add('hidden');
    }
    $('resultTranslated').classList.remove('hidden');
    $('resultTranslated').querySelector('pre').textContent = translatedText || '(未翻译)';
    $('copyTranslated').classList.remove('hidden');
    hideStream();
  }

  /** 只取译文段落：优先【译文】标签，其次去掉【原文】段，否则整段当译文。 */
  function extractTranslated(result) {
    const text = String(result || '').trim();
    const m = text.match(/【译文】\s*([\s\S]*)$/i);
    if (m) return m[1].trim();
    const o = text.match(/【原文】\s*([\s\S]*?)(?:\n\s*【译文】|$)/i);
    if (o) {
      // 有【原文】但没有【译文】标签 → 把【原文】之后的部分当译文（模型没按格式输出）
      const rest = text.slice(o[0].length).trim();
      return rest || o[1].trim();
    }
    // 无标签：去掉模型可能输出的"原文：xxx"之类前缀，直接整段当译文
    return text.replace(/^(?:原文|识别结果)\s*[:：]\s*/i, '').trim();
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text || '');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text || '';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }

  $('translate').addEventListener('click', translate);
  $('copyOriginal').addEventListener('click', () => copy(originalText));
  $('copyTranslated').addEventListener('click', () => copy(translatedText));

  // "显示原文"开关：立即生效并记忆（下次打开沿用）
  const showOriginalCb = $('showOriginal');
  if (showOriginalCb) {
    showOriginalCb.addEventListener('change', () => {
      showOriginal = showOriginalCb.checked;
      try {
        chrome.storage.local.set({ [SHOW_ORIGINAL_KEY]: showOriginal }, () => {});
      } catch (e) { /* ignore */ }
      if (showOriginal) {
        // 重新打开时如果已有结果，把原文段补显示出来
        if ($('resultOriginal').querySelector('pre').textContent || originalText) {
          $('resultOriginal').classList.remove('hidden');
          $('copyOriginal').classList.remove('hidden');
        }
      } else {
        $('resultOriginal').classList.add('hidden');
        $('copyOriginal').classList.add('hidden');
      }
    });
  }

  // 窗口尺寸变化（含拉伸）：防抖后上报保存。
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(reportWindowSize, 500);
  });
  window.addEventListener('beforeunload', () => {
    reportWindowSize();
    if (jobId) {
      // 关闭/重载弹窗：中止进行中的翻译请求并清掉任务数据。
      chrome.runtime.sendMessage({ type: 'ocr.clear', jobId }, () => {});
    }
  });
  load();
})();
