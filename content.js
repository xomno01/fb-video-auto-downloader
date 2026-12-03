(function () {
  'use strict';

  const Parser = globalThis.FBVideoParser;
  if (!Parser) return;

  const CHANNEL = 'FB_DL_EXTRACTED';
  const READY_CHANNEL = 'FB_DL_READY';
  const discoveredMap = new Map();
  const scannedScripts = new WeakMap();
  const fetchedUrls = new Set();

  let currentPageUrl = window.location.href;
  let lastSentSignature = '';
  let pillDismissed = false;
  let autoDownloadEnabled = false;
  let downloadState = { status: 'idle', detail: '' }; // idle | downloading | done | error
  let scanTimer = null;
  let fallbackTimer = null;

  // Shadow DOM UI refs
  let hostEl = null;
  let statusEl = null;
  let downloadBtn = null;
  let autoBtn = null;

  function mergeVideos(videos) {
    let changed = false;
    for (const v of videos) {
      if (!v || !v.id || (!v.hdUrl && !v.sdUrl)) continue;
      const existing = discoveredMap.get(v.id);
      if (!existing) {
        discoveredMap.set(v.id, {
          id: v.id,
          hdUrl: v.hdUrl || null,
          sdUrl: v.sdUrl || null,
          source: 'progressive'
        });
        changed = true;
      } else {
        if (v.hdUrl && v.hdUrl !== existing.hdUrl) {
          existing.hdUrl = v.hdUrl;
          changed = true;
        }
        if (v.sdUrl && v.sdUrl !== existing.sdUrl) {
          existing.sdUrl = v.sdUrl;
          changed = true;
        }
      }
    }
    return changed;
  }

  function getActiveTargetVideo() {
    const activeId = Parser.extractVideoIdFromUrl(window.location.href);
    if (activeId && discoveredMap.has(activeId)) {
      return discoveredMap.get(activeId);
    }
    const first = discoveredMap.values().next();
    return first.done ? null : first.value;
  }

  function notifyBackground(force = false) {
    const activeVideoId = Parser.extractVideoIdFromUrl(window.location.href);
    const videos = Array.from(discoveredMap.values());
    const signature = JSON.stringify({
      pageUrl: window.location.href,
      activeVideoId,
      videos: videos.map((v) => [v.id, v.hdUrl, v.sdUrl])
    });

    if (!force && signature === lastSentSignature) return;
    lastSentSignature = signature;

    if (videos.length > 0) {
      console.info('[FB-DL] Detected videos:', videos.map((v) => v.id));
    }

    try {
      chrome.runtime.sendMessage(
        {
          type: 'VIDEO_FOUND',
          pageUrl: window.location.href,
          activeVideoId,
          videos
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (_) {
      // Extension context invalidated on reload
    }
  }

  async function fetchCurrentPageHtmlFallback(url, force = false) {
    if (!url || !Parser.isVideoPageUrl(url)) return false;
    if (!force && fetchedUrls.has(url)) return false;
    fetchedUrls.add(url);

    try {
      const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'text/html,application/xhtml+xml' }
      });
      if (!res || !res.ok) return false;
      const html = await res.text();
      const fallbackId = Parser.extractVideoIdFromUrl(url);
      const found = Parser.extractVideosFromText(html, fallbackId);
      if (found.length > 0) {
        const changed = mergeVideos(found);
        if (changed || force) {
          notifyBackground(true);
        }
        updatePill();
        return true;
      }
    } catch (_) {}
    return false;
  }

  function schedulePageFallback(delay = 1000) {
    if (fallbackTimer) clearTimeout(fallbackTimer);
    const targetUrl = window.location.href;
    if (!Parser.isVideoPageUrl(targetUrl)) return;

    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (window.location.href !== targetUrl) return;
      const activeId = Parser.extractVideoIdFromUrl(targetUrl);
      const hasMatch = activeId
        ? discoveredMap.has(activeId)
        : discoveredMap.size > 0;
      if (!hasMatch) {
        fetchCurrentPageHtmlFallback(targetUrl, false);
      }
    }, delay);
  }

  function scanDocumentScripts(forceAll = false) {
    const fallbackId = Parser.extractVideoIdFromUrl(window.location.href);
    const scripts = document.querySelectorAll('script');
    let changed = false;

    for (const script of scripts) {
      const text = script.textContent;
      if (!text || text.length < 30) continue;
      if (!forceAll && scannedScripts.get(script) === text.length) continue;
      scannedScripts.set(script, text.length);

      if (
        !text.includes('browser_native_') &&
        !text.includes('playable_url') &&
        !text.includes('progressive_url') &&
        !text.includes('hd_src') &&
        !text.includes('sd_src')
      ) {
        continue;
      }

      const found = Parser.extractVideosFromText(text, fallbackId);
      if (found.length > 0 && mergeVideos(found)) {
        changed = true;
      }
    }

    if (changed || forceAll) {
      notifyBackground(forceAll);
    }
    updatePill();
  }

  function scheduleScan(delay = 250) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanDocumentScripts(false);
    }, delay);
  }

  function ensurePill() {
    if (hostEl) return;
    if (!document.documentElement) return;

    hostEl = document.createElement('div');
    hostEl.id = 'fb-dl-floating-host';
    hostEl.style.all = 'initial';
    hostEl.style.position = 'fixed';
    hostEl.style.right = '16px';
    hostEl.style.bottom = '16px';
    hostEl.style.zIndex = '2147483647';

    const shadow = hostEl.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .pill {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 7px 10px;
          background: #18181b;
          color: #f4f4f5;
          border: 1px solid #3f3f46;
          border-radius: 999px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          font-size: 12px;
          line-height: 1;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          user-select: none;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #71717a;
          flex-shrink: 0;
        }
        .dot.ready { background: #22c55e; }
        .dot.busy { background: #3b82f6; }
        .dot.error { background: #ef4444; }
        .status {
          font-weight: 600;
          max-width: 130px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        button {
          border: none;
          border-radius: 999px;
          padding: 5px 10px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          font-family: inherit;
          line-height: 1.1;
        }
        .btn-dl {
          background: #2563eb;
          color: #ffffff;
        }
        .btn-dl:hover { background: #1d4ed8; }
        .btn-auto {
          background: #27272a;
          color: #d4d4d8;
          border: 1px solid #3f3f46;
        }
        .btn-auto.on {
          background: #14532d;
          color: #bbf7d0;
          border-color: #16a34a;
        }
        .btn-close {
          background: transparent;
          color: #a1a1aa;
          padding: 3px 6px;
          font-size: 14px;
        }
        .btn-close:hover { color: #ffffff; }
      </style>
      <div class="pill" part="pill">
        <span class="dot" id="fb-dl-dot"></span>
        <span class="status" id="fb-dl-status">Đang dò...</span>
        <button class="btn-dl" id="fb-dl-now" type="button">Tải ngay</button>
        <button class="btn-auto" id="fb-dl-auto" type="button">Auto: TẮT</button>
        <button class="btn-close" id="fb-dl-close" type="button" title="Ẩn tạm thời">×</button>
      </div>
    `;

    statusEl = shadow.getElementById('fb-dl-status');
    downloadBtn = shadow.getElementById('fb-dl-now');
    autoBtn = shadow.getElementById('fb-dl-auto');
    const closeBtn = shadow.getElementById('fb-dl-close');

    downloadBtn.addEventListener('click', async () => {
      let target = getActiveTargetVideo();
      const activeId = Parser.extractVideoIdFromUrl(window.location.href);
      downloadState = { status: 'downloading', detail: '' };
      updatePill();

      if (!target && Parser.isVideoPageUrl(window.location.href)) {
        await fetchCurrentPageHtmlFallback(window.location.href, true);
        target = getActiveTargetVideo();
      }

      try {
        chrome.runtime.sendMessage(
          {
            type: 'DOWNLOAD_VIDEO',
            pageUrl: window.location.href,
            videoId: target ? target.id : activeId || null
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch (_) {}
    });

    autoBtn.addEventListener('click', () => {
      const nextValue = !autoDownloadEnabled;
      autoDownloadEnabled = nextValue;
      updatePill();
      try {
        chrome.runtime.sendMessage(
          {
            type: 'UPDATE_SETTINGS',
            settings: { autoDownload: nextValue }
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch (_) {}
    });

    closeBtn.addEventListener('click', () => {
      pillDismissed = true;
      if (hostEl) hostEl.style.display = 'none';
    });

    document.documentElement.appendChild(hostEl);
  }

  function updatePill() {
    const shouldShow =
      !pillDismissed &&
      (Parser.isVideoPageUrl(window.location.href) || discoveredMap.size > 0);

    if (!shouldShow) {
      if (hostEl) hostEl.style.display = 'none';
      return;
    }

    ensurePill();
    if (!hostEl) return;
    hostEl.style.display = 'block';

    const dot = hostEl.shadowRoot.getElementById('fb-dl-dot');
    const target = getActiveTargetVideo();

    dot.className = 'dot';
    if (downloadState.status === 'downloading') {
      dot.classList.add('busy');
      statusEl.textContent = 'Đang tải...';
    } else if (downloadState.status === 'done') {
      dot.classList.add('ready');
      statusEl.textContent = 'Đã tải ✓';
    } else if (downloadState.status === 'error') {
      dot.classList.add('error');
      statusEl.textContent = 'Lỗi tải';
    } else if (target && target.hdUrl) {
      dot.classList.add('ready');
      statusEl.textContent = 'Bắt được HD';
    } else if (target && target.sdUrl) {
      dot.classList.add('ready');
      statusEl.textContent = 'Bắt được SD';
    } else {
      statusEl.textContent = 'Đang bắt link...';
    }

    autoBtn.textContent = autoDownloadEnabled ? 'Auto: BẬT' : 'Auto: TẮT';
    autoBtn.classList.toggle('on', autoDownloadEnabled);
  }

  // Listen for intercepted fetch/XHR snippets from inject.js
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || !Array.isArray(data.snippets)) return;

    const fallbackId = Parser.extractVideoIdFromUrl(data.pageUrl || window.location.href);
    let changed = false;

    for (const snippet of data.snippets) {
      const found = Parser.extractVideosFromText(snippet, fallbackId);
      if (found.length > 0 && mergeVideos(found)) {
        changed = true;
      }
    }

    if (changed) {
      notifyBackground();
      updatePill();
    }
  });

  // Listen for background status and rescan requests
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'DOWNLOAD_STATUS') {
      downloadState = {
        status: msg.status || 'idle',
        detail: msg.error || ''
      };
      console.info('[FB-DL] Download status:', downloadState.status, downloadState.detail || '');
      updatePill();
      return;
    }

    if (msg.type === 'VIDEOS_UPDATED' && Array.isArray(msg.videos)) {
      if (mergeVideos(msg.videos)) {
        updatePill();
      }
      return;
    }

    if (msg.type === 'FORCE_RESCAN') {
      scanDocumentScripts(true);
      if (discoveredMap.size === 0 && Parser.isVideoPageUrl(window.location.href)) {
        fetchCurrentPageHtmlFallback(window.location.href, true).then(() => {
          sendResponse({ ok: true, count: discoveredMap.size });
        });
        return true;
      }
      sendResponse({ ok: true, count: discoveredMap.size });
    }
  });

  // Sync settings from storage
  try {
    chrome.storage.local.get({ autoDownload: false }, (res) => {
      if (chrome.runtime.lastError) return;
      autoDownloadEnabled = Boolean(res.autoDownload);
      updatePill();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.autoDownload) {
        autoDownloadEnabled = Boolean(changes.autoDownload.newValue);
        updatePill();
      }
    });
  } catch (_) {}

  // SPA navigation watcher
  function handleUrlChange() {
    if (window.location.href === currentPageUrl) return;
    currentPageUrl = window.location.href;
    discoveredMap.clear();
    lastSentSignature = '';
    pillDismissed = false;
    downloadState = { status: 'idle', detail: '' };

    notifyBackground(true);
    updatePill();
    scanDocumentScripts(true);
    setTimeout(() => scanDocumentScripts(false), 600);
    setTimeout(() => scanDocumentScripts(false), 1500);
    schedulePageFallback(1000);
  }

  window.addEventListener('popstate', handleUrlChange);
  setInterval(handleUrlChange, 700);

  // Signal MAIN-world inject.js to replay any buffered GraphQL snippets
  function signalInjectReady() {
    try {
      window.postMessage({ channel: READY_CHANNEL }, window.location.origin);
    } catch (_) {}
  }

  // Observe dynamically injected <script> elements
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length > 0) {
        scheduleScan(250);
        break;
      }
    }
  });

  let observerAttached = false;
  function attachObserverAndInitialScan() {
    if (!observerAttached && document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
      observerAttached = true;
    }
    signalInjectReady();
    scanDocumentScripts(true);
  }

  signalInjectReady();
  attachObserverAndInitialScan();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      attachObserverAndInitialScan();
      setTimeout(() => scanDocumentScripts(false), 500);
      schedulePageFallback(1000);
    });
  } else {
    setTimeout(() => scanDocumentScripts(false), 800);
    schedulePageFallback(1000);
  }
})();
