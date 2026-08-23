(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  let debugEnabled = false;

  function fmt(args) {
    return ['[AI网页翻译]', ...args];
  }

  const logger = {
    setDebug(v) {
      debugEnabled = !!v;
    },
    isDebug() {
      return debugEnabled;
    },
    debug(...args) {
      if (debugEnabled && typeof console !== 'undefined') console.debug(...fmt(args));
    },
    log(...args) {
      if (typeof console !== 'undefined') console.log(...fmt(args));
    },
    warn(...args) {
      if (typeof console !== 'undefined') console.warn(...fmt(args));
    },
    error(...args) {
      if (typeof console !== 'undefined') console.error(...fmt(args));
    }
  };

  NS.logger = logger;
})(typeof globalThis !== 'undefined' ? globalThis : this);
