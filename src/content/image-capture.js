/**
 * 内容脚本图片/视频帧捕获。
 * 跨域图片若画布被污染会抛出 SecurityError，这里统一转成可读错误，绝不崩溃页面。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const MAX_DIMENSION = 1600;
  const JPEG_QUALITY = 0.88;

  function normalizeSrc(src) {
    try {
      return new URL(src, root.location.href).href;
    } catch (e) {
      return src;
    }
  }

  function findImageByUrl(srcUrl) {
    const wanted = normalizeSrc(srcUrl);
    const imgs = Array.from(root.document.images || []);
    for (const img of imgs) {
      const candidates = [img.currentSrc, img.src, img.getAttribute('src'), img.getAttribute('data-src')]
        .filter(Boolean)
        .map((s) => normalizeSrc(s));
      if (candidates.includes(wanted)) return img;
    }
    // srcset 解析
    for (const img of imgs) {
      if (!img.currentSrc) continue;
      try {
        if (normalizeSrc(img.currentSrc) === wanted) return img;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function findVideoByUrl(srcUrl) {
    const wanted = srcUrl ? normalizeSrc(srcUrl) : null;
    const videos = Array.from(root.document.querySelectorAll('video'));
    if (!videos.length) return null;
    if (wanted) {
      const match = videos.find((v) => {
        const values = [v.currentSrc, v.src, v.poster, v.getAttribute('src')].filter(Boolean);
        return values.some((s) => {
          try { return normalizeSrc(s) === wanted; } catch (e) { return false; }
        });
      });
      if (match) return match;
    }
    // 选择当前视口内最大可见视频
    let best = null;
    let bestArea = -1;
    for (const v of videos) {
      try {
        const r = v.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) continue;
        const area = r.width * r.height;
        if (area > bestArea) { bestArea = area; best = v; }
      } catch (e) { /* ignore */ }
    }
    return best;
  }

  /**
   * canvas -> dataURL（超过 MAX_DIMENSION 先等比缩小）。画布被 CORS 污染时
   * toDataURL 会抛 SecurityError（注意：drawImage 本身不报错，导出时才炸），
   * 统一转成结构化错误，让上层继续走 fetch / 截图兜底。
   */
  function exportCanvas(sourceCanvas, type) {
    try {
      let canvas = sourceCanvas;
      const maxSide = Math.max(canvas.width || 0, canvas.height || 0);
      if (maxSide > MAX_DIMENSION) {
        const ratio = MAX_DIMENSION / maxSide;
        const out = root.document.createElement('canvas');
        out.width = Math.max(1, Math.round(canvas.width * ratio));
        out.height = Math.max(1, Math.round(canvas.height * ratio));
        out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
        canvas = out;
      }
      const mime = type === 'image/png' ? 'image/png' : 'image/jpeg';
      return { ok: true, dataUrl: canvas.toDataURL(mime, mime === 'image/jpeg' ? JPEG_QUALITY : undefined) };
    } catch (err) {
      if ((err && err.name === 'SecurityError') || /tainted/i.test(String(err && err.message))) {
        return { ok: false, code: 'CORS_TAINTED', error: '跨域图片画布被浏览器保护（CORS），无法在前端直接读取。' };
      }
      return { ok: false, code: 'EXPORT_FAILED', error: '图片导出失败：' + (err && err.message ? err.message : String(err)) };
    }
  }

  function drawToCanvas(source) {
    const canvas = root.document.createElement('canvas');
    const naturalW = source.naturalWidth || source.videoWidth || 0;
    const naturalH = source.naturalHeight || source.videoHeight || 0;
    if (!naturalW || !naturalH) {
      return { ok: false, code: 'EMPTY_IMAGE', error: '图片尺寸为 0，无法读取。' };
    }
    canvas.width = naturalW;
    canvas.height = naturalH;
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    try {
      ctx.drawImage(source, 0, 0, naturalW, naturalH);
      return { ok: true, canvas };
    } catch (err) {
      if (err && err.name === 'SecurityError') {
        return { ok: false, code: 'CORS_TAINTED', error: '跨域图片画布被浏览器保护（CORS），无法在前端直接读取。请尝试在新标签页打开图片后截图，或使用带 vision 能力的模型。' };
      }
      return { ok: false, code: 'DRAW_FAILED', error: '图片绘制失败：' + (err && err.message ? err.message : String(err)) };
    }
  }

  async function fetchAsBlob(url) {
    const controller = new AbortController();
    const timer = root.setTimeout(() => controller.abort(), 15000);
    try {
      const res = await root.fetch(url, { credentials: 'include', cache: 'force-cache', signal: controller.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      if (!blob || !blob.type.startsWith('image/')) throw new Error('响应不是图片');
      return blob;
    } finally {
      root.clearTimeout(timer);
    }
  }

  function loadImageFromBlob(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new root.Image();
      img.onload = () => resolve({ ok: true, img, url });
      img.onerror = () => resolve({ ok: false, code: 'IMAGE_DECODE_FAILED', error: '图片解码失败。' });
      img.src = url;
    });
  }

  /**
   * 返回图片当前在视口中的可见区域（CSS 像素），供 background 截图后裁剪。
   * 即使画布被 CORS 污染也能拿到位置。
   */
  function getImageRectByUrl(srcUrl) {
    try {
      const img = findImageByUrl(srcUrl);
      if (!img) return { ok: false, error: '在当前页面中未找到该图片元素。' };
      const rect = img.getBoundingClientRect();
      if (!rect || rect.width < 8 || rect.height < 8) {
        return { ok: false, error: '图片尺寸过小或不可见，无法定位。' };
      }
      const vw = root.innerWidth || 0;
      const vh = root.innerHeight || 0;
      const left = Math.max(0, Math.floor(rect.left));
      const top = Math.max(0, Math.floor(rect.top));
      const right = Math.min(vw, Math.ceil(rect.right));
      const bottom = Math.min(vh, Math.ceil(rect.bottom));
      const width = right - left;
      const height = bottom - top;
      if (width < 8 || height < 8) {
        return { ok: false, error: '图片不在可视区域内（可能需要滚动到图片处再试）。' };
      }
      return { ok: true, rect: { left, top, width, height }, dpr: root.devicePixelRatio || 1 };
    } catch (err) {
      return { ok: false, error: '定位图片失败：' + (err && err.message ? err.message : String(err)) };
    }
  }

  async function captureImageByUrl(srcUrl) {
    try {
      const img = findImageByUrl(srcUrl);
      if (img) {
        let drawn = drawToCanvas(img);
        let exported = drawn.ok ? exportCanvas(drawn.canvas, 'image/jpeg') : drawn;
        // 绘制或导出被 CORS 拦下时，尝试用页面 fetch 拿同源可读的 blob。
        if (!exported.ok && (exported.code === 'CORS_TAINTED')) {
          try {
            const blob = await fetchAsBlob(normalizeSrc(srcUrl));
            const loaded = await loadImageFromBlob(blob);
            if (loaded.ok) {
              const drawn2 = drawToCanvas(loaded.img);
              if (drawn2.ok) {
                const exported2 = exportCanvas(drawn2.canvas, blob.type);
                if (exported2.ok) {
                  return { ok: true, dataUrl: exported2.dataUrl, sourceUrl: srcUrl, method: 'fetch-fallback' };
                }
              }
            }
          } catch (e) {
            // 页面 fetch 受站点 CORS 约束，失败属预期，交给上层截图兜底。
          }
        }
        if (exported.ok) {
          return { ok: true, dataUrl: exported.dataUrl, sourceUrl: srcUrl, method: 'canvas' };
        }
        return exported;
      }
      return { ok: false, code: 'IMAGE_NOT_FOUND', error: '在当前页面中未找到该图片元素。' };
    } catch (err) {
      return { ok: false, code: 'CAPTURE_FAILED', error: '图片捕获失败：' + (err && err.message ? err.message : String(err)) };
    }
  }

  async function captureVideoFrame(srcUrl) {
    try {
      const video = findVideoByUrl(srcUrl);
      if (!video) return { ok: false, code: 'VIDEO_NOT_FOUND', error: '未找到可见视频元素。' };
      if (!video.videoWidth || !video.videoHeight) return { ok: false, code: 'NO_FRAME', error: '视频尚未加载出画面。' };
      const drawn = drawToCanvas(video);
      if (!drawn.ok) return drawn;
      const exported = exportCanvas(drawn.canvas, 'image/jpeg');
      if (!exported.ok) return exported;
      return { ok: true, dataUrl: exported.dataUrl, sourceUrl: srcUrl || video.currentSrc, method: 'video-frame' };
    } catch (err) {
      return { ok: false, code: 'CAPTURE_FAILED', error: '视频画面捕获失败：' + (err && err.message ? err.message : String(err)) };
    }
  }

  NS.imageCapture = {
    captureImageByUrl,
    captureVideoFrame,
    findImageByUrl,
    findVideoByUrl,
    getImageRectByUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
