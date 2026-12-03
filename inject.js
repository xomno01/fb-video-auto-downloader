(function () {
  'use strict';

  if (window.__FB_DL_MAIN_HOOKED__) return;
  window.__FB_DL_MAIN_HOOKED__ = true;

  const CHANNEL = 'FB_DL_EXTRACTED';
  const READY_CHANNEL = 'FB_DL_READY';
  const KEY_MARKERS = [
    'browser_native_hd_url',
    'browser_native_sd_url',
    'playable_url_quality_hd',
    'playable_url',
    'progressive_url',
    'hd_src',
    'sd_src'
  ];
  const SNIPPET_RADIUS = 1200;
  const MAX_SNIPPETS = 24;
  const MAX_PENDING_MESSAGES = 40;
  const pendingMessages = [];

  function isTargetEndpoint(url) {
    if (!url || typeof url !== 'string') return true;
    return (
      url.startsWith('/') ||
      url.includes('/api/graphql') ||
      url.includes('facebook.com')
    );
  }

  function extractSnippets(text) {
    if (typeof text !== 'string' || text.length < 20) return null;
    if (
      !text.includes('browser_native_') &&
      !text.includes('playable_url') &&
      !text.includes('progressive_url') &&
      !text.includes('hd_src') &&
      !text.includes('sd_src')
    ) {
      return null;
    }

    const ranges = [];
    for (const marker of KEY_MARKERS) {
      let from = 0;
      while (ranges.length < MAX_SNIPPETS * 2) {
        const idx = text.indexOf(marker, from);
        if (idx === -1) break;
        ranges.push([
          Math.max(0, idx - SNIPPET_RADIUS),
          Math.min(text.length, idx + marker.length + SNIPPET_RADIUS)
        ]);
        from = idx + marker.length;
      }
    }

    if (ranges.length === 0) return null;

    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      const curr = ranges[i];
      if (curr[0] <= prev[1]) {
        prev[1] = Math.max(prev[1], curr[1]);
      } else {
        merged.push(curr);
      }
      if (merged.length >= MAX_SNIPPETS) break;
    }

    return merged.map(([start, end]) => text.slice(start, end));
  }

  function emitSnippets(text) {
    try {
      const snippets = extractSnippets(text);
      if (!snippets || snippets.length === 0) return;
      const payload = {
        channel: CHANNEL,
        pageUrl: window.location.href,
        snippets
      };
      pendingMessages.push(payload);
      if (pendingMessages.length > MAX_PENDING_MESSAGES) {
        pendingMessages.shift();
      }
      window.postMessage(payload, window.location.origin);
    } catch (_) {
      // Never interfere with host page execution.
    }
  }

  window.addEventListener('message', (event) => {
    try {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!event.data || event.data.channel !== READY_CHANNEL) return;
      for (const payload of pendingMessages) {
        window.postMessage(payload, window.location.origin);
      }
    } catch (_) {}
  });

  // Wrap window.fetch non-intrusively
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const requestUrl =
        typeof args[0] === 'string'
          ? args[0]
          : args[0] && typeof args[0].url === 'string'
            ? args[0].url
            : '';

      const fetchPromise = origFetch.apply(this, args);

      try {
        if (isTargetEndpoint(requestUrl) && fetchPromise && typeof fetchPromise.then === 'function') {
          fetchPromise
            .then((response) => {
              try {
                if (!response || !response.ok) return;
                const respUrl = response.url || requestUrl;
                if (!isTargetEndpoint(respUrl)) return;
                const ct = response.headers && response.headers.get ? response.headers.get('content-type') || '' : '';
                if (ct && !ct.includes('json') && !ct.includes('text') && !ct.includes('javascript')) return;
                response
                  .clone()
                  .text()
                  .then(emitSnippets)
                  .catch(() => {});
              } catch (_) {}
            })
            .catch(() => {});
        }
      } catch (_) {}

      return fetchPromise;
    };
  }

  // Wrap XMLHttpRequest non-intrusively
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__fbDlUrl = typeof url === 'string' ? url : '';
      } catch (_) {}
      return origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      try {
        if (isTargetEndpoint(this.__fbDlUrl)) {
          this.addEventListener(
            'load',
            function () {
              try {
                if (this.responseType === '' || this.responseType === 'text') {
                  emitSnippets(this.responseText);
                }
              } catch (_) {}
            },
            { passive: true }
          );
        }
      } catch (_) {}
      return origSend.apply(this, args);
    };
  }
})();
