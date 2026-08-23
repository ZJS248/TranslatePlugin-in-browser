/**
 * MV3 Service Worker 启动逻辑（模块化源码由 tools/build.js 打包进 dist/background.js）。
 */
(function () {
  'use strict';
  const NS = self.AITranslatorExt;

  async function boot() {
    try {
      await NS.cacheStore.init();
    } catch (err) {
      NS.logger.warn('IndexedDB init failed', err);
    }

    NS.contextMenus.createMenus();
    NS.messageRouter.setupStreamPorts();
    NS.messageRouter.setupOcrStreamPorts();
    NS.messageRouter.setupFreeTranslatePorts();

    self.chrome.runtime.onInstalled.addListener(() => {
      NS.contextMenus.createMenus();
    });

    self.chrome.runtime.onStartup.addListener(() => {
      NS.contextMenus.createMenus();
    });

    self.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      return NS.messageRouter.handleMessage(message, sender, sendResponse);
    });

    self.chrome.contextMenus.onClicked.addListener((info, tab) => {
      NS.contextMenus.handleContextClick(info, tab);
    });

    NS.logger.log('background service worker ready');
  }

  boot();
})();
