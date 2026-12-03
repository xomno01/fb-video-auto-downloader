importScripts('parser.js');

(function () {
  'use strict';

  const Parser = globalThis.FBVideoParser;
  const DEFAULT_SETTINGS = {
    autoDownload: false,
    preferHd: true,
    downloadedKeys: []
  };
  const MAX_HISTORY_KEYS = 500;

  chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.set({ autoDownload: false }).catch(() => {});
  });

  const tabCache = new Map();
  const tabLocks = new Map();
  const inFlightKeys = new Set();
  const fetchedFallbackUrls = new Set();

  function withTabLock(tabId, fn) {
    const prev = tabLocks.get(tabId) || Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (tabLocks.get(tabId) === next) {
        tabLocks.delete(tabId);
      }
    });
    tabLocks.set(tabId, next);
    return next;
  }

  function createEmptyTabState() {
    return {
      pageUrl: '',
      activeVideoId: null,
      progressive: [],
      network: []
    };
  }

  async function getTabState(tabId) {
    if (tabCache.has(tabId)) {
      return tabCache.get(tabId);
    }
    const key = `tab_${tabId}`;
    try {
      const stored = await chrome.storage.session.get(key);
      if (stored && stored[key]) {
        tabCache.set(tabId, stored[key]);
        return stored[key];
      }
    } catch (_) {}
    const fresh = createEmptyTabState();
    tabCache.set(tabId, fresh);
    return fresh;
  }

  async function saveTabState(tabId, state) {
    tabCache.set(tabId, state);
    try {
      await chrome.storage.session.set({ [`tab_${tabId}`]: state });
    } catch (_) {}
    updateBadge(tabId, state);
  }

  async function getSettings() {
    const res = await chrome.storage.local.get(DEFAULT_SETTINGS);
    return {
      autoDownload: Boolean(res.autoDownload),
      preferHd: Boolean(res.preferHd),
      downloadedKeys: Array.isArray(res.downloadedKeys) ? res.downloadedKeys : []
    };
  }

  async function recordDownloadedKey(downloadKey) {
    const settings = await getSettings();
    if (settings.downloadedKeys.includes(downloadKey)) return;
    const updated = [...settings.downloadedKeys, downloadKey];
    if (updated.length > MAX_HISTORY_KEYS) {
      updated.splice(0, updated.length - MAX_HISTORY_KEYS);
    }
    await chrome.storage.local.set({ downloadedKeys: updated });
  }

  function updateBadge(tabId, state) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    const progCount = state.progressive.length;
    const netCount = state.network.length;

    let text = '';
    let color = '#16a34a';

    if (progCount > 0) {
      text = String(progCount);
      color = '#16a34a';
    } else if (netCount > 0) {
      text = String(netCount);
      color = '#d97706';
    }

    chrome.action.setBadgeText({ tabId, text }, () => {
      void chrome.runtime.lastError;
    });
    if (text) {
      chrome.action.setBadgeBackgroundColor({ tabId, color }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  function sendTabStatus(tabId, payload) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    try {
      chrome.tabs.sendMessage(
        tabId,
        { type: 'DOWNLOAD_STATUS', ...payload },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (_) {}
  }

  function getDownloadKey(video) {
    if (!video) return null;
    if (video.source === 'network') {
      return `net:${video.id}`;
    }
    return `id:${video.id}`;
  }

  function resolveDownloadUrlAndQuality(video, preferredQuality, preferHd) {
    if (!video) return null;
    if (preferredQuality === 'hd' && video.hdUrl) {
      return { url: video.hdUrl, quality: 'hd' };
    }
    if (preferredQuality === 'sd' && video.sdUrl) {
      return { url: video.sdUrl, quality: 'sd' };
    }
    if (preferredQuality === 'net' && video.networkUrl) {
      return { url: video.networkUrl, quality: 'net' };
    }

    if (video.source === 'progressive') {
      if (preferHd) {
        if (video.hdUrl) return { url: video.hdUrl, quality: 'hd' };
        if (video.sdUrl) return { url: video.sdUrl, quality: 'sd' };
      } else {
        if (video.sdUrl) return { url: video.sdUrl, quality: 'sd' };
        if (video.hdUrl) return { url: video.hdUrl, quality: 'hd' };
      }
    }

    if (video.networkUrl) {
      return { url: video.networkUrl, quality: 'net' };
    }
    return null;
  }

  async function downloadVideo(tabId, video, preferredQuality, options = {}) {
    const settings = await getSettings();
    const resolved = resolveDownloadUrlAndQuality(video, preferredQuality, settings.preferHd);
    if (!resolved) {
      if (!options.isAuto) {
        sendTabStatus(tabId, { status: 'error', error: 'Không tìm thấy URL hợp lệ' });
      }
      return { ok: false, error: 'Không tìm thấy URL tải video.' };
    }

    const downloadKey = getDownloadKey(video);
    const dedupKey = options.dedupKey || downloadKey;
    if (options.isAuto && dedupKey) {
      if (
        inFlightKeys.has(dedupKey) ||
        settings.downloadedKeys.includes(dedupKey) ||
        (downloadKey && (inFlightKeys.has(downloadKey) || settings.downloadedKeys.includes(downloadKey)))
      ) {
        return { ok: true, skipped: true };
      }
    }

    if (dedupKey) inFlightKeys.add(dedupKey);
    if (downloadKey) inFlightKeys.add(downloadKey);
    sendTabStatus(tabId, {
      status: 'downloading',
      videoId: video.id,
      quality: resolved.quality
    });

    const filename = Parser.buildFilename(video, resolved.quality);
    console.info('[FB-DL] Starting download:', filename, 'auto=', Boolean(options.isAuto));

    try {
      const downloadId = await chrome.downloads.download({
        url: resolved.url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      });

      if (downloadKey) {
        await recordDownloadedKey(downloadKey);
      }
      if (dedupKey && dedupKey !== downloadKey) {
        await recordDownloadedKey(dedupKey);
      }

      console.info('[FB-DL] Download started id=', downloadId, 'file=', filename);
      sendTabStatus(tabId, {
        status: 'done',
        videoId: video.id,
        quality: resolved.quality,
        downloadId
      });

      return { ok: true, downloadId, filename, quality: resolved.quality };
    } catch (err) {
      const message = err && err.message ? err.message : 'Download failed';
      console.error('[FB-DL] Download error:', message);
      sendTabStatus(tabId, {
        status: 'error',
        videoId: video.id,
        error: message
      });
      return { ok: false, error: message };
    } finally {
      if (dedupKey) inFlightKeys.delete(dedupKey);
      if (downloadKey) inFlightKeys.delete(downloadKey);
    }
  }

  function pickAutoDownloadTarget(state) {
    if (!state || state.progressive.length === 0) return null;
    if (state.activeVideoId) {
      const exact = state.progressive.find((v) => v.id === state.activeVideoId);
      if (exact) return exact;
    }
    return state.progressive[0];
  }

  async function fetchPageFallbackVideos(state, force = false) {
    if (!state || !state.pageUrl || !Parser.isVideoPageUrl(state.pageUrl)) {
      return [];
    }
    if (!force && fetchedFallbackUrls.has(state.pageUrl)) {
      return [];
    }
    fetchedFallbackUrls.add(state.pageUrl);

    try {
      const res = await fetch(state.pageUrl, {
        credentials: 'omit',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      if (!res || !res.ok) return [];
      const html = await res.text();
      const found = Parser.extractVideosFromText(html, state.activeVideoId);
      console.info('[FB-DL] Background HTML fallback extracted:', found.length, 'for', state.pageUrl);
      return found;
    } catch (err) {
      console.warn('[FB-DL] Background HTML fallback error:', err && err.message ? err.message : err);
      return [];
    }
  }

  function mergeProgressiveList(existingList, incomingList) {
    const map = new Map();
    for (const item of existingList) {
      map.set(item.id, { ...item });
    }
    for (const item of incomingList) {
      if (!item || !item.id || (!item.hdUrl && !item.sdUrl)) continue;
      const cur = map.get(item.id);
      if (!cur) {
        map.set(item.id, {
          id: item.id,
          hdUrl: item.hdUrl || null,
          sdUrl: item.sdUrl || null,
          source: 'progressive'
        });
      } else {
        if (item.hdUrl) cur.hdUrl = item.hdUrl;
        if (item.sdUrl) cur.sdUrl = item.sdUrl;
      }
    }
    return Array.from(map.values());
  }

  // Layer 3: Fallback network capture from fbcdn.net
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.tabId < 0 || !details.url) return;
      if (!details.url.includes('.mp4')) return;

      const normalized = Parser.normalizeFbcdnUrl(details.url);
      if (!normalized || normalized.isAudioOnly) return;

      const pathKey = normalized.cleanUrl.split('?')[0];
      const netId = `net_${Parser.hashString(pathKey)}`;

      withTabLock(details.tabId, async () => {
        const state = await getTabState(details.tabId);
        const already = state.network.some(
          (item) => item.id === netId || item.networkUrl === normalized.cleanUrl
        );
        if (already) return;

        const nextNetwork = [
          {
            id: netId,
            networkUrl: normalized.cleanUrl,
            source: 'network',
            isDashVideo: normalized.isDashVideo,
            detectedAt: Date.now()
          },
          ...state.network
        ].slice(0, 10);

        await saveTabState(details.tabId, {
          ...state,
          network: nextNetwork
        });
      });
    },
    { urls: ['*://*.fbcdn.net/*'] }
  );

  // Clean up when tab closes
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabCache.delete(tabId);
    chrome.storage.session.remove(`tab_${tabId}`).catch(() => {});
  });

  // Message handling for content script and popup
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'VIDEO_FOUND') {
      const tabId = sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : -1;
      if (tabId < 0) return;

      withTabLock(tabId, async () => {
        const prev = await getTabState(tabId);
        const pageChanged = Boolean(msg.pageUrl && prev.pageUrl && msg.pageUrl !== prev.pageUrl);
        const baseProgressive = pageChanged ? [] : prev.progressive;
        const baseNetwork = pageChanged ? [] : prev.network;

        let nextState = {
          pageUrl: msg.pageUrl || prev.pageUrl || '',
          activeVideoId: msg.activeVideoId !== undefined ? msg.activeVideoId : prev.activeVideoId,
          progressive: mergeProgressiveList(baseProgressive, Array.isArray(msg.videos) ? msg.videos : []),
          network: baseNetwork
        };

        await saveTabState(tabId, nextState);

        if (nextState.progressive.length === 0 && Parser.isVideoPageUrl(nextState.pageUrl)) {
          const fallbackFound = await fetchPageFallbackVideos(nextState, false);
          if (fallbackFound.length > 0) {
            nextState = {
              ...nextState,
              progressive: mergeProgressiveList(nextState.progressive, fallbackFound)
            };
            await saveTabState(tabId, nextState);
            try {
              chrome.tabs.sendMessage(
                tabId,
                { type: 'VIDEOS_UPDATED', videos: nextState.progressive },
                () => {
                  void chrome.runtime.lastError;
                }
              );
            } catch (_) {}
          }
        }

        const settings = await getSettings();
        if (settings.autoDownload && Parser.isVideoPageUrl(nextState.pageUrl)) {
          const target = pickAutoDownloadTarget(nextState);
          if (target) {
            const dedupKey = nextState.activeVideoId
              ? `id:${nextState.activeVideoId}`
              : getDownloadKey(target);
            await downloadVideo(tabId, target, null, { isAuto: true, dedupKey });
          }
        }
      }).then(() => sendResponse({ ok: true }));

      return true;
    }

    if (msg.type === 'GET_TAB_STATE') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab && sender.tab.id;
      if (typeof tabId !== 'number' || tabId < 0) {
        getSettings().then((settings) =>
          sendResponse({ tabState: createEmptyTabState(), settings })
        );
        return true;
      }

      Promise.all([getTabState(tabId), getSettings()]).then(([tabState, settings]) => {
        sendResponse({ tabState, settings });
      });
      return true;
    }

    if (msg.type === 'DOWNLOAD_VIDEO') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab && sender.tab.id;
      if (typeof tabId !== 'number' || tabId < 0) {
        sendResponse({ ok: false, error: 'Tab không hợp lệ.' });
        return;
      }

      (async () => {
        let state = await getTabState(tabId);
        if (!state.pageUrl) {
          let pageUrl = typeof msg.pageUrl === 'string' ? msg.pageUrl : '';
          if (!pageUrl) {
            try {
              const tab = await chrome.tabs.get(tabId);
              if (tab && tab.url) pageUrl = tab.url;
            } catch (_) {}
          }
          if (pageUrl) {
            state = {
              ...state,
              pageUrl,
              activeVideoId: state.activeVideoId || Parser.extractVideoIdFromUrl(pageUrl)
            };
          }
        }

        let target = null;

        if (msg.videoId) {
          target =
            state.progressive.find((v) => v.id === msg.videoId) ||
            state.network.find((v) => v.id === msg.videoId) ||
            null;
        }
        if (!target) {
          target = pickAutoDownloadTarget(state) || state.progressive[0] || null;
        }
        if (!target && state.progressive.length === 0 && Parser.isVideoPageUrl(state.pageUrl)) {
          const fallbackFound = await fetchPageFallbackVideos(state, true);
          if (fallbackFound.length > 0) {
            state = {
              ...state,
              progressive: mergeProgressiveList(state.progressive, fallbackFound)
            };
            await saveTabState(tabId, state);
            target = pickAutoDownloadTarget(state) || state.progressive[0] || null;
          }
        }
        if (!target) {
          target = state.network[0] || null;
        }
        if (!target) {
          sendTabStatus(tabId, { status: 'error', error: 'Chưa bắt được link video' });
          sendResponse({ ok: false, error: 'Chưa bắt được link video trên tab này.' });
          return;
        }

        const result = await downloadVideo(tabId, target, msg.quality || null, { isAuto: false });
        sendResponse(result);
      })();

      return true;
    }

    if (msg.type === 'UPDATE_SETTINGS') {
      (async () => {
        const current = await getSettings();
        const patch = {};
        if (msg.settings && typeof msg.settings.autoDownload === 'boolean') {
          patch.autoDownload = msg.settings.autoDownload;
        }
        if (msg.settings && typeof msg.settings.preferHd === 'boolean') {
          patch.preferHd = msg.settings.preferHd;
        }
        await chrome.storage.local.set(patch);
        const updated = { ...current, ...patch };
        sendResponse({ ok: true, settings: updated });
      })();
      return true;
    }

    if (msg.type === 'CLEAR_HISTORY') {
      chrome.storage.local.set({ downloadedKeys: [] }).then(() => {
        sendResponse({ ok: true });
      });
      return true;
    }

    if (msg.type === 'RESCAN_TAB') {
      const tabId = msg.tabId;
      if (typeof tabId !== 'number' || tabId < 0) {
        sendResponse({ ok: false });
        return;
      }
      chrome.tabs.sendMessage(tabId, { type: 'FORCE_RESCAN' }, (res) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, res });
        }
      });
      return true;
    }
  });
})();
