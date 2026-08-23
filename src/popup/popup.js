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
})();
