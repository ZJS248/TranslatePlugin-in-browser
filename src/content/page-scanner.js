/**
 * 分片页面扫描器。使用 TreeWalker + requestIdleCallback/setTimeout 切片，
 * 不在一个宏任务里遍历全部节点，避免大型页面卡顿。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const dom = NS.dom;

  function yieldToUI(deadlineOrNothing) {
    return new Promise((resolve) => {
      if (typeof root.requestIdleCallback === 'function') {
        root.requestIdleCallback(() => resolve(), { timeout: 120 });
      } else {
        root.setTimeout(resolve, 0);
      }
    });
  }

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  /**
   * @param {Node} root 扫描根节点，通常 document.body
   * @param {Object} options
   *   settings     公开设置
   *   onNode(textNode) 返回 false 可提前终止扫描
   *   onBatch(processedCount, acceptedCount) 每完成一个时间片回调
   *   chunkSize    每片最大文本节点数
   *   timeBudget   每片时间预算 ms
   *   signal       AbortSignal
   */
  async function scanTextNodes(root, options) {
    options = options || {};
    const settings = options.settings || {};
    const chunkSize = Math.max(20, Number(options.chunkSize) || 120);
    const timeBudget = Math.max(6, Number(options.timeBudget) || 12);
    const signal = options.signal;

    if (!root || (signal && signal.aborted)) return { processed: 0, accepted: 0 };

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node || !node.nodeValue) return NodeFilter.FILTER_REJECT;
        const text = node.nodeValue;
        if (!text.trim()) return NodeFilter.FILTER_REJECT;
        if (dom.findExcludedAncestor(node, settings)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let node = walker.nextNode();
    let processed = 0;
    let accepted = 0;
    let sliceStart = now();
    let sinceYield = 0;

    while (node) {
      if (signal && signal.aborted) break;
      if (options.onNode) {
        const shouldContinue = options.onNode(node);
        if (shouldContinue === false) break;
      }
      accepted += 1;
      processed += 1;
      sinceYield += 1;
      node = walker.nextNode();

      if (sinceYield >= chunkSize || now() - sliceStart >= timeBudget) {
        sinceYield = 0;
        if (options.onBatch) options.onBatch(processed, accepted);
        await yieldToUI();
        sliceStart = now();
      }
    }

    if (options.onBatch) options.onBatch(processed, accepted);
    return { processed, accepted };
  }

  /**
   * 为 MutationObserver 收集新增子树中的所有候选文本节点。
   */
  function collectTextNodesIn(root, settings, out) {
    out = out || [];
    if (!root) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node || !node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (dom.findExcludedAncestor(node, settings)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node = walker.nextNode();
    while (node) {
      out.push(node);
      node = walker.nextNode();
    }
    return out;
  }

  NS.pageScanner = { scanTextNodes, collectTextNodesIn, yieldToUI };
})(typeof globalThis !== 'undefined' ? globalThis : this);
