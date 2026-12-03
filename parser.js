(function (root) {
  'use strict';

  const URL_KEYS_REGEX = /"(browser_native_hd_url|browser_native_sd_url|playable_url_quality_hd|playable_url|hd_src|sd_src)"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
  const PROGRESSIVE_URL_REGEX = /"progressive_url"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
  const MPD_ID_REGEX = /dash_mpd_debug\.mpd\?v=(\d{10,20})/g;
  const VIDEO_ID_REGEX = /"(?:video_id|legacy_attachment_id)"\s*:\s*"(\d{10,20})"/g;
  const GENERIC_ID_REGEX = /"id"\s*:\s*"(\d{10,20})"/g;
  const QUALITY_HINT_REGEX = /"quality"\s*:\s*"(HD|SD)"/i;

  const KEY_PRIORITY = {
    browser_native_hd_url: { quality: 'hd', rank: 3 },
    playable_url_quality_hd: { quality: 'hd', rank: 2 },
    hd_src: { quality: 'hd', rank: 1 },
    browser_native_sd_url: { quality: 'sd', rank: 3 },
    playable_url: { quality: 'sd', rank: 2 },
    sd_src: { quality: 'sd', rank: 1 }
  };

  /**
   * Extract numeric Facebook video/reel ID from a page URL.
   * @param {string} url
   * @returns {string|null}
   */
  function extractVideoIdFromUrl(url) {
    if (typeof url !== 'string' || !url) return null;

    const patterns = [
      /\/reel\/(\d+)/i,
      /\/videos\/(?:[^/?#]+\/)?(\d+)/i,
      /\/watch\/\?v=(\d+)/i,
      /[?&]v=(\d+)/i
    ];

    for (const pattern of patterns) {
      const match = url.match(pattern);
      if (match && match[1]) {
        return match[1];
      }
    }
    return null;
  }

  /**
   * Check whether the URL represents a dedicated Facebook video or Reel view.
   * @param {string} url
   * @returns {boolean}
   */
  function isVideoPageUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    try {
      const parsed = new URL(url);
      const path = parsed.pathname.toLowerCase();
      return (
        path.includes('/reel/') ||
        path === '/watch' ||
        path.startsWith('/watch/') ||
        path.includes('/videos/')
      );
    } catch (_) {
      return /\/reel\/|\/watch(?:\/|\?)|\/videos\//i.test(url);
    }
  }

  /**
   * Decode JSON-escaped slashes, unicode escapes, and HTML entities in URLs.
   * @param {string} raw
   * @returns {string}
   */
  function unescapeJsonUrl(raw) {
    if (typeof raw !== 'string') return '';
    let decoded = raw
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\\//g, '/')
      .replace(/&amp;/g, '&')
      .trim();

    if (decoded.startsWith('"') && decoded.endsWith('"')) {
      decoded = decoded.slice(1, -1);
    }
    return decoded;
  }

  /**
   * Deterministic short hash for fallback IDs.
   * @param {string} str
   * @returns {string}
   */
  function hashString(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function findClosestMatchId(regex, windowText, localCenter) {
    let bestId = null;
    let bestDistance = Infinity;
    regex.lastIndex = 0;

    let m;
    while ((m = regex.exec(windowText)) !== null) {
      const dist = Math.abs(m.index - localCenter);
      if (dist < bestDistance) {
        bestDistance = dist;
        bestId = m[1];
      }
    }
    return bestId;
  }

  /**
   * Find the best matching video ID in a ±2500 char context window around a match.
   */
  function findNearestId(text, matchStart, matchEnd, fallbackId) {
    const winStart = Math.max(0, matchStart - 2500);
    const winEnd = Math.min(text.length, matchEnd + 2500);
    const windowText = text.slice(winStart, winEnd);
    const localCenter = matchStart - winStart;

    const mpdId = findClosestMatchId(MPD_ID_REGEX, windowText, localCenter);
    if (mpdId) return mpdId;

    const videoId = findClosestMatchId(VIDEO_ID_REGEX, windowText, localCenter);
    if (videoId) return videoId;

    if (fallbackId && windowText.includes(String(fallbackId))) {
      return String(fallbackId);
    }

    const genericId = findClosestMatchId(GENERIC_ID_REGEX, windowText, localCenter);
    return genericId || fallbackId || null;
  }

  /**
   * Extract progressive video entries from raw HTML/script/JSON text.
   * @param {string} text
   * @param {string|null} [fallbackId]
   * @returns {Array<{id: string, hdUrl: string|null, sdUrl: string|null, source: 'progressive'}>}
   */
  function extractVideosFromText(text, fallbackId = null) {
    if (typeof text !== 'string' || !text) return [];
    if (
      !text.includes('browser_native_') &&
      !text.includes('playable_url') &&
      !text.includes('progressive_url') &&
      !text.includes('hd_src') &&
      !text.includes('sd_src')
    ) {
      return [];
    }

    const grouped = new Map();

    function upsertUrl(id, quality, rank, cleanUrl) {
      let entry = grouped.get(id);
      if (!entry) {
        entry = {
          id,
          hdUrl: null,
          sdUrl: null,
          _hdRank: 0,
          _sdRank: 0,
          source: 'progressive'
        };
        grouped.set(id, entry);
      }
      if (quality === 'hd' && rank >= entry._hdRank) {
        entry.hdUrl = cleanUrl;
        entry._hdRank = rank;
      } else if (quality === 'sd' && rank >= entry._sdRank) {
        entry.sdUrl = cleanUrl;
        entry._sdRank = rank;
      }
    }

    URL_KEYS_REGEX.lastIndex = 0;
    let match;
    while ((match = URL_KEYS_REGEX.exec(text)) !== null) {
      const key = match[1];
      const rawUrl = match[2];
      const meta = KEY_PRIORITY[key];
      if (!meta) continue;

      const cleanUrl = unescapeJsonUrl(rawUrl);
      if (!cleanUrl.startsWith('https://')) continue;

      const foundId = findNearestId(text, match.index, match.index + match[0].length, fallbackId);
      const id = foundId || `vid_${hashString(cleanUrl.split('?')[0])}`;
      upsertUrl(id, meta.quality, meta.rank, cleanUrl);
    }

    if (text.includes('progressive_url')) {
      PROGRESSIVE_URL_REGEX.lastIndex = 0;
      let pMatch;
      while ((pMatch = PROGRESSIVE_URL_REGEX.exec(text)) !== null) {
        const cleanUrl = unescapeJsonUrl(pMatch[1]);
        if (!cleanUrl.startsWith('https://')) continue;

        let objStart = pMatch.index;
        let depth = 0;
        const minBound = Math.max(0, pMatch.index - 600);
        for (let i = pMatch.index - 1; i >= minBound; i--) {
          const ch = text[i];
          if (ch === '}') depth++;
          else if (ch === '{') {
            if (depth === 0) {
              objStart = i;
              break;
            }
            depth--;
          }
        }

        let objEnd = Math.min(text.length, pMatch.index + pMatch[0].length + 600);
        depth = 0;
        for (let i = pMatch.index + pMatch[0].length; i < objEnd; i++) {
          const ch = text[i];
          if (ch === '{') depth++;
          else if (ch === '}') {
            if (depth === 0) {
              objEnd = i + 1;
              break;
            }
            depth--;
          }
        }

        const itemObjText = text.slice(objStart, objEnd);
        const qMatch = itemObjText.match(QUALITY_HINT_REGEX);
        const isHd = qMatch ? qMatch[1].toUpperCase() === 'HD' : /720p|1080p|_hd/i.test(cleanUrl);
        const quality = isHd ? 'hd' : 'sd';

        const foundId = findNearestId(text, pMatch.index, pMatch.index + pMatch[0].length, fallbackId);
        const id = foundId || `vid_${hashString(cleanUrl.split('?')[0])}`;
        upsertUrl(id, quality, 4, cleanUrl);
      }
    }

    const results = [];
    for (const entry of grouped.values()) {
      if (entry.hdUrl || entry.sdUrl) {
        results.push({
          id: entry.id,
          hdUrl: entry.hdUrl,
          sdUrl: entry.sdUrl,
          source: 'progressive'
        });
      }
    }
    return results;
  }

  /**
   * Decode base64/base64url safely in both browser and Node.
   */
  function decodeBase64Utf8(b64) {
    const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);

    if (typeof atob === 'function') {
      return atob(padded);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8');
    }
    return '';
  }

  /**
   * Validate and normalize an fbcdn.net MP4 URL by stripping byte-range query params.
   * @param {string} url
   * @returns {{cleanUrl: string, isAudioOnly: boolean, isDashVideo: boolean}|null}
   */
  function normalizeFbcdnUrl(url) {
    if (typeof url !== 'string' || !url) return null;

    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith('fbcdn.net') && host !== 'fbcdn.net') {
      return null;
    }
    if (!parsed.pathname.toLowerCase().includes('.mp4')) {
      return null;
    }

    parsed.searchParams.delete('bytestart');
    parsed.searchParams.delete('byteend');

    let isAudioOnly = false;
    let isDashVideo = false;

    const efgParam = parsed.searchParams.get('efg');
    if (efgParam) {
      try {
        const decodedText = decodeBase64Utf8(efgParam);
        const lower = decodedText.toLowerCase();
        let tag = lower;
        try {
          const efgJson = JSON.parse(decodedText);
          if (efgJson && typeof efgJson.vencode_tag === 'string') {
            tag = efgJson.vencode_tag.toLowerCase();
          }
        } catch (_) {
          // Non-JSON or partial efg payload; inspect raw decoded text.
        }

        if (tag.includes('audio') && !tag.includes('progressive')) {
          isAudioOnly = true;
        } else if (tag.includes('dash') && !tag.includes('progressive')) {
          isDashVideo = true;
        }
      } catch (_) {
        // Ignore malformed efg base64
      }
    }

    return {
      cleanUrl: parsed.toString(),
      isAudioOnly,
      isDashVideo
    };
  }

  /**
   * Build safe Chrome download filename under Downloads/FB-Videos.
   * @param {{id?: string, hdUrl?: string|null, sdUrl?: string|null}} video
   * @param {'hd'|'sd'|'net'|string} [quality]
   * @returns {string}
   */
  function buildFilename(video, quality) {
    const rawId = video && video.id ? String(video.id) : 'video';
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'video';
    const chosenQuality =
      quality ||
      (video && video.hdUrl ? 'hd' : video && video.sdUrl ? 'sd' : 'net');
    const safeQuality = String(chosenQuality).replace(/[^a-zA-Z0-9_-]/g, '') || 'mp4';
    return `FB-Videos/fb_${safeId}_${safeQuality}.mp4`;
  }

  const FBVideoParser = {
    extractVideoIdFromUrl,
    isVideoPageUrl,
    unescapeJsonUrl,
    hashString,
    extractVideosFromText,
    normalizeFbcdnUrl,
    buildFilename
  };

  root.FBVideoParser = FBVideoParser;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FBVideoParser;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
