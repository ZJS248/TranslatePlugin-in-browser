/**
 * 图片 OCR 翻译服务（background）。
 * 流程：右键图片/视频 -> background 直接 fetch（host_permissions）-> 失败则让内容脚本 canvas 捕获
 *       -> 存入 storage.session -> 打开 OCR 窗口 -> 用户点击后调用多模态 API。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { apiClient, logger, settings: settingsLib, hash } = NS;

  const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
  const MAX_DIMENSION = 1600;

  // 进行中的 OCR 翻译任务：jobId -> AbortController。窗口关闭时据此取消请求。
  const activeOcrJobs = new Map();

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      const slice = bytes.subarray(i, i + chunk);
      let s = '';
      for (let j = 0; j < slice.length; j += 1) s += String.fromCharCode(slice[j]);
      binary += s;
    }
    return btoa(binary);
  }

  function isImageMime(type) {
    return /^image\/(png|jpe?g|webp|gif|bmp|avif)$/i.test(type || '');
  }

  function sniffImageMime(bytes) {
    if (!bytes || !bytes.length) return '';
    if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
    if (bytes.length > 12 && String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP') return 'image/webp';
    if (bytes.length > 6 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]) === 'GIF87a') return 'image/gif';
    return '';
  }

  async function resizeImageIfPossible(arrayBuffer, mime) {
    try {
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return { dataUrl: `data:${mime};base64,${bytesToBase64(new Uint8Array(arrayBuffer))}` };
      const bitmap = await createImageBitmap(new Blob([arrayBuffer], { type: mime }));
      const maxSide = Math.max(bitmap.width, bitmap.height);
      if (maxSide <= MAX_DIMENSION) {
        bitmap.close();
        return { dataUrl: `data:${mime};base64,${bytesToBase64(new Uint8Array(arrayBuffer))}` };
      }
      const ratio = MAX_DIMENSION / maxSide;
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * ratio)), Math.max(1, Math.round(bitmap.height * ratio)));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
      const data = await blob.arrayBuffer();
      return { dataUrl: `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(data))}` };
    } catch (e) {
      const m = mime || sniffImageMime(new Uint8Array(arrayBuffer)) || 'image/jpeg';
      return { dataUrl: `data:${m};base64,${bytesToBase64(new Uint8Array(arrayBuffer))}` };
    }
  }

  let dnrRuleSeq = 1;

  /**
   * MV3 Service Worker 里 fetch 的 referrer 参数会被浏览器忽略，且请求头带
   * Sec-Fetch-Mode: cors / Sec-Fetch-Dest: empty —— 防盗链 CDN（pixiv 等）
   * 会据此拒绝。用 declarativeNetRequest 会话规则把请求伪装成"用户直接
   * 在新标签页打开图片"（Sec-Fetch: navigate/document/none + 指定 Referer）。
   */
  async function fetchWithDnrHeaders(srcUrl, refererValue) {
    if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateSessionRules) return null;
    const ruleId = 990000 + (dnrRuleSeq++ % 9000);
    const requestHeaders = [
      { header: 'Sec-Fetch-Site', operation: 'set', value: 'none' },
      { header: 'Sec-Fetch-Mode', operation: 'set', value: 'navigate' },
      { header: 'Sec-Fetch-Dest', operation: 'set', value: 'document' },
      { header: 'Sec-Fetch-User', operation: 'remove' }
    ];
    if (refererValue) {
      requestHeaders.push({ header: 'Referer', operation: 'set', value: refererValue });
    } else {
      requestHeaders.push({ header: 'Referer', operation: 'remove' });
    }
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: ruleId,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition: { urlFilter: srcUrl, resourceTypes: ['xmlhttprequest'] }
        }]
      });
    } catch (e) {
      return null; // DNR 不可用或规则被拒，跳过该策略。
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      return await fetch(srcUrl, { signal: controller.signal, credentials: 'include', cache: 'force-cache' });
    } finally {
      clearTimeout(timer);
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }); } catch (e) { /* ignore */ }
    }
  }

  async function processImageResponse(res) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const arrayBuffer = await res.arrayBuffer();
    if (!arrayBuffer || !arrayBuffer.byteLength) throw new Error('图片为空');
    if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) throw new Error('图片过大（>12MB）');
    const type = res.headers.get('content-type') || '';
    const mime = isImageMime(type) ? type.split(';')[0].trim() : sniffImageMime(new Uint8Array(arrayBuffer));
    if (!mime) throw new Error('响应不是图片');
    const result = await resizeImageIfPossible(arrayBuffer, mime);
    return result.dataUrl;
  }

  /**
   * 按"策略序列"直接抓取图片：
   * 1) DNR 模拟直接打开（navigate/document/none）+ 来源站 origin Referer —— pixiv 等强防盗链
   * 2) DNR 模拟直接打开、无 Referer
   * 3) 普通 fetch 带 Referer（兼容）/ 无 Referer / 无凭据
   */
  async function fetchImageDirect(srcUrl, pageUrl) {
    const attempts = [];
    if (pageUrl && /^https?:\/\//i.test(pageUrl)) {
      try {
        const origin = new URL(pageUrl).origin + '/';
        attempts.push({ label: `DNR 模拟直接打开 + Referer=${origin}`, run: () => fetchWithDnrHeaders(srcUrl, origin) });
        attempts.push({ label: 'DNR 模拟直接打开（无 Referer）', run: () => fetchWithDnrHeaders(srcUrl, null) });
      } catch (e) { /* pageUrl 不是合法 URL，跳过 DNR 策略 */ }
    }
    attempts.push(
      { label: '带来源页 Referer', init: { referrer: pageUrl || undefined, referrerPolicy: 'strict-origin-when-cross-origin' } },
      { label: '无 Referer', init: { referrerPolicy: 'no-referrer' } },
      { label: '无凭据', init: { referrerPolicy: 'no-referrer', credentials: 'omit' } }
    );

    const errors = [];
    for (const strategy of attempts) {
      try {
        let res;
        if (strategy.run) {
          res = await strategy.run();
          if (!res) { errors.push(`${strategy.label}: 不可用`); continue; }
        } else {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 20000);
          try {
            res = await fetch(srcUrl, {
              signal: controller.signal,
              credentials: strategy.init.credentials || 'include',
              cache: 'force-cache',
              ...strategy.init
            });
          } finally {
            clearTimeout(timer);
          }
        }
        const dataUrl = await processImageResponse(res);
        return { ok: true, dataUrl, via: strategy.label };
      } catch (err) {
        errors.push(`${strategy.label}: ${(err && err.message) || String(err)}`);
      }
    }
    return { ok: false, code: 'DIRECT_FETCH_FAILED', error: errors.join('；') };
  }

  async function sendToTab(tabId, message) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, message, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, __error: err.message });
          else resolve(resp || {});
        });
      } catch (err) {
        resolve({ ok: false, __error: err.message });
      }
    });
  }

  /* ---------------- 屏幕截图兜底（不依赖 CORS） ---------------- */

  function captureVisibleScreenshot(windowId) {
    return new Promise((resolve, reject) => {
      try {
        chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
          const err = chrome.runtime.lastError;
          if (err || !dataUrl) reject(new Error('屏幕截图失败：' + (err ? err.message : '无数据')));
          else resolve(dataUrl);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 从整页截图中裁出目标图片区域。rect 为 CSS 像素，截图为物理像素，需乘 devicePixelRatio。
   */
  async function cropImageFromScreenshot(screenshotDataUrl, rect, dpr) {
    if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') {
      throw new Error('当前浏览器不支持画布裁剪');
    }
    const blob = await (await fetch(screenshotDataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const ratio = Number(dpr) > 0 ? Number(dpr) : 1;
      let sx = Math.max(0, Math.round((rect.left || 0) * ratio));
      let sy = Math.max(0, Math.round((rect.top || 0) * ratio));
      let sw = Math.min(bitmap.width - sx, Math.round((rect.width || 0) * ratio));
      let sh = Math.min(bitmap.height - sy, Math.round((rect.height || 0) * ratio));
      if (sw < 8 || sh < 8) throw new Error('图片不在可视区域内，无法截图裁剪');
      // 裁剪过大时缩到 MAX_DIMENSION，控制发给多模态模型的体积。
      let dw = sw;
      let dh = sh;
      const maxSide = Math.max(sw, sh);
      if (maxSide > MAX_DIMENSION) {
        const r = MAX_DIMENSION / maxSide;
        dw = Math.max(1, Math.round(sw * r));
        dh = Math.max(1, Math.round(sh * r));
      }
      const canvas = new OffscreenCanvas(dw, dh);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
      const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
      const data = await outBlob.arrayBuffer();
      return `data:image/jpeg;base64,${bytesToBase64(new Uint8Array(data))}`;
    } finally {
      bitmap.close();
    }
  }

  /**
   * 最后的兜底：图片本来就显示在当前标签页里，直接截取可视区域并按位置裁剪，
   * 完全绕开跨域限制（防盗链 / CORS 污染 / 无 CORS 头都适用）。
   */
  async function captureImageRegionFromTab(tab, srcUrl) {
    if (!tab || !tab.id) return { ok: false, error: '无法访问当前标签页' };
    const rectResp = await sendToTab(tab.id, { type: 'image.rect', srcUrl });
    if (!rectResp || !rectResp.ok || !rectResp.rect) {
      return { ok: false, error: (rectResp && (rectResp.error || rectResp.__error)) || '无法定位图片在页面中的位置' };
    }
    const screenshot = await captureVisibleScreenshot(tab.windowId);
    const dataUrl = await cropImageFromScreenshot(screenshot, rectResp.rect, rectResp.dpr);
    return { ok: true, dataUrl, method: 'screen-capture' };
  }

  async function storePendingJob(job) {
    try {
      await chrome.storage.session.set({ [`ocrJob:${job.jobId}`]: job });
    } catch (e) {
      await chrome.storage.local.set({ [`ocrJob:${job.jobId}`]: job });
    }
  }

  async function getPendingJob(jobId) {
    let value = null;
    try {
      value = await chrome.storage.session.get(`ocrJob:${jobId}`);
    } catch (e) { /* ignore */ }
    if (value && value[`ocrJob:${jobId}`]) return value[`ocrJob:${jobId}`];
    value = await chrome.storage.local.get(`ocrJob:${jobId}`);
    return value[`ocrJob:${jobId}`] || null;
  }

  async function clearPendingJob(jobId) {
    cancelJob(jobId); // 任务数据被清掉时，进行中的翻译请求也一并中止。
    try { await chrome.storage.session.remove(`ocrJob:${jobId}`); } catch (e) { /* ignore */ }
    try { await chrome.storage.local.remove(`ocrJob:${jobId}`); } catch (e) { /* ignore */ }
  }

  /** 中止某个 OCR 任务的进行中翻译（窗口关闭 / 任务清除时调用）。 */
  function cancelJob(jobId) {
    const controller = activeOcrJobs.get(jobId);
    if (controller) {
      activeOcrJobs.delete(jobId);
      try { controller.abort(); } catch (e) { /* ignore */ }
      return true;
    }
    return false;
  }

  const DEFAULT_OCR_WINDOW = { width: 560, height: 780 };

  async function getSavedWindowSize() {
    try {
      const data = await chrome.storage.local.get('ocrWindowSize');
      const saved = data && data.ocrWindowSize;
      if (saved && Number(saved.width) >= 320 && Number(saved.height) >= 320) {
        return { width: Math.round(Number(saved.width)), height: Math.round(Number(saved.height)) };
      }
    } catch (e) { /* ignore */ }
    return { ...DEFAULT_OCR_WINDOW };
  }

  async function saveWindowSize(width, height) {
    try {
      await chrome.storage.local.set({
        ocrWindowSize: {
          width: Math.min(2400, Math.max(320, Math.round(Number(width) || DEFAULT_OCR_WINDOW.width))),
          height: Math.min(2400, Math.max(320, Math.round(Number(height) || DEFAULT_OCR_WINDOW.height)))
        }
      });
    } catch (e) { /* ignore */ }
  }

  async function openOcrWindow(jobId) {
    const url = `${chrome.runtime.getURL('src/ocr/ocr.html')}?job=${encodeURIComponent(jobId)}`;
    let size;
    try {
      size = await getSavedWindowSize();
    } catch (e) {
      size = { ...DEFAULT_OCR_WINDOW };
    }
    try {
      await chrome.windows.create({
        url,
        type: 'popup',
        width: size.width,
        height: size.height,
        focused: true
      });
    } catch (e) {
      await chrome.tabs.create({ url });
    }
  }

  async function prepareJobFromContext(info, tab) {
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const mediaType = info && info.mediaType === 'video' ? 'video' : 'image';
    const srcUrl = (info && info.srcUrl) || '';
    const pageUrl = (tab && tab.url) || '';
    const job = {
      jobId,
      mediaType,
      srcUrl,
      pageUrl,
      pageTitle: (tab && tab.title) || '',
      targetLanguage: '简体中文',
      dataUrl: '',
      error: ''
    };

    const settings = await loadSettings();
    job.targetLanguage = settings.targetLanguage;

    if (mediaType === 'image' && /^data:image\//i.test(srcUrl)) {
      job.dataUrl = srcUrl;
    } else if (mediaType === 'image' && /^https?:\/\//i.test(srcUrl)) {
      const direct = await fetchImageDirect(srcUrl, pageUrl);
      if (direct.ok && direct.dataUrl) job.dataUrl = direct.dataUrl;
      else {
        const captured = await sendToTab(tab.id, { type: 'image.capture', mediaType: 'image', srcUrl });
        if (captured && captured.ok && captured.dataUrl) job.dataUrl = captured.dataUrl;
        else {
          // 直接抓取（防盗链）与页面 canvas 读取（CORS）都失败时，用屏幕截图裁剪兜底。
          try {
            const shot = await captureImageRegionFromTab(tab, srcUrl);
            if (shot.ok && shot.dataUrl) {
              job.dataUrl = shot.dataUrl;
              job.captureMethod = shot.method;
            } else {
              job.error = [
                '无法读取图片，已尝试以下方式均失败：',
                `1) 后台直接下载 —— ${direct.error || '失败'}`,
                `2) 页面内读取 —— ${(captured && (captured.error || captured.__error)) || '失败'}`,
                `3) 屏幕截图裁剪 —— ${(shot && shot.error) || '失败'}`
              ].join('\n');
            }
          } catch (shotErr) {
            job.error = [
              '无法读取图片，已尝试以下方式均失败：',
              `1) 后台直接下载 —— ${direct.error || '失败'}`,
              `2) 页面内读取 —— ${(captured && (captured.error || captured.__error)) || '失败'}`,
              `3) 屏幕截图裁剪 —— ${(shotErr && shotErr.message) || String(shotErr)}`
            ].join('\n');
          }
        }
      }
    } else if (mediaType === 'video') {
      const captured = await sendToTab(tab.id, { type: 'image.capture', mediaType: 'video', srcUrl });
      if (captured && captured.ok && captured.dataUrl) job.dataUrl = captured.dataUrl;
      else job.error = (captured && captured.error) || '无法捕获视频画面';
    } else {
      job.error = '不支持的图片来源';
    }

    await storePendingJob(job);
    await openOcrWindow(jobId);
    return { ok: true, jobId };
  }

  async function loadSettings() {
    const data = await chrome.storage.local.get('settings');
    return settingsLib.sanitize(data.settings);
  }

  async function translateJob(jobId, hooks, opts) {
    const job = await getPendingJob(jobId);
    if (!job) return { ok: false, error: 'OCR 任务已过期，请重新右键图片。' };
    if (!job.dataUrl) return { ok: false, error: job.error || '没有可用的图片数据。' };
    if (activeOcrJobs.has(jobId)) {
      return { ok: false, error: '该任务正在翻译中，请勿重复提交。', code: 'ALREADY_RUNNING' };
    }
    const settings = await loadSettings();
    const abortController = new AbortController();
    activeOcrJobs.set(jobId, abortController);
    try {
      opts = opts || {};
      const result = await apiClient.ocrTranslateImage(settings, job.dataUrl, job.targetLanguage, {
        signal: abortController.signal,
        stream: !!(hooks && (hooks.onDelta || hooks.onReasoning)),
        // 流式增量回调：模型每输出一段内容/思维链就转发出去，让弹窗能看到"模型在工作"
        onDelta: hooks && hooks.onDelta,
        onReasoning: hooks && hooks.onReasoning,
        // 是否要求模型输出原文（false = 只输出译文，更快）
        showOriginal: opts.showOriginal !== false
      });
      return { ok: true, ...result };
    } catch (err) {
      const aborted = abortController.signal.aborted
        || !!(err && (err.name === 'AbortError' || err.code === 'TIMEOUT' || err.code === 'ABORT_ERR'));
      if (aborted && !activeOcrJobs.has(jobId)) {
        // 主动取消（窗口关闭/清除任务）不算错误。
        logger.log('ocr translate cancelled', jobId);
        return { ok: false, error: '已取消', code: 'CANCELLED', cancelled: true };
      }
      logger.error('ocr translate failed', err);
      return { ok: false, error: (err && err.message) || String(err), code: (err && err.code) || 'OCR_ERROR' };
    } finally {
      activeOcrJobs.delete(jobId);
    }
  }

  NS.ocrService = {
    prepareJobFromContext,
    getPendingJob,
    clearPendingJob,
    cancelJob,
    saveWindowSize,
    translateJob,
    fetchImageDirect,
    captureImageRegionFromTab
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
