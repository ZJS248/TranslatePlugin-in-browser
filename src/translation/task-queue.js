/**
 * 并发受限的翻译任务队列（Worker Pool）。
 * - 小顶堆按优先级调度
 * - 最多 concurrency 个任务同时执行
 * - 指数退避 + 抖动重试
 * - stop() 会中止所有正在执行的任务，并清空等待队列
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { PriorityQueue } = (NS.priority || {});

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  class TranslationTaskQueue {
    constructor(options) {
      options = options || {};
      this.concurrency = Math.max(1, Number(options.concurrency) || 2);
      this.maxRetries = Math.max(0, Number(options.maxRetries) === 0 ? 0 : Number(options.maxRetries) || 3);
      this.backoffBase = Number(options.backoffBase) || 600;
      this.executeTask = options.executeTask; // async (task) => ({ missing: [] })
      this.onTaskDone = options.onTaskDone || (() => {});
      this.onTaskFinalError = options.onTaskFinalError || (() => {});
      this.onTaskAttemptError = options.onTaskAttemptError || (() => {});
      this.onIdle = options.onIdle || (() => {});

      this._queue = new PriorityQueue();
      this._active = new Map(); // task.id -> {task, controller}
      this._running = false;
      this._stopped = false;
      this._seq = 0;
      this._pumping = false;
      this._taskCounter = 0;
    }

    get size() {
      return this._queue.size;
    }

    get activeCount() {
      return this._active.size;
    }

    /**
     * 等待中任务快照（按即将执行的顺序）。供队列明细页展示。
     */
    snapshotWaiting() {
      return this._queue.snapshot();
    }

    get isRunning() {
      return this._running && !this._stopped;
    }

    start() {
      if (this._running && !this._stopped) return;
      this._running = true;
      this._stopped = false;
      this._pump();
    }

    async stop() {
      this._stopped = true;
      this._running = false;
      this._queue.clear();
      const active = Array.from(this._active.values());
      for (const item of active) {
        try {
          item.controller.abort();
        } catch (e) {
          // ignore
        }
      }
      // 等待活动任务真正结束，避免 DOM 写入悬空。
      await Promise.race([
        Promise.allSettled(active.map((item) => item.promise)),
        sleep(1500)
      ]);
      this._active.clear();
      this._maybeIdle();
    }

    enqueue(task, priority) {
      if (this._stopped) return;
      if (!task || !task.id) throw new Error('task 必须包含 id');
      this._seq += 1;
      task.enqueueOrder = this._seq;
      this._queue.enqueue(priority === undefined ? task.priority || 0 : priority, this._seq, task);
      this._pump();
    }

    _pump() {
      if (this._pumping) return;
      this._pumping = true;
      Promise.resolve()
        .then(() => this._drain())
        .catch((err) => {
          if (NS.logger) NS.logger.error('task queue pump error', err);
        })
        .finally(() => {
          this._pumping = false;
          if (this._running && !this._stopped && (this._active.size < this.concurrency) && !this._queue.isEmpty()) {
            this._pump();
          }
        });
    }

    async _drain() {
      while (this._running && !this._stopped && this._active.size < this.concurrency && !this._queue.isEmpty()) {
        const task = this._queue.dequeue();
        if (!task) break;
        const controller = new AbortController();
        const entry = { task, controller };
        this._active.set(task.id, entry);
        const promise = this._runTask(task, controller)
          .catch((err) => {
            if (NS.logger) NS.logger.warn('task crashed unexpectedly', task.id, err);
          })
          .finally(() => {
            this._active.delete(task.id);
            this._maybeIdle();
            if (this._running && !this._stopped) this._pump();
          });
        entry.promise = promise;
      }
    }

    async _runTask(task, controller) {
      let attempt = 0;
      while (!this._stopped && attempt <= this.maxRetries) {
        task.attempt = attempt;
        task.controller = controller;
        try {
          const result = await this.executeTask(task, controller.signal);
          this.onTaskDone(task, result || { missing: [] });
          return;
        } catch (err) {
          const aborted = this._stopped || controller.signal.aborted || (err && err.name === 'AbortError');
          attempt += 1;
          if (aborted || attempt > this.maxRetries) {
            if (!aborted) {
              try { this.onTaskFinalError(task, err); } catch (e) { /* ignore */ }
            }
            return;
          }
          try { this.onTaskAttemptError(task, err, attempt); } catch (e) { /* ignore */ }
          const backoff = Math.min(10000, this.backoffBase * Math.pow(2, attempt - 1));
          const jitter = Math.floor(Math.random() * Math.min(1000, backoff * 0.4));
          await sleep(backoff + jitter);
        }
      }
    }

    _maybeIdle() {
      if (this._active.size === 0 && this._queue.isEmpty()) {
        try { this.onIdle(); } catch (e) { /* ignore */ }
      }
    }
  }

  NS.translation = NS.translation || {};
  NS.translation.TranslationTaskQueue = TranslationTaskQueue;
})(typeof globalThis !== 'undefined' ? globalThis : this);
