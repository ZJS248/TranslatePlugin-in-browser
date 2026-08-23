/**
 * 内容脚本总控制器：扫描、缓存、批处理队列、DOM 替换、视图切换、动态 DOM 与选区翻译。
 * DOM 安全原则：只修改 Text.nodeValue，不重写 innerHTML、不替换元素。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { dom, hash, logger, settings: settingsLib, outputParser, translation, pageScanner, mutation, visibility } = NS;
  const { TranslationTaskQueue } = translation;
  const { StreamingJsonlParser, parseFullOutput } = outputParser;

  const CACHE_LOAD_PAGE_SIZE = 800;
  const CACHE_SAVE_DEBOUNCE = 700;
  const CACHE_SAVE_BATCH = 40;

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function errorMessage(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    return err.message || String(err);
  }

  function splitLongText(text, maxLength) {
    const limit = Math.max(200, Number(maxLength) || 6000);
    const out = [];
    let rest = String(text || '');
    while (rest.length > limit) {
      let cut = -1;
      const windowStart = Math.floor(limit * 0.45);
      const slice = rest.slice(0, limit);
      const punct = /[。！？!?；;\n](?=[^。！？!?；;\n]*$)/g;
      let m;
      while ((m = punct.exec(slice)) !== null) {
        if (m.index >= windowStart) cut = m.index + 1;
      }
      if (cut < 0) {
        const lastSpace = slice.lastIndexOf(' ');
        if (lastSpace >= windowStart) cut = lastSpace + 1;
      }
      if (cut <= 0 || cut > limit) cut = limit;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
    return out;
  }

  function isAbortError(err) {
    return !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  class ContentController {
    constructor() {
      this.pageKey = hash.normalizeUrl(root.location.href);
      this.domain = hash.domainOf(root.location.href);
      this.pageUrl = root.location.href;
      this.pageTitle = (root.document && root.document.title) || '';

      this.publicSettings = null;
      this.queue = null;
      this.queueStarted = false;

      this.viewMode = 'translated';
      this.sessionActive = false;
      this.scanning = false;
      this.initialScanStarted = false;
      this.lastError = '';

      this.stats = { detected: 0, translated: 0, pending: 0, failed: 0, hidden: 0, cacheHits: 0 };

      this.nodeRecords = new WeakMap();
      this.recordsById = new Map();
      this.hashCache = new Map();
      this.fingerprintCache = new Map();
      this.itemsById = new Map();
      this.pendingItems = [];
      this.inflightTasks = new Map();
      this.knownOriginalHashes = new Set();

      this.recordCounter = 0;
      this.itemCounter = 0;
      this.batchCounter = 0;
      this.scanGeneration = 0;
      this.scanAbort = null;

      this.pendingFlushTimer = null;
      this.cacheSaveBuffer = [];
      this.cacheSaveTimer = null;
      this.dynamicRoots = [];
      this.dynamicRootsTimer = null;
      this.dynamicScanRunning = false;
      this.stateReportTimer = null;

      this.mutationWatcher = null;
      this.visibilityWatcher = null;
      this.selectionOverlay = null;
      this.selectionAbort = null;
      this.lazyWatcher = null;   // 视口懒翻译观察器
      this.lazyPending = new Map(); // el -> record，等待滚动接近后入队
    }

    /* ------------------------------------------------------------------ */
    /* 初始化                                                              */
    /* ------------------------------------------------------------------ */
    async init() {
      try {
        const resp = await this._send({ type: 'settings.getPublic' });
        this.publicSettings = settingsLib.sanitize(resp && resp.settings ? resp.settings : {});
      } catch (err) {
        this.publicSettings = settingsLib.sanitize({});
        logger.warn('读取公开设置失败，使用默认值', err);
      }
      logger.setDebug(this.publicSettings.debug);
      this.viewMode = this.publicSettings.defaultView === 'original' ? 'original' : 'translated';

      this._createQueue();
      this._initWatchers();

      await this._loadCacheForPage();

      // 低优先级后台扫描：恢复缓存、建立文本统计。若用户开启“自动翻译新增内容”，
      // 页面加载后即进入活动翻译状态。
      if (this.publicSettings.autoTranslateNew) {
        this.sessionActive = true;
      }
      if (this.sessionActive) this.queue.start();

      this._scheduleInitialScan();
      this._notifyState(true);
    }

    _createQueue() {
      const s = this.publicSettings;
      this.queue = new TranslationTaskQueue({
        concurrency: s.maxConcurrency,
        maxRetries: 3,
        backoffBase: 600,
        executeTask: (task, signal) => this.executeBatch(task, signal),
        onTaskDone: (task, result) => {
          this.inflightTasks.delete(task.id);
          this._handleTaskMissing(task, result && result.missing ? result.missing : []);
          if (this.stats.failed === 0) this.lastError = '';
          this._flushPendingSoon(50);
          this._notifyState();
        },
        onTaskFinalError: (task, err) => {
          this.inflightTasks.delete(task.id);
          this._rollbackTaskPartials(task);
          this._markTaskFailed(task, err);
          this.lastError = `翻译请求失败：${errorMessage(err)}`;
          logger.warn('task final error', task.id, err);
          this._notifyState(true);
        },
        onTaskAttemptError: (task, err, attempt) => {
          this.lastError = `翻译请求失败（第 ${attempt} 次重试中）：${errorMessage(err)}`;
          this._rollbackTaskPartials(task);
          this._notifyState(true);
        },
        onIdle: () => {
          if (this.sessionActive && this.stats.pending === 0 && !this.scanning) {
            this._notifyState(true);
          }
        }
      });
      this.queueStarted = true;
    }

    _initWatchers() {
      this.mutationWatcher = new mutation.MutationWatcher({
        debounceMs: 350,
        maxWaitMs: 1400,
        onMutations: (textNodes) => this._handleMutatedTextNodes(textNodes),
        onRoots: (roots) => this._scanDynamicRootsSoon(roots)
      });
      this.mutationWatcher.start();

      this.visibilityWatcher = new visibility.VisibilityWatcher({
        intervalMs: 1200,
        chunkSize: 200,
        onVisible: (entry) => this._handleHiddenCandidateVisible(entry)
      });
      this.visibilityWatcher.start();

      this._initWakeTriggers();
    }

    /**
     * 唤醒触发器：滚动 / 缩放 / 点击 / 回车往往意味着用户展开了折叠内容
     * （details、手风琴、Tab 等）或滚到了未翻译区域。这些操作本身不产生 DOM
     * 文本变更，MutationObserver 感知不到；与其干等可见性轮询（最长 1.2s+），
     * 不如用低频去抖立即触发一次隐藏候选检查。检查本身分片 + 空闲调度，
     * 且 checkNow 内部有节流，成本可控。
     */
    _initWakeTriggers() {
      if (this._wakeTriggersInstalled) return;
      this._wakeTriggersInstalled = true;
      let timer = null;
      const kick = () => {
        if (timer) return;
        timer = root.setTimeout(() => {
          timer = null;
          // 没有隐藏候选或懒观察目标时什么都不做，几乎零开销。
          if (this.visibilityWatcher && this.visibilityWatcher.size) {
            this.visibilityWatcher.checkNow();
          }
        }, 180);
      };
      const doc = root.document;
      root.addEventListener('scroll', kick, { passive: true, capture: true });
      root.addEventListener('resize', kick, { passive: true });
      if (doc && doc.addEventListener) {
        doc.addEventListener('click', kick, true);
        doc.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') kick();
        }, true);
      }
    }

    _scheduleInitialScan() {
      if (this.initialScanStarted) return;
      this.initialScanStarted = true;
      const run = () => this.scanPage({ source: 'init', enqueue: this.publicSettings.autoTranslateNew, priorityBase: 100000 });
      if (typeof root.requestIdleCallback === 'function') {
        root.requestIdleCallback(run, { timeout: 2500 });
      } else {
        root.setTimeout(run, 350);
      }
    }

    /* ------------------------------------------------------------------ */
    /* 运行时消息转发                                                      */
    /* ------------------------------------------------------------------ */
    _send(message) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, value) => {
          if (settled) return;
          settled = true;
          root.clearTimeout(timer);
          if (err) reject(err);
          else resolve(value);
        };
        const timer = root.setTimeout(() => done(new Error('后台响应超时')), 15000);
        try {
          if (!root.chrome || !root.chrome.runtime || !root.chrome.runtime.sendMessage) {
            done(new Error('chrome.runtime 不可用'));
            return;
          }
          root.chrome.runtime.sendMessage(message, (resp) => {
            const err = root.chrome.runtime.lastError;
            if (err) {
              done(new Error(err.message));
              return;
            }
            if (resp && resp.__error) {
              done(new Error(resp.__error));
              return;
            }
            done(null, resp || {});
          });
        } catch (err) {
          done(err);
        }
      });
    }

    /* ------------------------------------------------------------------ */
    /* 缓存                                                                */
    /* ------------------------------------------------------------------ */
    async _loadCacheForPage() {
      if (!this.publicSettings.cacheEnabled) return;
      let cursor = '';
      let guard = 0;
      try {
        while (guard < 100) {
          guard += 1;
          const resp = await this._send({ type: 'cache.getPageRecords', pageKey: this.pageKey, cursor });
          const records = (resp && resp.records) || [];
          for (const rec of records) {
            if (!rec || !rec.originalHash || !rec.original || !rec.translated) continue;
            if (rec.lang && rec.lang !== this.publicSettings.targetLanguage) continue;
            this._addCacheRecord(rec);
          }
          if (!resp || !resp.hasMore || !resp.nextCursor) break;
          cursor = resp.nextCursor;
        }
        logger.debug('page cache loaded', this.hashCache.size, this.fingerprintCache.size);
      } catch (err) {
        logger.warn('load page cache failed', err);
      }
    }

    _addCacheRecord(rec) {
      const existingHash = this.hashCache.get(rec.originalHash);
      if (!existingHash || (rec.updatedAt || 0) >= (existingHash.updatedAt || 0)) {
        this.hashCache.set(rec.originalHash, rec);
      }
      if (rec.fingerprint) {
        const existingFp = this.fingerprintCache.get(rec.fingerprint);
        if (!existingFp || (rec.updatedAt || 0) >= (existingFp.updatedAt || 0)) {
          this.fingerprintCache.set(rec.fingerprint, rec);
        }
      }
    }

    _lookupCache(originalText, originalHash, fingerprint) {
      if (!this.publicSettings.cacheEnabled) return null;
      let rec = this.hashCache.get(originalHash);
      if (!rec && fingerprint) rec = this.fingerprintCache.get(fingerprint);
      if (!rec) return null;
      // 多重策略命中也必须校验原文完全一致，防止页面内容变化时错误套用旧译文。
      if (String(rec.original || '') !== String(originalText || '')) return null;
      if (rec.lang && rec.lang !== this.publicSettings.targetLanguage) return null;
      return rec;
    }

    _scheduleCacheSave(record) {
      if (!this.publicSettings.cacheEnabled || !record || !record.translatedCore) return;
      this.cacheSaveBuffer.push(record);
      if (this.cacheSaveBuffer.length >= CACHE_SAVE_BATCH) this._flushCacheSave();
      else if (!this.cacheSaveTimer) {
        this.cacheSaveTimer = root.setTimeout(() => this._flushCacheSave(), CACHE_SAVE_DEBOUNCE);
      }
    }

    _flushCacheSave() {
      if (this.cacheSaveTimer) {
        root.clearTimeout(this.cacheSaveTimer);
        this.cacheSaveTimer = null;
      }
      if (!this.cacheSaveBuffer.length) return;
      const batch = this.cacheSaveBuffer.splice(0, CACHE_SAVE_BATCH * 2);
      const records = batch.map((r) => this._recordToCachePayload(r)).filter(Boolean);
      if (records.length) {
        this._send({
          type: 'cache.saveRecords',
          pageKey: this.pageKey,
          pageUrl: this.pageUrl,
          domain: this.domain,
          pageTitle: this.pageTitle,
          lang: this.publicSettings.targetLanguage,
          model: this.publicSettings.model,
          records
        }).catch((err) => {
          logger.warn('save cache failed', err);
          // 保存失败时把记录放回，下一次翻译完成或定时器会再次尝试。
          this.cacheSaveBuffer.push(...batch);
          if (this.cacheSaveBuffer.length > 500) this.cacheSaveBuffer.length = 500;
        });
      }
    }

    _recordToCachePayload(record) {
      if (!record || !record.originalCore || !record.translatedCore) return null;
      return {
        id: hash.cyrb53(`${this.pageKey}::${record.originalHash}::${record.fingerprint || ''}`, 3),
        pageKey: this.pageKey,
        pageUrl: this.pageUrl,
        domain: this.domain,
        original: record.originalCore,
        translated: record.translatedCore,
        originalHash: record.originalHash,
        fingerprint: record.fingerprint,
        lang: this.publicSettings.targetLanguage,
        model: this.publicSettings.model,
        createdAt: record.createdAt || Date.now(),
        updatedAt: Date.now(),
        state: 'translated'
      };
    }

    /* ------------------------------------------------------------------ */
    /* 扫描与节点处理                                                      */
    /* ------------------------------------------------------------------ */
    async scanPage(options) {
      options = options || {};
      const body = root.document.body;
      if (!body) return;
      if (this.scanAbort) this.scanAbort.abort();
      const abort = new AbortController();
      this.scanAbort = abort;
      this.scanGeneration += 1;
      const generation = this.scanGeneration;
      this.scanning = true;
      this._notifyState(true);

      const enqueue = options.enqueue !== undefined ? options.enqueue : this._shouldAutoEnqueue();
      const priorityBase = Number(options.priorityBase) || 0;

      try {
        await pageScanner.scanTextNodes(body, {
          settings: this.publicSettings,
          chunkSize: options.chunkSize || 140,
          timeBudget: 12,
          signal: abort.signal,
          onNode: (node) => this.processTextNode(node, { enqueue, priorityBase }),
          onBatch: () => {
            if (enqueue) this._flushPendingSoon(120);
          }
        });
      } catch (err) {
        if (!isAbortError(err)) logger.warn('scan page error', err);
      } finally {
        if (generation === this.scanGeneration) {
          this.scanning = false;
        }
      }

      if (enqueue) {
        this._activateIdleRecords();
        this._flushPending();
      }
      this._notifyState(true);
    }

    /**
     * 处理一个候选文本节点。所有 DOM 写入都只经过 renderRecord -> node.nodeValue。
     */
    processTextNode(node, options) {
      options = options || {};
      if (!node || node.nodeType !== 3 || !node.isConnected) return true;
      const existing = this.nodeRecords.get(node);
      if (existing) return this._handleKnownNode(node, existing, options);

      const split = dom.splitTextWithWhitespace(node.nodeValue);
      if (!split.core || !split.core.trim()) return true;
      if (!dom.isLikelyNaturalLanguage(split.core, this.publicSettings.targetLanguage)) return true;
      // 已是目标语言（如目标中文时的纯中文节点）：翻译纯属浪费算力，直接忽略。
      if (!dom.needsTranslation(split.core, this.publicSettings.targetLanguage)) return true;

      const originalHash = hash.hashText(split.core);
      const fingerprint = dom.computeFingerprint(node);
      this.knownOriginalHashes.add(originalHash);

      const record = {
        id: `n${++this.recordCounter}`,
        node,
        originalCore: split.core,
        originalFull: split.full,
        leading: split.leading,
        trailing: split.trailing,
        originalHash,
        fingerprint,
        translatedCore: null,
        status: 'idle',
        currentState: 'original',
        expectedText: split.full,
        createdAt: Date.now(),
        updatedAt: 0,
        partCount: 1,
        parts: null,
        isPartial: false,
        fromCache: false,
        cacheId: null,
        lastError: ''
      };

      this.nodeRecords.set(node, record);
      this.recordsById.set(record.id, record);
      this.stats.detected += 1;

      const cached = this._lookupCache(split.core, originalHash, fingerprint);
      if (cached) {
        record.translatedCore = String(cached.translated || '');
        record.fromCache = true;
        record.cacheId = cached.id;
        record.status = 'translated';
        record.currentState = 'original';
        this.stats.translated += 1;
        this.stats.cacheHits += 1;
        this.renderRecord(record);
        return true;
      }

      const element = node.parentElement;
      const visible = element ? dom.isNodeVisible(element) : false;
      if (visible) {
        if (options.enqueue !== false && (this.sessionActive || this.publicSettings.autoTranslateNew)) {
          this._queueRecordByVisibility(record, element);
        } else {
          record.status = 'idle';
        }
      } else {
        record.status = 'hidden';
        this.stats.hidden += 1;
        this.visibilityWatcher.add({ record, element, node });
      }
      return true;
    }

    _handleKnownNode(node, record, options) {
      if (!node.isConnected) {
        this._markRecordStale(record);
        return true;
      }
      if (node.nodeValue === record.expectedText) return true;
      // 站点自身修改了已处理的文本节点（React 受控文本等）。旧记录不再代表当前内容，
      // 移除后作为新文本重新处理；旧缓存保留。
      this._replaceRecordForChangedNode(node, record);
      return this.processTextNode(node, options);
    }

    _replaceRecordForChangedNode(node, record) {
      const oldStatus = record.status;
      this._unobserveLazy(node);
      if (oldStatus === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
      else if (oldStatus === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
      else if (oldStatus === 'hidden') this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      else this.stats.pending = Math.max(0, this.stats.pending - 1);
      this.recordsById.delete(record.id);
      this.nodeRecords.delete(node);
      this.stats.detected = Math.max(0, this.stats.detected - 1);
      if (oldStatus === 'hidden' && this.visibilityWatcher) {
        this.visibilityWatcher.remove({ record });
      }
    }

    _markRecordStale(record) {
      if (!record || !this.recordsById.has(record.id)) return;
      this.recordsById.delete(record.id);
      this._unobserveLazy(record.node);
      if (record.status === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
      else if (record.status === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
      else if (record.status === 'hidden') this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      else this.stats.pending = Math.max(0, this.stats.pending - 1);
      this.stats.detected = Math.max(0, this.stats.detected - 1);
      if (this.nodeRecords.get(record.node) === record) this.nodeRecords.delete(record.node);
      if (record.status === 'hidden' && this.visibilityWatcher) this.visibilityWatcher.remove({ record });
    }

    _priorityForElement(element, base) {
      base = base || 0;
      if (!element || !element.getBoundingClientRect) return base + 1000000;
      try {
        // 用文档绝对 Y 坐标做优先级：严格从上往下翻译。
        const rect = element.getBoundingClientRect();
        if (!rect || (rect.width <= 0 && rect.height <= 0)) return base + 1000000;
        const y = rect.top + (root.scrollY || root.pageYOffset || 0);
        return base + Math.max(0, y);
      } catch (e) {
        return base + 1000000;
      }
    }

    /**
     * 是否处于"当前视口附近"（上下各扩约 0.8 屏）。视口外的内容走懒翻译，
     * 等滚动接近时再入队，避免为用户根本没看到的几千个节点浪费算力。
     */
    _nearViewport(el) {
      try {
        const r = el.getBoundingClientRect();
        if (!r) return true;
        const vh = root.innerHeight || 800;
        return r.bottom > -vh * 0.8 && r.top < vh * 1.8;
      } catch (e) {
        return true;
      }
    }

    /**
     * 活跃会话下统一入队入口：视口附近立即翻译；远处注册懒观察，
     * 滚动接近时自动入队（保持全局从上往下的顺序）。
     */
    _queueRecordByVisibility(record, el) {
      if (!this.sessionActive && !this.publicSettings.autoTranslateNew) {
        record.status = 'idle';
        return false;
      }
      if (this._nearViewport(el) || typeof IntersectionObserver !== 'function') {
        this.stats.pending += 1;
        record.lastError = '';
        this._enqueueRecord(record, this._priorityForElement(el));
        return true;
      }
      record.status = 'idle';
      this._observeLazy(el, record);
      return false;
    }

    _ensureLazyWatcher() {
      if (this.lazyWatcher || typeof IntersectionObserver !== 'function') return;
      this.lazyWatcher = new IntersectionObserver((entries) => {
        let woke = false;
        for (const entry of entries) {
          this.lazyWatcher.unobserve(entry.target);
          const record = this.lazyPending.get(entry.target);
          this.lazyPending.delete(entry.target);
          if (!entry.isIntersecting) continue;
          if (!record || !this.recordsById.has(record.id)) continue;
          if (record.status !== 'idle') continue;
          if (!record.node || !record.node.parentElement) continue;
          if (!this.sessionActive) continue; // 会话已停：保持 idle，下次激活时接管。
          woke = true;
          this.stats.pending += 1;
          record.lastError = '';
          this._enqueueRecord(record, this._priorityForElement(record.node.parentElement));
        }
        if (woke) this._flushPendingSoon(120);
      }, { rootMargin: '80% 0px' });
    }

    _observeLazy(el, record) {
      this._ensureLazyWatcher();
      if (!this.lazyWatcher) {
        // 环境不支持 IntersectionObserver：退回立即翻译。
        this.stats.pending += 1;
        record.lastError = '';
        this._enqueueRecord(record, this._priorityForElement(el));
        return;
      }
      this.lazyPending.set(el, record);
      this.lazyWatcher.observe(el);
    }

    _unobserveLazy(node) {
      const el = node && node.parentElement;
      if (el && this.lazyPending.has(el)) {
        this.lazyPending.delete(el);
        try { if (this.lazyWatcher) this.lazyWatcher.unobserve(el); } catch (e) { /* ignore */ }
      }
    }

    /* ------------------------------------------------------------------ */
    /* 队列 / 批处理                                                       */
    /* ------------------------------------------------------------------ */
    _shouldAutoEnqueue() {
      if (!this.publicSettings) return false;
      if (this.publicSettings.autoTranslateNew) return true;
      // 用户已显式启动本页翻译会话（处于"显示译文"状态）：
      // 展开/滚动新进入可视区的内容一律自动翻译，对齐浏览器自带翻译的行为。
      // autoTranslateDynamic 只影响未开启会话时后台动态内容的自动翻译。
      return !!this.sessionActive;
    }

    _enqueueRecord(record, priority) {
      if (!record || record.status === 'translated') return;
      if (record.status === 'failed') {
        this.stats.failed = Math.max(0, this.stats.failed - 1);
        this.stats.pending += 1;
      } else if (record.status !== 'pending' && record.status !== 'translating' && record.status !== 'idle') {
        return;
      }
      record.status = 'pending';
      record.lastError = '';
      if (record.partCount > 1 && record.parts && record.parts.size) record.parts.clear();

      const parts = splitLongText(record.originalCore, this.publicSettings.maxTextLength);
      record.partCount = parts.length;
      record.parts = new Map();

      for (let i = 0; i < parts.length; i += 1) {
        const item = {
          id: `i${++this.itemCounter}`,
          recordId: record.id,
          partIndex: i,
          partCount: parts.length,
          text: parts[i],
          priority: priority === undefined ? 100000 : priority + i,
          order: this.itemCounter,
          record
        };
        this.itemsById.set(item.id, item);
        this.pendingItems.push(item);
      }
      this._flushPendingSoon(120);
    }

    _activateIdleRecords() {
      const idle = Array.from(this.recordsById.values()).filter((r) => r.status === 'idle');
      for (const record of idle) {
        if (!record.node || !record.node.isConnected) {
          this._markRecordStale(record);
          continue;
        }
        const el = record.node.parentElement;
        if (!el || !dom.isNodeVisible(el)) continue;
        this._queueRecordByVisibility(record, el);
      }
    }

    _retryFailedRecords() {
      const failed = Array.from(this.recordsById.values()).filter((r) => r.status === 'failed');
      for (const record of failed) {
        if (!record.node || !record.node.isConnected) {
          this._markRecordStale(record);
          continue;
        }
        const el = record.node.parentElement;
        if (!el || !dom.isNodeVisible(el)) continue;
        this._queueRecordByVisibility(record, el);
      }
    }

    _flushPendingSoon(delay) {
      if (this.pendingFlushTimer) return;
      this.pendingFlushTimer = root.setTimeout(() => {
        this.pendingFlushTimer = null;
        this._flushPending();
      }, delay === undefined ? 150 : delay);
    }

    _flushPending() {
      if (this.pendingFlushTimer) {
        root.clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      if (!this.pendingItems.length || !this.queueStarted || !this.sessionActive) {
        if (!this.sessionActive) this.pendingItems = [];
        return;
      }
      const items = this.pendingItems.filter((item) => {
        const r = item.record;
        return r && r.node && r.node.isConnected && (r.status === 'pending' || r.status === 'translating');
      });
      this.pendingItems = [];

      items.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
      const maxChars = this.publicSettings.maxTextLength;
      const maxItems = this.publicSettings.batchSize;
      let batch = [];
      let chars = 0;

      const pushBatch = () => {
        if (!batch.length) return;
        const task = {
          id: `b${++this.batchCounter}`,
          items: batch,
          priority: batch.reduce((s, it) => s + it.priority, 0) / batch.length,
          parseRecovery: 0,
          createdAt: Date.now()
        };
        this.inflightTasks.set(task.id, task);
        this.queue.enqueue(task, task.priority);
        batch = [];
        chars = 0;
      };

      for (const item of items) {
        const itemChars = item.text.length;
        if (batch.length && (batch.length >= maxItems || chars + itemChars > maxChars)) pushBatch();
        batch.push(item);
        chars += itemChars;
      }
      pushBatch();
    }

    /**
     * 通过 Port 调用 background 的流式翻译。
     * @param {Function} [onReasoning] 收到模型思维链增量时回调 (addedText:string, totalChars:number)
     * @returns Promise<{entries:Map, fullText:string, missing:string[]}>
     */
    _runPortTranslation(task, signal, onEntry, onReasoning) {
      return new Promise((resolve, reject) => {
        let port;
        try {
          port = root.chrome.runtime.connect({ name: 'translation-stream' });
        } catch (err) {
          reject(err);
          return;
        }
        const knownIds = new Set(task.items.map((it) => it.id));
        const parser = new StreamingJsonlParser(knownIds);
        const emitted = new Set();
        let settled = false;

        const finish = (value, isError) => {
          if (settled) return;
          settled = true;
          try { if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ }
          if (isError) reject(value);
          else resolve(value);
        };
        const onAbort = () => {
          const err = new Error('任务已取消');
          err.name = 'AbortError';
          finish(err, true);
          try { port.postMessage({ type: 'cancel', batchId: task.id }); } catch (e) { /* ignore */ }
          try { port.disconnect(); } catch (e) { /* ignore */ }
        };

        port.onMessage.addListener((msg) => {
          if (!msg || msg.batchId !== task.id) return;
          if (msg.type === 'reasoning') {
            // 模型正在输出思维链（未开始正文）。转发增量文本供浮层展示。
            if (onReasoning) {
              try { onReasoning(String(msg.added || ''), Number(msg.total) || 0); } catch (err) { /* ignore */ }
            }
            return;
          }
          if (msg.type === 'progress') {
            const delta = String(msg.delta || '');
            if (delta) {
              const updates = parser.push(delta);
              for (const e of updates) {
                // 完整条目每个 id 只发一次；partial 条目随增量反复发送，直到该 id 完成。
                if (emitted.has(e.id)) continue;
                if (!e.partial) emitted.add(e.id);
                try { onEntry({ id: e.id, text: String(e.text || '') }, false); } catch (err) { logger.warn('onEntry error', err); }
              }
            }
          } else if (msg.type === 'done') {
            const fullText = String(msg.fullText || '');
            const finalUpdates = parser.finalize();
            for (const e of finalUpdates) {
              if (emitted.has(e.id)) continue;
              emitted.add(e.id);
              try { onEntry(e, true); } catch (err) { logger.warn('onEntry error', err); }
            }
            // 兜底解析：某些模型流结束时不输出换行，或输出 JSON 数组/围栏。
            const entries = new Map(parser.getAll());
            try {
              const fallback = parseFullOutput(fullText, knownIds);
              for (const [id, text] of fallback.entries) {
                if (!entries.has(id)) entries.set(id, text);
              }
            } catch (e) { /* ignore */ }
            for (const [id, text] of entries) {
              if (!emitted.has(id)) {
                emitted.add(id);
                try { onEntry({ id, text }, true); } catch (err) { logger.warn('onEntry error', err); }
              }
            }
            const missing = Array.from(knownIds).filter((id) => !entries.has(id));
            finish({ entries, fullText, missing });
            try { port.disconnect(); } catch (e) { /* ignore */ }
          } else if (msg.type === 'error') {
            const err = new Error(msg.error || '翻译 API 返回错误');
            err.code = msg.code || 'API_ERROR';
            finish(err, true);
            try { port.disconnect(); } catch (e) { /* ignore */ }
          }
        });

        port.onDisconnect.addListener(() => {
          if (settled) return;
          let msg = '后台连接已断开（Service Worker 可能重启）';
          try {
            if (root.chrome && root.chrome.runtime && root.chrome.runtime.lastError) {
              msg = root.chrome.runtime.lastError.message || msg;
            }
          } catch (e) { /* ignore */ }
          const err = new Error(msg);
          err.code = 'PORT_DISCONNECTED';
          finish(err, true);
        });

        if (signal) signal.addEventListener('abort', onAbort);
        try {
          port.postMessage({
            type: 'translateBatch',
            batchId: task.id,
            items: task.items.map((it) => ({ id: it.id, text: it.text }))
          });
        } catch (err) {
          finish(err, true);
        }
      });
    }

    /**
     * 执行一个翻译任务：流式进度中实时 render，完成后最终落盘。
     */
    async executeBatch(task, signal) {
      if (!task || !task.items || !task.items.length) return { missing: [] };
      if (this.queue && this.queue._stopped) {
        const err = new Error('翻译队列已停止');
        err.name = 'AbortError';
        throw err;
      }
      const knownIds = new Set(task.items.map((it) => it.id));
      const { entries, missing } = await this._runPortTranslation(task, signal, (entry, final) => {
        this._applyEntry(task, entry, final);
      });

      for (const item of task.items) {
        if (!entries.has(item.id) || !String(entries.get(item.id) || '').trim()) continue;
        this._finalizeRecordIfComplete(item.record, task);
      }

      const finalMissing = Array.from(knownIds).filter((id) => {
        return !entries.has(id) || !String(entries.get(id) || '').trim();
      });
      return { missing: finalMissing.length ? finalMissing : missing };
    }

    _applyEntry(task, entry, final) {
      const item = this.itemsById.get(entry.id);
      if (!item || !item.record) return;
      const record = item.record;
      const text = String(entry.text || '');
      if (!text.trim()) return;
      if (record.status === 'translated') return;
      if (record.status === 'failed') {
        this.stats.failed = Math.max(0, this.stats.failed - 1);
        this.stats.pending += 1;
      }
      record.status = 'translating';
      record.lastError = '';
      if (item.partCount <= 1) {
        record.translatedCore = text;
        record.isPartial = !final;
        this.renderRecord(record);
      } else {
        if (!record.parts) record.parts = new Map();
        record.parts.set(item.partIndex, text);
        // 多段节点：只显示从第 0 段开始连续完成的前缀。
        let prefix = '';
        let continuous = true;
        for (let i = 0; i < record.partCount; i += 1) {
          const part = record.parts.get(i);
          if (part === undefined || part === null || !String(part).trim()) {
            continuous = false;
            break;
          }
          prefix += String(part);
        }
        if (prefix) {
          record.translatedCore = prefix;
          record.isPartial = continuous ? !final : true;
          this.renderRecord(record);
        }
      }
    }

    _finalizeRecordIfComplete(record, task) {
      if (!record || record.status === 'translated') return;
      let finalText = null;
      if (record.partCount <= 1) {
        if (record.translatedCore && record.translatedCore.trim()) finalText = record.translatedCore.trim();
      } else {
        const parts = [];
        for (let i = 0; i < record.partCount; i += 1) {
          const p = record.parts && record.parts.get(i);
          if (p === undefined || p === null || !String(p).trim()) return;
          parts.push(String(p).trim());
        }
        finalText = parts.join('');
      }
      if (!finalText) return;
      if (record.status !== 'translated') {
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.translated += 1;
      }
      record.translatedCore = finalText;
      record.status = 'translated';
      record.isPartial = false;
      record.updatedAt = Date.now();
      record.currentState = 'original';
      this.renderRecord(record);
      this._scheduleCacheSave(record);
    }

    _handleTaskMissing(task, missingIds) {
      if (!missingIds || !missingIds.length) return;
      const missingItems = [];
      for (const id of missingIds) {
        const item = this.itemsById.get(id);
        if (!item || !item.record) continue;
        if (item.record.status === 'translated') continue;
        missingItems.push(item);
      }
      if (!missingItems.length) return;

      if ((task.parseRecovery || 0) < 2) {
        const recovery = {
          id: `b${++this.batchCounter}`,
          items: missingItems,
          priority: (task.priority || 0) + 50,
          parseRecovery: (task.parseRecovery || 0) + 1,
          createdAt: Date.now()
        };
        this.inflightTasks.set(recovery.id, recovery);
        this.queue.enqueue(recovery, recovery.priority);
        logger.warn('batch missing entries, recovery scheduled', task.id, missingIds.length);
        return;
      }

      const affected = new Set(missingItems.map((it) => it.record));
      for (const record of affected) {
        if (record.status === 'translated') continue;
        record.status = 'failed';
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.failed += 1;
        record.lastError = '模型输出缺少对应节点 ID 或输出为空';
        this.renderRecord(record);
      }
      if (affected.size) this.lastError = `${affected.size} 个片段因模型输出格式不完整而失败`;
    }

    _rollbackTaskPartials(task) {
      if (!task) return;
      const records = new Set(task.items.map((it) => it.record).filter(Boolean));
      for (const record of records) {
        if (!record || record.status === 'translated' || record.status === 'failed') continue;
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        record.status = 'pending';
        this.renderRecord(record);
      }
    }

    _markTaskFailed(task, err) {
      const records = new Set(task.items.map((it) => it.record).filter(Boolean));
      for (const record of records) {
        if (!record || record.status === 'translated') continue;
        if (record.status === 'failed') continue;
        record.status = 'failed';
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.failed += 1;
        record.lastError = errorMessage(err);
        this.renderRecord(record);
      }
    }

    /* ------------------------------------------------------------------ */
    /* DOM 渲染（唯一写入口）                                              */
    /* ------------------------------------------------------------------ */
    renderRecord(record) {
      if (!record || !record.node || !record.node.isConnected) {
        if (record) this._markRecordStale(record);
        return;
      }
      const node = record.node;
      let desired;
      if (this.viewMode === 'original' || !record.translatedCore) {
        desired = record.originalFull;
        record.currentState = 'original';
      } else {
        desired = record.leading + record.translatedCore + record.trailing;
        record.currentState = 'translated';
      }
      if (node.nodeValue === desired) {
        record.expectedText = desired;
        return;
      }
      try {
        node.nodeValue = desired;
        record.expectedText = desired;
      } catch (err) {
        logger.warn('render node failed', err, record.id);
      }
    }

    setViewMode(mode) {
      this.viewMode = mode === 'original' ? 'original' : 'translated';
      for (const record of this.recordsById.values()) {
        this.renderRecord(record);
      }
      this._notifyState(true);
    }

    toggleView() {
      this.setViewMode(this.viewMode === 'original' ? 'translated' : 'original');
      return this.viewMode;
    }

    showOriginal() {
      this.setViewMode('original');
      return { ok: true, viewMode: 'original' };
    }

    showTranslated() {
      this.setViewMode('translated');
      return { ok: true, viewMode: 'translated' };
    }

    /* ------------------------------------------------------------------ */
    /* 对外操作                                                            */
    /* ------------------------------------------------------------------ */
    async translatePage() {
      if (!this.publicSettings) await this.init();
      this.sessionActive = true;
      if (!this.queueStarted || !this.queue) this._createQueue();
      this.queue.start();
      this._retryFailedRecords();
      this._activateIdleRecords();
      this._flushPending();
      await this.scanPage({ source: 'user', enqueue: true, priorityBase: 0 });
      this._notifyState(true);
    }

    /**
     * 仅清除本页翻译缓存（内存 + IndexedDB 持久层），并把已翻译节点复位为原文。
     * 不自动重新翻译；需要重译时用户再点「翻译当前网页」。
     */
    async clearPageCache() {
      this.hashCache.clear();
      this.fingerprintCache.clear();
      if (this.cacheSaveTimer) {
        root.clearTimeout(this.cacheSaveTimer);
        this.cacheSaveTimer = null;
      }
      this.cacheSaveBuffer = [];
      try {
        await this._send({ type: 'cache.clearPage', pageKey: this.pageKey });
      } catch (err) {
        logger.warn('clear page cache failed', err);
      }

      // 停掉进行中的任务，避免旧结果写回复位后的节点。
      await this.stopTranslation();
      this.lastError = '';

      const records = Array.from(this.recordsById.values());
      for (const record of records) {
        if (!record || !record.node) continue;
        if (!record.node.isConnected) continue;
        if (record.status === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
        else if (record.status === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
        else if (record.status === 'hidden') this.stats.hidden = Math.max(0, this.stats.hidden - 1);
        else this.stats.pending = Math.max(0, this.stats.pending - 1);
        record.translatedCore = null;
        record.isPartial = false;
        record.fromCache = false;
        record.cacheId = null;
        record.lastError = '';
        if (record.parts) record.parts.clear();
        record.status = 'idle';
        record.currentState = 'original';
        this.renderRecord(record);
      }
      this._notifyState(true);
      return { ok: true };
    }

    async stopTranslation() {
      this._abortSelection();
      if (this.scanAbort) this.scanAbort.abort();
      this.sessionActive = false;
      this.pendingItems = [];
      if (this.pendingFlushTimer) {
        root.clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      const tasks = Array.from(this.inflightTasks.values());
      for (const task of tasks) this._rollbackTaskPartials(task);
      if (this.queue) await this.queue.stop();
      this.lastError = '翻译已停止';
      this._notifyState(true);
    }

    _abortSelection() {
      if (this.selectionAbort) {
        try { this.selectionAbort.abort(); } catch (e) { /* ignore */ }
        this.selectionAbort = null;
      }
    }

    _sleepCancellable(ms, signal) {
      return new Promise((resolve) => {
        if (signal && signal.aborted) { resolve(); return; }
        const timer = root.setTimeout(() => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          root.clearTimeout(timer);
          resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort);
      });
    }

    async translateSelection(preferredText) {
      let text = String(preferredText || '').trim();
      if (!text) {
        try { text = String(root.getSelection() ? root.getSelection().toString() : '').trim(); } catch (e) { text = ''; }
      }
      if (!text) {
        this.lastError = '未选中任何文本';
        this._notifyState(true);
        return { ok: false, error: this.lastError };
      }

      // 同一时间只允许一个选区翻译任务；新任务取消旧任务。
      this._abortSelection();
      const abortController = new AbortController();
      this.selectionAbort = abortController;
      const signal = abortController.signal;

      const overlay = this._showSelectionOverlay(text);
      overlay.onCancel = () => abortController.abort();

      // 关键：按换行把选区拆成独立翻译条目，译文再按原始布局拼回。
      // 模型经常无视"保留换行"的指令（JSONL 单行约束与字符串内换行天然冲突），
      // 因此换行结构由扩展自己恢复，不依赖模型自觉。
      const layout = []; // {t:'br'} | {t:'item', item}
      const items = [];
      const paragraphs = String(text).split('\n');
      paragraphs.forEach((rawSeg, segIndex) => {
        if (segIndex > 0) layout.push({ t: 'br' });
        const seg = rawSeg.replace(/\r$/, '');
        if (!seg.trim()) return;
        for (const chunk of splitLongText(seg, this.publicSettings.maxTextLength)) {
          const item = {
            id: `sel-${Date.now()}-${items.length}`,
            recordId: null,
            partIndex: items.length,
            partCount: 1,
            text: chunk,
            priority: items.length,
            order: items.length,
            translated: undefined,
            record: null
          };
          items.push(item);
          layout.push({ t: 'item', item });
        }
      });
      const task = { id: `sel-${Date.now()}`, items, priority: 0, parseRecovery: 0 };

      /**
       * 按布局重排译文。stopAtMissing=true 时只输出连续完成的前缀（流式显示）。
       */
      const joinLayout = (stopAtMissing, entriesMap) => {
        let out = '';
        for (const l of layout) {
          if (l.t === 'br') { out += '\n'; continue; }
          const fromEntry = entriesMap ? entriesMap.get(l.item.id) : undefined;
          const t = (fromEntry !== undefined && fromEntry !== null) ? String(fromEntry) : l.item.translated;
          if (t === undefined || t === null || !String(t).trim()) {
            if (stopAtMissing) break;
            continue;
          }
          out += t;
        }
        return out;
      };

      let attempt = 0;
      let lastErr = null;
      while (attempt <= 3) {
        if (signal.aborted) break;
        try {
          const { entries, missing } = await this._runPortTranslation(task, signal, (entry) => {
            // 流式：partial / 完整条目都实时更新浮层。
            const idx = items.findIndex((it) => it.id === entry.id);
            if (idx >= 0) {
              items[idx].translated = entry.text;
            }
            overlay.updateTranslation(joinLayout(true));
          }, (addedText, totalChars) => {
            overlay.setThinking(addedText, totalChars);
          });
          if (signal.aborted) throw this._makeAbortError();
          const parts = joinLayout(false, entries);
          if (!parts.trim() || missing.length) throw new Error('模型没有返回完整译文');
          overlay.finish(parts.replace(/\n{3,}/g, '\n\n').trim());
          this.selectionAbort = null;
          return { ok: true, translated: parts.trim() };
        } catch (err) {
          lastErr = err;
          if (signal.aborted || isAbortError(err)) {
            overlay.setError('翻译已停止。');
            this.selectionAbort = null;
            return { ok: false, error: '翻译已停止', aborted: true };
          }
          attempt += 1;
          if (attempt > 3) break;
          overlay.setError(`翻译失败，正在重试 ${attempt}/3：${errorMessage(err)}`);
          await this._sleepCancellable(Math.min(8000, 500 * Math.pow(2, attempt - 1)), signal);
        }
      }
      this.selectionAbort = null;
      if (signal.aborted) {
        overlay.setError('翻译已停止。');
        return { ok: false, error: '翻译已停止', aborted: true };
      }
      overlay.setError(`翻译失败（已重试 ${attempt - 1 < 0 ? 0 : attempt} 次）：${errorMessage(lastErr)}\n可关闭浮层后重新选择文本再试。`);
      this.lastError = `选中文本翻译失败：${errorMessage(lastErr)}`;
      this._notifyState(true);
      return { ok: false, error: this.lastError };
    }

    _makeAbortError() {
      const err = new Error('任务已停止');
      err.name = 'AbortError';
      return err;
    }

    /* ------------------------------------------------------------------ */
    /* 选区翻译浮层                                                        */
    /* ------------------------------------------------------------------ */
    _showSelectionOverlay(originalText) {
      if (this.selectionOverlay && this.selectionOverlay.host && this.selectionOverlay.host.isConnected) {
        this.selectionOverlay.host.remove();
      }
      const host = root.document.createElement('div');
      host.setAttribute('data-ai-translator-overlay', '1');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;max-width:420px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = root.document.createElement('style');
      style.textContent = `
        :host{all:initial}
        .card{box-sizing:border-box;background:#fff;color:#111;border:1px solid #d6d9e0;border-radius:10px;box-shadow:0 12px 34px rgba(0,0,0,.22);padding:12px;font:13px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-height:calc(100vh - 16px);overflow:auto;resize:both;min-width:320px;min-height:150px;max-width:min(1600px,96vw);display:flex;flex-direction:column}
        .head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;cursor:move;user-select:none;touch-action:none;flex:0 0 auto}
        .head:active{filter:brightness(0.97)}
        .title{font-weight:600;color:#0b57d0}
        .x{cursor:pointer;border:none;background:#f1f3f7;border-radius:6px;width:24px;height:24px;line-height:22px;padding:0}
        details.orig-block{margin-bottom:8px;background:#f7f8fa;border-radius:6px;padding:6px 8px;flex:0 0 auto}
        details.orig-block>summary{cursor:pointer;color:#666;font-size:12px;user-select:none;list-style:none}
        details.orig-block>summary::-webkit-details-marker{display:none}
        details.orig-block>summary::before{content:'▸ ';}
        details.orig-block[open]>summary::before{content:'▾ ';}
        .orig{max-height:150px;overflow:auto;white-space:pre-wrap;color:#444;margin-top:6px;padding-right:4px}
        details.think-block{margin-bottom:8px;background:#fffaf0;border:1px solid #f0e2c4;border-radius:6px;padding:6px 8px;flex:0 0 auto}
        details.think-block:not([open]){padding:6px 8px}
        details.think-block>summary{cursor:pointer;color:#8a6d1a;font-size:12px;user-select:none;list-style:none}
        details.think-block>summary::-webkit-details-marker{display:none}
        details.think-block>summary::before{content:'🧠 '}
        .think-body{max-height:180px;overflow:auto;white-space:pre-wrap;color:#7a6a45;font-size:12px;line-height:1.5;margin-top:6px}
        .trans{flex:1 1 auto;min-height:120px;overflow:auto;background:#eef6ff;border-radius:6px;padding:8px;white-space:pre-wrap;color:#0b2545}
        .err{color:#b3261e;white-space:pre-wrap;flex:0 0 auto}
        .meta{color:#666;font-size:12px;margin-top:6px;margin-bottom:4px;flex:0 0 auto}
      `;
      const card = root.document.createElement('div');
      card.className = 'card';
      const head = root.document.createElement('div');
      head.className = 'head';
      const title = root.document.createElement('div');
      title.className = 'title';
      title.textContent = 'AI 翻译选中文本';
      const close = root.document.createElement('button');
      close.className = 'x';
      close.textContent = '✕';
      close.title = '停止并关闭';
      let cancelHandler = null;
      const origBlock = root.document.createElement('details');
      origBlock.className = 'orig-block';
      const origSummary = root.document.createElement('summary');
      origSummary.textContent = `原文（${originalText.length} 字，点击展开）`;
      const orig = root.document.createElement('div');
      orig.className = 'orig';
      orig.textContent = originalText;
      origBlock.append(origSummary, orig);

      // 思考过程：模型输出思维链时实时贴出，支持折叠；译文开始后自动收起。
      const thinkBlock = root.document.createElement('details');
      thinkBlock.className = 'think-block';
      const thinkSummary = root.document.createElement('summary');
      thinkSummary.textContent = '思考过程';
      const thinkBody = root.document.createElement('div');
      thinkBody.className = 'think-body';
      thinkBlock.append(thinkSummary, thinkBody);

      const transLabel = root.document.createElement('div');
      transLabel.className = 'meta';
      transLabel.textContent = '译文（流式更新，点 ✕ 可停止，按住标题栏可拖动）';
      const trans = root.document.createElement('div');
      trans.className = 'trans';
      trans.textContent = '翻译中…';
      const err = root.document.createElement('div');
      err.className = 'err';
      card.append(head, origBlock, thinkBlock, transLabel, trans, err);
      head.append(title, close);
      shadow.append(style, card);
      close.addEventListener('click', () => {
        if (cancelHandler) { try { cancelHandler(); } catch (e) { /* ignore */ } }
        host.remove();
      });

      let rect = null;
      try {
        const sel = root.getSelection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0).getBoundingClientRect();
          if (r && (r.width || r.height)) rect = r;
        }
      } catch (e) { /* ignore */ }
      if (!rect) rect = { top: Math.max(80, root.innerHeight / 3), left: Math.max(16, root.innerWidth / 4), bottom: 0, right: 0 };

      // 先挂载，量出实际尺寸后再定位：优先放在选区下方；放不下翻转到上方；
      // 上下都放不下则贴视口边缘，保证卡片永远完整可见。
      host.style.visibility = 'hidden';
      (root.document.body || root.document.documentElement).appendChild(host);
      const margin = 8;
      const vw = Math.max(240, root.innerWidth || 900);
      const vh = Math.max(200, root.innerHeight || 600);
      const place = () => {
        let cardW = 436;
        let cardH = 280;
        try {
          const cr = card.getBoundingClientRect();
          if (cr && cr.width > 0) {
            cardW = cr.width;
            cardH = Math.min(cr.height, vh - margin * 2);
          }
        } catch (e) { /* ignore */ }
        let left = rect.left || margin;
        left = Math.min(Math.max(margin, left), Math.max(margin, vw - cardW - margin));
        const anchorBottom = (rect.bottom && rect.bottom > 0) ? rect.bottom : (rect.top || 80);
        const anchorTop = (rect.top && rect.top > 0) ? rect.top : anchorBottom - 20;
        let top = anchorBottom + margin;
        if (top + cardH > vh - margin) {
          const above = anchorTop - margin - cardH;
          top = above >= margin ? above : Math.max(margin, vh - margin - cardH);
        }
        host.style.left = left + 'px';
        host.style.top = top + 'px';
      };
      place();
      host.style.visibility = '';

      // 记住用户拉伸后的卡片尺寸；下次打开选区翻译时自动恢复。
      try {
        if (root.chrome && root.chrome.storage && root.chrome.storage.local) {
          const SIZE_KEY = 'selectionOverlaySize';
          root.chrome.storage.local.get(SIZE_KEY, (d) => {
            const s = d && d[SIZE_KEY];
            if (s && Number(s.width) >= 320 && Number(s.height) >= 150) {
              card.style.width = Math.round(Number(s.width)) + 'px';
              card.style.height = Math.round(Number(s.height)) + 'px';
              try { place(); } catch (e) { /* ignore */ }
            }
          });
          let sizeSaveTimer = null;
          if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => {
              if (sizeSaveTimer) clearTimeout(sizeSaveTimer);
              sizeSaveTimer = setTimeout(() => {
                try {
                  const r = card.getBoundingClientRect();
                  if (r.width >= 320 && r.height >= 150) {
                    root.chrome.storage.local.set({
                      [SIZE_KEY]: { width: Math.round(r.width), height: Math.round(r.height) }
                    }, () => {});
                  }
                } catch (e) { /* ignore */ }
              }, 500);
            });
            ro.observe(card);
          }
        }
      } catch (e) { /* ignore */ }

      // 标题栏拖动。
      let dragState = null;
      head.addEventListener('pointerdown', (ev) => {
        if (ev.target === close) return;
        const hr = host.getBoundingClientRect();
        dragState = { dx: ev.clientX - hr.left, dy: ev.clientY - hr.top };
        try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        ev.preventDefault();
      });
      head.addEventListener('pointermove', (ev) => {
        if (!dragState) return;
        const x = Math.min(Math.max(4, ev.clientX - dragState.dx), Math.max(4, vw - 60));
        const y = Math.min(Math.max(4, ev.clientY - dragState.dy), Math.max(4, vh - 40));
        host.style.left = x + 'px';
        host.style.top = y + 'px';
      });
      const endDrag = () => { dragState = null; };
      head.addEventListener('pointerup', endDrag);
      head.addEventListener('pointercancel', endDrag);

      const TRANSLATE_LABEL = '译文（流式更新，点 ✕ 可停止，按住标题栏可拖动）';
      const THINK_TAIL_LIMIT = 4000; // 只保留最近 4000 字，防止超长思维链撑爆 DOM
      let thinkingShown = false;
      let thinkTotal = 0;
      let thinkingActive = false;
      const showTranslateLabel = () => {
        if (thinkingShown) {
          thinkingShown = false;
          transLabel.textContent = TRANSLATE_LABEL;
        }
        if (thinkingActive) {
          // 译文开始输出：自动收起思考过程，仍可点击展开查看。
          thinkingActive = false;
          thinkBlock.open = false;
        }
      };
      const overlay = {
        host,
        trans,
        err,
        set onCancel(fn) { cancelHandler = fn; },
        get onCancel() { return cancelHandler; },
        /** 模型思维链增量：贴出思考过程原文，自动展开并滚动到底部。 */
        setThinking(addedText, totalChars) {
          if (addedText) {
            thinkingActive = true;
            thinkBlock.open = true;
            thinkTotal = totalChars || (thinkTotal + addedText.length);
            thinkSummary.textContent = `思考过程（${thinkTotal} 字）`;
            const merged = thinkBody.textContent + addedText;
            thinkBody.textContent = merged.length > THINK_TAIL_LIMIT
              ? '…' + merged.slice(-THINK_TAIL_LIMIT)
              : merged;
            thinkBody.scrollTop = thinkBody.scrollHeight;
          } else {
            thinkingShown = true;
            transLabel.textContent = `⏳ 模型思考中…（译文将在思考结束后流式输出，点 ✕ 可停止）`;
          }
        },
        updateTranslation(text) {
          if (text) {
            showTranslateLabel();
            trans.textContent = text;
          }
        },
        finish(text) {
          showTranslateLabel();
          if (thinkTotal > 0) {
            thinkSummary.textContent = `思考过程（共 ${thinkTotal} 字，点击查看）`;
          }
          if (text) trans.textContent = text;
          else trans.textContent = '(空译文)';
        },
        setError(message) {
          err.textContent = message || '';
        }
      };
      this.selectionOverlay = overlay;
      return overlay;
    }

    /* ------------------------------------------------------------------ */
    /* 动态 DOM                                                            */
    /* ------------------------------------------------------------------ */
    _handleMutatedTextNodes(textNodes) {
      if (!textNodes || !textNodes.length) return;
      for (const node of textNodes) {
        if (!node || !node.isConnected) continue;
        if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim()) continue;
        if (dom.findExcludedAncestor(node, this.publicSettings)) continue;
        const existing = this.nodeRecords.get(node);
        if (existing) {
          if (node.nodeValue !== existing.expectedText) {
            this._handleKnownNode(node, existing, { enqueue: this._shouldAutoEnqueue() });
          }
          continue;
        }
        // 新增节点：低优先级处理，避免与全页扫描竞争。
        this.processTextNode(node, { enqueue: this._shouldAutoEnqueue(), priorityBase: 50000 });
      }
      this._flushPendingSoon(200);
    }

    _scanDynamicRootsSoon(roots) {
      if (!roots || !roots.length) return;
      for (const r of roots) {
        if (!this.dynamicRoots.includes(r)) this.dynamicRoots.push(r);
      }
      if (this.dynamicRootsTimer) root.clearTimeout(this.dynamicRootsTimer);
      this.dynamicRootsTimer = root.setTimeout(() => {
        this.dynamicRootsTimer = null;
        this._runDynamicScans();
      }, 220);
    }

    async _runDynamicScans() {
      if (this.dynamicScanRunning) return;
      this.dynamicScanRunning = true;
      try {
        while (this.dynamicRoots.length) {
          const current = this.dynamicRoots.splice(0, 3);
          for (const subtree of current) {
            if (!subtree || !subtree.isConnected) continue;
            await pageScanner.scanTextNodes(subtree, {
              settings: this.publicSettings,
              chunkSize: 100,
              timeBudget: 10,
              onNode: (node) => this.processTextNode(node, { enqueue: this._shouldAutoEnqueue(), priorityBase: 60000 })
            });
          }
          this._flushPending();
          await pageScanner.yieldToUI();
        }
      } finally {
        this.dynamicScanRunning = false;
        this._notifyState(true);
      }
    }

    _handleHiddenCandidateVisible(entry) {
      const record = entry.record;
      if (!record || !this.recordsById.has(record.id)) {
        if (entry) this.visibilityWatcher.remove(entry);
        return;
      }
      if (record.status !== 'hidden') return;
      const node = record.node;
      if (!node || !node.isConnected) {
        this._markRecordStale(record);
        return;
      }
      this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      const el = node.parentElement;
      record.status = 'idle';
      if (this._shouldAutoEnqueue() && el) {
        this._queueRecordByVisibility(record, el);
      }
      this._notifyState();
    }

    /* ------------------------------------------------------------------ */
    /* 状态                                                                */
    /* ------------------------------------------------------------------ */
    getState() {
      let status = 'idle';
      const queueActive = this.queue ? this.queue.activeCount : 0;
      const queueSize = this.queue ? this.queue.size : 0;
      if (this.scanning) status = 'scanning';
      else if (queueActive > 0 || queueSize > 0) status = 'translating';
      else if (this.stats.failed > 0 && this.sessionActive) status = 'error';
      else if (this.sessionActive && this.stats.pending === 0) status = 'completed';
      return {
        ok: true,
        pageUrl: this.pageUrl,
        pageTitle: this.pageTitle,
        pageKey: this.pageKey,
        domain: this.domain,
        status,
        viewMode: this.viewMode,
        sessionActive: this.sessionActive,
        detected: this.stats.detected,
        translated: this.stats.translated,
        pending: this.stats.pending,
        failed: this.stats.failed,
        hidden: this.stats.hidden,
        cacheHits: this.stats.cacheHits,
        queueSize,
        queueActive,
        lastError: this.lastError,
        settings: {
          targetLanguage: this.publicSettings && this.publicSettings.targetLanguage,
          model: this.publicSettings && this.publicSettings.model,
          streaming: this.publicSettings && this.publicSettings.streaming,
          autoTranslateDynamic: this.publicSettings && this.publicSettings.autoTranslateDynamic,
          autoTranslateNew: this.publicSettings && this.publicSettings.autoTranslateNew,
          cacheEnabled: this.publicSettings && this.publicSettings.cacheEnabled
        }
      };
    }

    /**
     * 队列明细：进行中 / 等待中任务列表，供弹窗二级页面展示。
     * 只返回轻量摘要（条数、字符数、原文预览），不携带完整文本。
     */
    getQueueDetail() {
      const summarize = (task) => {
        if (!task || !Array.isArray(task.items) || !task.items.length) return null;
        let chars = 0;
        let preview = '';
        for (const it of task.items) {
          const t = String((it && it.text) || '');
          chars += t.length;
          if (!preview && t.trim()) preview = t.trim();
        }
        return {
          id: task.id,
          items: task.items.length,
          chars,
          attempt: Number(task.attempt) || 0,
          preview: preview.length > 120 ? preview.slice(0, 120) + '…' : preview
        };
      };
      const active = Array.from(this.inflightTasks.values()).map(summarize).filter(Boolean);
      const waiting = (this.queue && this.queue.snapshotWaiting ? this.queue.snapshotWaiting() : [])
        .map(summarize).filter(Boolean);
      return {
        ok: true,
        active,
        waiting,
        buffered: this.pendingItems.length, // 尚未打包成批的待翻译条目
        sessionActive: !!this.sessionActive
      };
    }

    _notifyState(force) {
      const state = this.getState();
      if (this.stateReportTimer) return;
      const send = () => {
        this.stateReportTimer = null;
        try {
          if (root.chrome && root.chrome.runtime && root.chrome.runtime.sendMessage) {
            root.chrome.runtime.sendMessage({ type: 'state.report', state }, () => {
            void root.chrome.runtime.lastError;
          });
          }
        } catch (e) { /* ignore */ }
      };
      if (force) send();
      else {
        this.stateReportTimer = root.setTimeout(send, 250);
      }
    }
  }

  NS.contentController = { ContentController };
})(typeof globalThis !== 'undefined' ? globalThis : this);
