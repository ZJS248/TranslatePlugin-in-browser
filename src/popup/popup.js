(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let timer = null;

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

  const STATUS_TEXT = {
    idle: 'Idle',
    scanning: 'Scanning',
    translating: 'Translating',
    completed: 'Completed',
    error: 'Error'
  };

  function render(state) {
    if (!state) return;
    if (state.unsupported) {
      $('unsupported').classList.remove('hidden');
      setActionsDisabled(true);
      return;
    }
    $('unsupported').classList.add('hidden');
    $('pageTitle').textContent = state.pageTitle || '(无标题)';
    $('pageUrl').textContent = state.pageUrl || '';
    $('detected').textContent = String(state.detected || 0);
    $('translated').textContent = String(state.translated || 0);
    $('pending').textContent = String(state.pending || 0);
    $('failed').textContent = String(state.failed || 0);
    $('hidden').textContent = String(state.hidden || 0);
    $('cacheHits').textContent = state.cacheHits ? `缓存命中 ${state.cacheHits}` : '';
    $('model').textContent = state.settings && state.settings.model ? state.settings.model : '';
    const badge = $('statusBadge');
    badge.textContent = STATUS_TEXT[state.status] || state.status;
    badge.className = 'badge ' + (state.status || 'idle');
    $('viewBadge').textContent = state.viewMode === 'original' ? '原文' : '译文';
    $('queueInfo').textContent =
      `${state.queueSize || 0} 等待 / ${state.queueActive || 0} 进行中`;
    if (state.lastError) {
      $('lastError').textContent = state.lastError;
      $('lastError').classList.remove('hidden');
    } else {
      $('lastError').classList.add('hidden');
    }
    renderButtons(state);
  }

  /**
   * 按钮状态逻辑：
   * - 翻译中（translating/scanning）：「翻译当前网页」「清缓存重译」置灰，「停止翻译」可用；
   * - 非翻译状态：反过来，停止按钮置灰；
   * - 「显示原文 / 显示译文」互斥：当前视图是哪个，哪个就置灰。
   */
  function renderButtons(state) {
    const busy = state.status === 'translating' || state.status === 'scanning';
    $('translatePage').disabled = busy;
    $('stop').disabled = !busy;
    $('retranslate').disabled = busy;
    const viewingOriginal = state.viewMode === 'original';
    // 只有页面已经存在译文/原文记录时切换才有意义；未开始翻译时两个都允许点，
    // 但当前视图对应的那个始终置灰。
    $('showOriginal').disabled = viewingOriginal;
    $('showTranslated').disabled = !viewingOriginal;
  }

  function setActionsDisabled(disabled) {
    for (const id of ['translatePage', 'stop', 'retranslate', 'showOriginal', 'showTranslated']) {
      $(id).disabled = disabled;
    }
  }

  async function refresh() {
    try {
      const state = await send({ type: 'popup.getState' });
      render(state);
    } catch (err) {
      $('lastError').textContent = err.message;
      $('lastError').classList.remove('hidden');
    }
    if (!$('queuePanel').classList.contains('hidden')) {
      await refreshQueueDetail();
    }
  }

  /* ---------------- 队列明细（二级页面） ---------------- */

  let queuePanelOpen = false;

  function taskLi(task, kind) {
    const li = document.createElement('li');
    if (kind === 'run') li.className = 'active-task';
    const meta = document.createElement('div');
    meta.className = 'task-meta';
    const tag = document.createElement('span');
    tag.className = 'task-tag ' + (kind === 'run' ? 'run' : 'wait');
    tag.textContent = kind === 'run' ? '进行中' : '等待中';
    meta.appendChild(tag);
    const info = document.createElement('span');
    const bits = [`${task.items} 条`, `${task.chars} 字`];
    if (kind === 'run' && task.attempt > 0) bits.push(`重试 ${task.attempt}`);
    info.textContent = `#${task.id} · ${bits.join(' · ')}`;
    meta.appendChild(info);
    const preview = document.createElement('div');
    preview.className = 'task-preview';
    preview.textContent = task.preview || '(空)';
    preview.title = task.preview || '';
    li.append(meta, preview);
    return li;
  }

  function renderQueueDetail(detail) {
    const active = Array.isArray(detail.active) ? detail.active : [];
    const waiting = Array.isArray(detail.waiting) ? detail.waiting : [];
    $('qActiveCount').textContent = String(active.length);
    $('qWaitingCount').textContent = String(waiting.length);
    $('qBuffered').textContent =
      detail.buffered > 0 && !waiting.length && !active.length
        ? `${detail.buffered} 条已就绪，正在打包成批…`
        : '';
    const activeList = $('activeList');
    const waitingList = $('waitingList');
    activeList.replaceChildren(...active.map((t) => taskLi(t, 'run')));
    waitingList.replaceChildren(...waiting.map((t) => taskLi(t, 'wait')));
    $('queueEmpty').classList.toggle('hidden', !!(active.length || waiting.length || detail.buffered > 0));
  }

  async function refreshQueueDetail() {
    try {
      const detail = await send({ type: 'popup.getQueueDetail' });
      renderQueueDetail(detail);
    } catch (err) {
      // 页面不支持或标签页切换时静默失败，主状态区已有错误提示。
    }
  }

  function setQueuePanel(open) {
    queuePanelOpen = !!open;
    $('queuePanel').classList.toggle('hidden', !queuePanelOpen);
    $('queueChevron').classList.toggle('open', queuePanelOpen);
    if (queuePanelOpen) refreshQueueDetail();
  }

  $('queueRow').addEventListener('click', () => setQueuePanel(!queuePanelOpen));

  function action(type) {
    return async () => {
      try {
        await send({ type });
        setTimeout(refresh, 250);
      } catch (err) {
        $('lastError').textContent = err.message;
        $('lastError').classList.remove('hidden');
      }
    };
  }

  $('translatePage').addEventListener('click', action('tab.translatePage'));
  $('showOriginal').addEventListener('click', action('tab.showOriginal'));
  $('showTranslated').addEventListener('click', action('tab.showTranslated'));
  $('stop').addEventListener('click', action('tab.stopTranslation'));
  $('retranslate').addEventListener('click', async () => {
    try {
      $('retranslate').disabled = true;
      await send({ type: 'tab.clearPageCache' });
    } catch (err) {
      $('lastError').textContent = err.message;
      $('lastError').classList.remove('hidden');
    }
    setTimeout(refresh, 250);
  });
  $('settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  refresh();
  timer = setInterval(refresh, 750);
  window.addEventListener('unload', () => {
    if (timer) clearInterval(timer);
  });

  /* ---------------- 自由翻译（粘贴文本 / 图片 -> 流式翻译） ---------------- */

  const free = {
    input: $('freeInput'),
    imgWrap: $('freeImageWrap'),
    img: $('freeImage'),
    mode: $('freeMode'),
    think: $('freeThink'),
    thinkText: $('freeThinkText'),
    out: $('freeOut'),
    outText: $('freeOutText'),
    result: $('freeResult'),
    resultOrig: $('freeResultOrig'),
    resultOrigText: $('freeResultOrigText'),
    resultTransText: $('freeResultTransText'),
    error: $('freeError'),
    showOriginal: $('freeShowOriginal'),
  };
  let freeImageDataUrl = null;
  let freePort = null;
  let freeBusy = false;

  // "显示原文"记忆：与 OCR 窗口共用同一键(ocrShowOriginal)，一处设置两处生效
  const FREE_SHOW_ORIGINAL_KEY = 'ocrShowOriginal';
  (function restoreShowOriginal() {
    try {
      chrome.storage.local.get(FREE_SHOW_ORIGINAL_KEY, (d) => {
        const v = d && d[FREE_SHOW_ORIGINAL_KEY];
        if (typeof v === 'boolean' && free.showOriginal) free.showOriginal.checked = v;
      });
    } catch (e) { /* 存储不可用则用默认 */ }
  })();
  if (free.showOriginal) {
    free.showOriginal.addEventListener('change', () => {
      try {
        chrome.storage.local.set({ [FREE_SHOW_ORIGINAL_KEY]: free.showOriginal.checked }, () => {});
      } catch (e) { /* ignore */ }
    });
  }

  function freeSetError(msg) {
    free.error.textContent = msg || '';
    free.error.classList.toggle('hidden', !msg);
  }

  function freeSetMode(text) {
    free.mode.textContent = text || '';
  }

  function freeResetOutput() {
    free.think.classList.add('hidden');
    free.thinkText.textContent = '';
    free.out.classList.add('hidden');
    free.outText.textContent = '';
    free.result.classList.add('hidden');
    free.resultOrig.classList.add('hidden');
    free.resultOrigText.textContent = '';
    free.resultTransText.textContent = '';
    freeSetError('');
  }

  function freeSetImage(dataUrl, name) {
    freeImageDataUrl = dataUrl;
    free.img.src = dataUrl;
    free.imgWrap.classList.remove('hidden');
    freeSetMode(name ? '📷 ' + name : '📷 图片');
  }

  function freeClearImage() {
    freeImageDataUrl = null;
    free.img.src = '';
    free.imgWrap.classList.add('hidden');
    freeSetMode('');
  }

  // Ctrl+V 粘贴：图片优先（转为 dataURL），文本填入输入框
  free.input.addEventListener('paste', (ev) => {
    const items = ev.clipboardData && ev.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type || '')) {
        ev.preventDefault();
        const file = item.getAsFile();
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => freeSetImage(String(reader.result || ''), file.name || '粘贴图片');
        reader.readAsDataURL(file);
        return;
      }
    }
    // 非图片粘贴：让默认行为把文本填进 textarea
    freeClearImage();
  });

  $('freeClearImg').addEventListener('click', freeClearImage);
  $('freeClear').addEventListener('click', () => {
    free.input.value = '';
    freeClearImage();
    freeResetOutput();
  });

  $('freeTranslate').addEventListener('click', () => {
    void freeTranslateNow();
  });

  function freeParseResult(result) {
    // 有原文开关时可能输出【原文】【译文】；只取译文段优先
    const text = String(result || '').trim();
    const m = text.match(/【译文】\s*([\s\S]*)$/i);
    if (m) return { orig: '', trans: m[1].trim() };
    const om = text.match(/【原文】\s*([\s\S]*?)(?:\n\s*【译文】|$)/i);
    if (om) return { orig: om[1].trim(), trans: text.slice(om[0].length).trim() };
    return { orig: '', trans: text };
  }

  async function freeTranslateNow() {
    if (freeBusy) return;
    const text = (free.input.value || '').trim();
    const hasImage = !!freeImageDataUrl;
    if (!text && !hasImage) {
      freeSetError('请先粘贴文本或图片。');
      return;
    }
    freeBusy = true;
    $('freeTranslate').disabled = true;
    freeResetOutput();

    const port = chrome.runtime.connect({ name: 'free-translate' });
    freePort = port;
    let settled = false;

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'reasoning') {
        free.think.classList.remove('hidden');
        free.thinkText.textContent += String(msg.delta || '');
        if (free.thinkText.textContent.length > 8000) free.thinkText.textContent = free.thinkText.textContent.slice(-8000);
        free.thinkText.scrollTop = free.thinkText.scrollHeight;
      } else if (msg.type === 'delta') {
        free.out.classList.remove('hidden');
        free.outText.textContent += String(msg.delta || '');
        free.outText.scrollTop = free.outText.scrollHeight;
      } else if (msg.type === 'done') {
        if (settled) return;
        settled = true;
        try { port.disconnect(); } catch (e) { /* ignore */ }
        freePort = null;
        freeBusy = false;
        $('freeTranslate').disabled = false;
        free.think.classList.add('hidden');
        if (!msg.ok) {
          freeSetError('翻译失败：' + (msg.error || '未知错误'));
          return;
        }
        const parsed = freeParseResult(msg.result || '');
        // 原文显示与否跟随开关（图片翻译才有原文；文本翻译通常只有译文）
        if (free.showOriginal.checked && parsed.orig) {
          free.resultOrig.classList.remove('hidden');
          free.resultOrigText.textContent = parsed.orig;
        } else {
          free.resultOrig.classList.add('hidden');
        }
        free.resultTransText.textContent = parsed.trans || '(空译文)';
        free.result.classList.remove('hidden');
        free.out.classList.add('hidden');
      }
    });

    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      freePort = null;
      freeBusy = false;
      $('freeTranslate').disabled = false;
      free.think.classList.add('hidden');
      freeSetError('翻译进程已中断，请重试。');
    });

    try {
      if (hasImage) {
        freeSetMode('📷 图片翻译中…');
        port.postMessage({
          type: 'image',
          dataUrl: freeImageDataUrl,
          showOriginal: free.showOriginal.checked,
          targetLanguage: undefined // 使用设置里的目标语言
        });
      } else {
        freeSetMode('✍️ 文本翻译中…');
        port.postMessage({ type: 'text', text });
      }
    } catch (err) {
      settled = true;
      freeBusy = false;
      $('freeTranslate').disabled = false;
      freeSetError('启动翻译失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  window.addEventListener('unload', () => {
    if (freePort) {
      try { freePort.disconnect(); } catch (e) { /* ignore */ }
      freePort = null;
    }
  });
})();
