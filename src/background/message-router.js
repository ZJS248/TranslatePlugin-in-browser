/**
 * background 消息路由。翻译 API 调用、缓存读写、设置读写全部在这里完成。
 * 内容脚本只发送 batchId + 文本，永远拿不到 apiKey。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { settings: settingsLib, apiClient, cacheStore, prompts, logger, contextMenus, ocrService } = NS;

  let settingsCache = null;
  let settingsCacheAt = 0;

  async function getSettings(force) {
    const now = Date.now();
    if (!force && settingsCache && now - settingsCacheAt < 3000) return settingsCache;
    try {
      const data = await chrome.storage.local.get('settings');
      settingsCache = settingsLib.sanitize(data.settings);
    } catch (err) {
      // 极少数环境 storage 不可用（例如测试用单进程 Chrome）。使用内存设置兜底，
      // 保证翻译功能仍然可用。
      logger.warn('chrome.storage.local 不可用，使用内存设置', err);
      settingsCache = settingsCache || settingsLib.sanitize({});
    }
    settingsCacheAt = Date.now();
    return settingsCache;
  }

  async function saveSettings(raw) {
    const clean = settingsLib.sanitize(raw);
    try {
      await chrome.storage.local.set({ settings: clean });
    } catch (err) {
      logger.warn('保存设置到 chrome.storage.local 失败，仅保存在内存', err);
    }
    settingsCache = clean;
    settingsCacheAt = Date.now();
    return clean;
  }

  function replyOk(sendResponse, data) {
    try { sendResponse({ ok: true, ...(data || {}) }); } catch (e) { /* ignore */ }
  }

  function replyError(sendResponse, err) {
    const text = err && err.message ? err.message : String(err || '未知错误');
    try { sendResponse({ ok: false, __error: text }); } catch (e) { /* ignore */ }
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || !message.type) return false;

    if (message.type === 'ping') {
      replyOk(sendResponse);
      return false;
    }

    Promise.resolve()
      .then(async () => {
        switch (message.type) {
          case 'settings.get':
            return { settings: await getSettings(true) };
          case 'settings.save': {
            const clean = await saveSettings(message.settings);
            try {
              const tabs = await chrome.tabs.query({});
              for (const tab of tabs || []) {
                if (tab && tab.id && /^https?:\/\//i.test(tab.url || '')) {
                  contextMenus.sendToTab(tab.id, { type: 'settingsUpdated' });
                }
              }
            } catch (e) { /* ignore */ }
            return { settings: clean };
          }
          case 'settings.getPublic':
            return { settings: settingsLib.toPublicSettings(await getSettings(true)) };
          case 'translation.test': {
            const result = await apiClient.testConnection(await getSettings(true));
            return result;
          }

          case 'cache.getPageRecords':
            return cacheStore.getPageRecords(message.pageKey, message.cursor, message.limit);
          case 'cache.lookupByHashes':
            return { records: await cacheStore.lookupByHashes(message.domain, message.hashes, message.lang) };
          case 'cache.saveRecords':
            return cacheStore.saveRecords(message);
          case 'cache.getPageMeta':
            return { meta: await cacheStore.getPageMeta(message.pageKey) };
          case 'cache.clearPage': {
            const result = await cacheStore.clearPage(message.pageKey);
            // 让该页的内容脚本同步清掉内存缓存。
            try {
              if (sender && sender.tab && sender.tab.id) {
                contextMenus.sendToTab(sender.tab.id, { type: 'pageCacheCleared' });
              }
            } catch (e) { /* ignore */ }
            return result;
          }
          case 'cache.clearDomain':
            return cacheStore.clearDomain(message.domain);
          case 'cache.clearAll':
            return cacheStore.clearAll();
          case 'cache.getStats':
            return cacheStore.getCacheStats();

          case 'state.report':
            if (sender && sender.tab && sender.tab.id && message.state) {
              contextMenus.setTabViewMode(sender.tab.id, message.state.viewMode);
            }
            return { ok: true };

          case 'ocr.getPending':
            return { job: await ocrService.getPendingJob(message.jobId) };
          case 'ocr.translate':
            return ocrService.translateJob(message.jobId);
          case 'ocr.clear':
            // OCR 窗口关闭/重载时触发：中止进行中的翻译请求并清掉任务数据。
            ocrService.cancelJob(message.jobId);
            await ocrService.clearPendingJob(message.jobId);
            return { ok: true };
          case 'ocr.resize': {
            // 记住用户调整过的 OCR 弹窗尺寸，下次打开时恢复。
            await ocrService.saveWindowSize(message.width, message.height);
            return { ok: true };
          }

          case 'popup.getState':
          case 'popup.getQueueDetail':
          case 'tab.getState':
          case 'tab.translatePage':
          case 'tab.showOriginal':
          case 'tab.showTranslated':
          case 'tab.stopTranslation':
          case 'tab.clearPageCache':
            return routeTabAction(message);

          default:
            return { ok: false, __error: '未知消息类型: ' + message.type };
        }
      })
      .then((result) => replyOk(sendResponse, result))
      .catch((err) => {
        logger.error('message handler error', message.type, err);
        replyError(sendResponse, err);
      });
    return true;
  }

  async function routeTabAction(message) {
    // 焦点落在 DevTools / 扩展弹窗等特殊窗口时 currentWindow 可能查不到标签页，
    // 退化为"最近聚焦窗口的活动标签页"；再不行对状态查询优雅降级。
    let tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    let tab = tabs && tabs[0];
    if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || '')) {
      const fallback = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const better = (fallback || []).find((t) => t && t.id && /^https?:\/\//i.test(t.url || ''));
      tab = better || tab;
    }
    if (!tab || !tab.id) {
      if (message.type === 'popup.getState' || message.type === 'tab.getState') {
        return {
          ok: true,
          unsupported: true,
          pageUrl: '',
          pageTitle: '(没有可翻译的普通网页)',
          status: 'idle',
          error: '当前没有活动的一般网页标签页（焦点可能在 DevTools 或扩展窗口）。'
        };
      }
      throw new Error('找不到可操作的一般网页标签页。请先切换到要翻译的页面再试。');
    }
    const typeMap = {
      'popup.getState': 'getState',
      'popup.getQueueDetail': 'getQueueDetail',
      'tab.getState': 'getState',
      'tab.translatePage': 'translatePage',
      'tab.showOriginal': 'showOriginal',
      'tab.showTranslated': 'showTranslated',
      'tab.stopTranslation': 'stopTranslation',
      'tab.clearPageCache': 'clearPageCache'
    };
    const contentType = typeMap[message.type] || 'getState';
    const ready = await contextMenus.ensureContentScript(tab.id);
    if (!ready) {
      if (message.type === 'popup.getState' || message.type === 'tab.getState') {
        return {
          ok: true,
          unsupported: true,
          pageUrl: tab.url || '',
          pageTitle: tab.title || '',
          status: 'idle',
          error: '此页面不支持内容脚本（chrome:// 或扩展商店页面）'
        };
      }
      throw new Error('无法在此页面注入内容脚本（可能是 chrome:// 或受保护页面）');
    }
    const resp = await contextMenus.sendToTab(tab.id, { type: contentType });
    if (resp && resp.__error) throw new Error(resp.__error);
    return resp;
  }

  /* ---------------- 流式翻译 Port ---------------- */

  /**
   * OCR 流式翻译 Port：弹窗连上后用 Port 收发。
   * 模型输出增量（含思维链 reasoning）实时推回弹窗，结束推 done。
   */
  function setupOcrStreamPorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'ocr-translate') return;
      let jobId = null;
      let settled = false;

      const send = (msg) => {
        try { port.postMessage(msg); } catch (e) { /* ignore */ }
      };

      port.onMessage.addListener(async (message) => {
        if (!message || message.type !== 'translate' || !message.jobId) return;
        if (jobId) return; // 一个 Port 只服务一个任务
        if (settled) return;
        jobId = String(message.jobId);
        try {
          const result = await NS.ocrService.translateJob(jobId, {
            // 正文增量：模型输出原文/译文的过程实时给弹窗
            onDelta: (delta) => {
              if (!delta) return;
              send({ type: 'delta', delta: String(delta) });
            },
            // 思维链增量（reasoning_content）：模型"想"的时候也能看到
            onReasoning: (delta, totalChars) => {
              if (!delta) return;
              send({ type: 'reasoning', delta: String(delta), total: Number(totalChars) || 0 });
            }
          }, {
            // 是否展示原文（false = 只输出译文，更快）
            showOriginal: message.showOriginal !== false
          });
          settled = true;
          send({ type: 'done', ...result });
        } catch (err) {
          settled = true;
          send({
            type: 'done',
            ok: false,
            error: (err && err.message) ? err.message : String(err),
            code: (err && err.code) || 'OCR_ERROR'
          });
        }
      });

      port.onDisconnect.addListener(() => {
        // 弹窗关闭：取消进行中的任务（与 ocr.clear 等价，双保险）
        if (jobId) {
          NS.ocrService.cancelJob(jobId);
          jobId = null;
        }
      });
    });
  }

  /**
   * 自由翻译 Port（Popup 输入框）：粘贴任意文本或图片，流式翻译。
   * - message.type === 'text'  -> 走单条文本流式翻译
   * - message.type === 'image' -> 走流式 OCR 翻译（复用 ocrTranslateImage）
   * 增量（正文 + 思维链）实时推回，结束推 done。AbortController 随 Port 生命周期。
   */
  function setupFreeTranslatePorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'free-translate') return;
      let abortController = null;
      let settled = false;

      const send = (msg) => {
        try { port.postMessage(msg); } catch (e) { /* ignore */ }
      };

      port.onMessage.addListener(async (message) => {
        if (!message || !message.type) return;
        if (settled || abortController) return; // 一个 Port 只服务一个任务

        const settings = await getSettings(true);
        abortController = new AbortController();
        const signal = abortController.signal;
        const onDelta = (delta) => {
          if (delta) send({ type: 'delta', delta: String(delta) });
        };
        const onReasoning = (delta, total) => {
          if (delta) send({ type: 'reasoning', delta: String(delta), total: Number(total) || 0 });
        };

        try {
          let result;
          if (message.type === 'image') {
            if (!message.dataUrl) throw new Error('缺少图片数据');
            result = await apiClient.ocrTranslateImage(settings, message.dataUrl, message.targetLanguage || settings.targetLanguage, {
              signal,
              stream: true,
              onDelta,
              onReasoning,
              showOriginal: message.showOriginal !== false
            });
          } else {
            const text = String(message.text || '').trim();
            if (!text) throw new Error('缺少要翻译的文本');
            const messages = [
              { role: 'system', content: prompts.buildSingleSystemPrompt(settings, settings.targetLanguage) },
              { role: 'user', content: prompts.buildSingleUserPrompt(text, settings.targetLanguage) }
            ];
            result = await apiClient.requestChatCompletion(settings, null, {
              messages,
              stream: true,
              maxTokens: Math.max(1024, Math.min(8000, settings.maxTokens * 2)),
              timeoutMs: settings.timeoutMs,
              signal,
              onDelta,
              onReasoning
            });
          }
          settled = true;
          send({ type: 'done', ok: true, result: result.fullText || '' });
        } catch (err) {
          settled = true;
          send({
            type: 'done',
            ok: false,
            error: (err && err.message) ? err.message : String(err),
            code: (err && err.code) || 'TRANSLATE_ERROR'
          });
        }
      });

      port.onDisconnect.addListener(() => {
        // Popup 关闭等：中止进行中的请求（双保险，避免后台继续消耗）
        if (abortController) {
          try { abortController.abort(); } catch (e) { /* ignore */ }
          abortController = null;
        }
      });
    });
  }

  function setupStreamPorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'translation-stream') return;
      let abortController = null;
      let currentBatch = null;

      port.onMessage.addListener(async (message) => {
        if (!message) return;
        if (message.type === 'cancel') {
          if (abortController) abortController.abort();
          return;
        }
        if (message.type !== 'translateBatch') return;
        if (currentBatch) {
          try { port.postMessage({ type: 'error', batchId: message.batchId, error: '该 Port 已有翻译任务在运行' }); } catch (e) { /* ignore */ }
          return;
        }
        currentBatch = message.batchId;
        abortController = new AbortController();
        const batchId = message.batchId;
        const items = Array.isArray(message.items) ? message.items.slice(0, 2000) : [];
        if (!items.length) {
          try { port.postMessage({ type: 'error', batchId, error: '翻译批次为空' }); } catch (e) { /* ignore */ }
          return;
        }

        let progressBuffer = '';
        let progressTimer = null;
        let lastPost = 0;
        const postProgress = () => {
          if (!progressBuffer) return;
          const delta = progressBuffer;
          progressBuffer = '';
          try { port.postMessage({ type: 'progress', batchId, delta }); } catch (e) { /* ignore */ }
        };
        const onDelta = (delta) => {
          progressBuffer += delta;
          const now = Date.now();
          if (now - lastPost >= 25) {
            lastPost = now;
            postProgress();
          } else if (!progressTimer) {
            progressTimer = setTimeout(() => {
              progressTimer = null;
              lastPost = Date.now();
              postProgress();
            }, 30);
          }
        };
        // 模型思维链（reasoning_content）：把增量文本转发给前端展示。
        let reasoningTotal = 0;
        let reasoningPending = '';
        let lastReasoningPost = 0;
        const onReasoning = (delta, totalChars) => {
          reasoningTotal = totalChars;
          reasoningPending += delta;
          const now = Date.now();
          if (now - lastReasoningPost >= 300 || !lastReasoningPost) {
            lastReasoningPost = now;
            const added = reasoningPending;
            reasoningPending = '';
            try { port.postMessage({ type: 'reasoning', batchId, added, total: reasoningTotal }); } catch (e) { /* ignore */ }
          }
        };

        try {
          const settings = await getSettings(true);
          const messages = [
            { role: 'system', content: prompts.buildBatchSystemPrompt(settings, settings.targetLanguage) },
            { role: 'user', content: prompts.buildBatchUserPrompt(items, settings.targetLanguage) }
          ];
          const result = await apiClient.requestChatCompletion(settings, null, {
            messages,
            onDelta,
            onReasoning,
            signal: abortController.signal,
            timeoutMs: settings.timeoutMs
          });
          if (progressTimer) clearTimeout(progressTimer);
          postProgress();
          try {
            port.postMessage({ type: 'done', batchId, fullText: result.fullText || '' });
          } catch (e) { /* ignore */ }
        } catch (err) {
          if (progressTimer) clearTimeout(progressTimer);
          try {
            port.postMessage({
              type: 'error',
              batchId,
              error: (err && err.message) ? err.message : String(err),
              code: (err && err.code) || 'API_ERROR',
              status: (err && err.status) || 0
            });
          } catch (e) { /* ignore */ }
        } finally {
          currentBatch = null;
          abortController = null;
        }
      });

      port.onDisconnect.addListener(() => {
        if (abortController) abortController.abort();
        abortController = null;
        currentBatch = null;
      });
    });
  }

  NS.messageRouter = { handleMessage, setupStreamPorts, setupOcrStreamPorts, setupFreeTranslatePorts, getSettings };
})(typeof globalThis !== 'undefined' ? globalThis : this);
