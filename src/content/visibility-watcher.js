/**
 * 隐藏内容可见性监视器。
 *
 * 初始扫描时不翻译隐藏节点，只把它们登记为候选。这里使用低频轮询 +
 * requestIdleCallback 分批检查，比给上万个候选节点逐一挂 IntersectionObserver
 * 更可控，也不会在初次加载时拖慢页面。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const dom = NS.dom;

  class VisibilityWatcher {
    constructor(options) {
      this.onVisible = options.onVisible || (() => {});
      this.intervalMs = Number(options.intervalMs) || 1200;
      this.chunkSize = Number(options.chunkSize) || 220;
      this._candidates = new Set();
      this._timer = null;
      this._running = false;
      this._checking = false;
    }

    get size() {
      return this._candidates.size;
    }

    start() {
      if (this._running) return;
      this._running = true;
      this._timer = root.setInterval(() => this._scheduleCheck(), this.intervalMs);
      // 启动后先快速检查一次，覆盖已经变成可见但尚未轮询到的情况。
      this._scheduleCheck(250);
    }

    stop() {
      this._running = false;
      if (this._timer) root.clearInterval(this._timer);
      this._timer = null;
      this._candidates.clear();
    }

    add(entry) {
      if (!entry || !entry.element) return;
      this._candidates.add(entry);
    }

    remove(entry) {
      this._candidates.delete(entry);
    }

    clear() {
      this._candidates.clear();
    }

    /**
     * 立即触发一次可见性检查（内部 250ms 节流）。供滚动/展开等用户交互
     * 唤醒使用，避免干等到下一个轮询周期。
     */
    checkNow() {
      if (!this._running || !this._candidates.size) return;
      const ts = Date.now();
      if (this._lastCheckNow && ts - this._lastCheckNow < 250) return;
      this._lastCheckNow = ts;
      this._scheduleCheck();
    }

    _scheduleCheck(delay) {
      if (this._checking) return;
      const run = () => {
        if (!this._running || this._checking) return;
        this._checking = true;
        if (typeof root.requestIdleCallback === 'function') {
          root.requestIdleCallback(() => this._checkSlice(0), { timeout: 200 });
        } else {
          this._checkSlice(0);
        }
      };
      if (delay) root.setTimeout(run, delay);
      else run();
    }

    _checkSlice(startIndex) {
      const candidates = Array.from(this._candidates);
      if (startIndex >= candidates.length) {
        this._checking = false;
        return;
      }
      const deadline = typeof performance !== 'undefined' && performance.now ? performance.now() + 10 : Date.now() + 10;
      const end = Math.min(candidates.length, startIndex + this.chunkSize);
      for (let i = startIndex; i < end; i += 1) {
        const entry = candidates[i];
        if (!entry || !entry.element) {
          this._candidates.delete(entry);
          continue;
        }
        if (!entry.element.isConnected) {
          this._candidates.delete(entry);
          continue;
        }
        let visible = false;
        try {
          visible = dom.isNodeVisible(entry.element);
        } catch (e) {
          visible = false;
        }
        if (visible) {
          this._candidates.delete(entry);
          try { this.onVisible(entry); } catch (e) { if (NS.logger) NS.logger.error('visibility onVisible error', e); }
        }
        if (typeof performance !== 'undefined' && performance.now ? performance.now() > deadline : Date.now() > deadline) {
          const next = i + 1;
          if (typeof root.requestIdleCallback === 'function') {
            root.requestIdleCallback(() => this._checkSlice(next), { timeout: 250 });
          } else {
            root.setTimeout(() => this._checkSlice(next), 0);
          }
          return;
        }
      }
      if (end < candidates.length) {
        if (typeof root.requestIdleCallback === 'function') {
          root.requestIdleCallback(() => this._checkSlice(end), { timeout: 250 });
        } else {
          root.setTimeout(() => this._checkSlice(end), 0);
        }
      } else {
        this._checking = false;
      }
    }
  }

  NS.visibility = { VisibilityWatcher };
})(typeof globalThis !== 'undefined' ? globalThis : this);
