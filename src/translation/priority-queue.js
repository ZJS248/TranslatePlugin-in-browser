/**
 * 小顶堆优先队列。priority 越小越先执行；相同 priority 按 seq 先进先出。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  class PriorityQueue {
    constructor() {
      this._heap = [];
    }

    get size() {
      return this._heap.length;
    }

    isEmpty() {
      return this._heap.length === 0;
    }

    enqueue(priority, seq, value) {
      this._heap.push({ priority: Number(priority) || 0, seq: Number(seq) || 0, value });
      this._bubbleUp(this._heap.length - 1);
    }

    dequeue() {
      if (!this._heap.length) return null;
      const first = this._heap[0];
      const last = this._heap.pop();
      if (this._heap.length && last !== undefined) {
        this._heap[0] = last;
        this._sinkDown(0);
      }
      return first.value;
    }

    peek() {
      return this._heap.length ? this._heap[0].value : null;
    }

    /**
     * 按出队顺序返回当前所有任务的快照（不移除）。
     * 供调试/队列明细展示使用。
     */
    snapshot() {
      return this._heap
        .slice()
        .sort((a, b) => (this._less(a, b) ? -1 : 1))
        .map((h) => h.value);
    }

    clear() {
      this._heap.length = 0;
    }

    _less(a, b) {
      if (a.priority !== b.priority) return a.priority < b.priority;
      return a.seq < b.seq;
    }

    _bubbleUp(i) {
      let idx = i;
      const item = this._heap[idx];
      while (idx > 0) {
        const parent = (idx - 1) >> 1;
        if (this._less(this._heap[parent], item)) break;
        this._heap[idx] = this._heap[parent];
        idx = parent;
      }
      this._heap[idx] = item;
    }

    _sinkDown(i) {
      const heap = this._heap;
      const n = heap.length;
      let idx = i;
      const item = heap[idx];
      while (true) {
        const l = idx * 2 + 1;
        const r = l + 1;
        let smallest = idx;
        if (l < n && this._less(heap[l], heap[smallest])) smallest = l;
        if (r < n && this._less(heap[r], heap[smallest])) smallest = r;
        if (smallest === idx) break;
        heap[idx] = heap[smallest];
        idx = smallest;
      }
      heap[idx] = item;
    }
  }

  NS.priority = { PriorityQueue };
})(typeof globalThis !== 'undefined' ? globalThis : this);
