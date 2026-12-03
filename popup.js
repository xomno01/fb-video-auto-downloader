(function () {
  'use strict';

  const pageStatusEl = document.getElementById('page-status');
  const toggleAutoEl = document.getElementById('toggle-auto');
  const toggleHdEl = document.getElementById('toggle-hd');
  const videoListEl = document.getElementById('video-list');
  const emptyStateEl = document.getElementById('empty-state');
  const historyCountEl = document.getElementById('history-count');
  const btnRescan = document.getElementById('btn-rescan');
  const btnClearHistory = document.getElementById('btn-clear-history');

  let activeTabId = null;

  function sendMessage(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
        } else {
          resolve(response);
        }
      });
    });
  }

  function createBadge(text, className) {
    const span = document.createElement('span');
    span.className = `badge ${className}`;
    span.textContent = text;
    return span;
  }

  function createButton(label, className, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${className}`;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function renderVideos(tabState, settings) {
    const downloadedSet = new Set(settings.downloadedKeys || []);
    const progressive = Array.isArray(tabState.progressive) ? tabState.progressive : [];
    const network = Array.isArray(tabState.network) ? tabState.network : [];
    const allItems = [...progressive, ...network];

    // Clear existing cards while keeping emptyStateEl
    videoListEl.innerHTML = '';

    if (allItems.length === 0) {
      videoListEl.appendChild(emptyStateEl);
      emptyStateEl.style.display = 'block';
      return;
    }

    for (const item of allItems) {
      const card = document.createElement('div');
      card.className = 'video-card';
      if (tabState.activeVideoId && item.id === tabState.activeVideoId) {
        card.classList.add('active');
      }

      const top = document.createElement('div');
      top.className = 'card-top';

      const idLabel = document.createElement('span');
      idLabel.className = 'video-id';
      if (item.source === 'network') {
        idLabel.textContent = `Stream ${item.id}`;
      } else if (tabState.activeVideoId === item.id) {
        idLabel.textContent = `Video đang mở #${item.id}`;
      } else {
        idLabel.textContent = `Video #${item.id}`;
      }

      const badges = document.createElement('div');
      badges.className = 'badges';

      if (item.source === 'progressive') {
        if (item.hdUrl) badges.appendChild(createBadge('HD + Audio', 'badge-hd'));
        else if (item.sdUrl) badges.appendChild(createBadge('SD + Audio', 'badge-sd'));
      } else {
        badges.appendChild(createBadge('Network Fallback', 'badge-net'));
      }

      const key = item.source === 'network' ? `net:${item.id}` : `id:${item.id}`;
      if (downloadedSet.has(key)) {
        badges.appendChild(createBadge('Đã tải', 'badge-done'));
      }

      top.appendChild(idLabel);
      top.appendChild(badges);
      card.appendChild(top);

      if (item.source === 'network' && item.isDashVideo) {
        const note = document.createElement('p');
        note.className = 'note';
        note.textContent = 'Luồng DASH từ network có thể không kèm tiếng nếu trang chưa có link progressive.';
        card.appendChild(note);
      }

      const actions = document.createElement('div');
      actions.className = 'actions';

      if (item.hdUrl) {
        actions.appendChild(
          createButton('Tải HD', 'btn-primary', async () => {
            await sendMessage({
              type: 'DOWNLOAD_VIDEO',
              tabId: activeTabId,
              videoId: item.id,
              quality: 'hd'
            });
            refresh();
          })
        );
      }

      if (item.sdUrl) {
        actions.appendChild(
          createButton('Tải SD', item.hdUrl ? 'btn-secondary' : 'btn-primary', async () => {
            await sendMessage({
              type: 'DOWNLOAD_VIDEO',
              tabId: activeTabId,
              videoId: item.id,
              quality: 'sd'
            });
            refresh();
          })
        );
      }

      if (item.networkUrl) {
        actions.appendChild(
          createButton('Tải file', 'btn-primary', async () => {
            await sendMessage({
              type: 'DOWNLOAD_VIDEO',
              tabId: activeTabId,
              videoId: item.id,
              quality: 'net'
            });
            refresh();
          })
        );
      }

      const copyTarget = item.hdUrl || item.sdUrl || item.networkUrl;
      if (copyTarget) {
        const copyBtn = createButton('Copy link', 'btn-ghost', async () => {
          try {
            await navigator.clipboard.writeText(copyTarget);
            copyBtn.textContent = 'Đã copy';
            setTimeout(() => {
              copyBtn.textContent = 'Copy link';
            }, 1200);
          } catch (_) {}
        });
        actions.appendChild(copyBtn);
      }

      card.appendChild(actions);
      videoListEl.appendChild(card);
    }
  }

  async function refresh() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    activeTabId = tab ? tab.id : null;

    if (!tab || !tab.url || !tab.url.includes('facebook.com')) {
      pageStatusEl.textContent = 'Mở một tab Facebook để bắt link';
    } else {
      pageStatusEl.textContent = tab.url;
    }

    const res = await sendMessage({ type: 'GET_TAB_STATE', tabId: activeTabId });
    if (!res) return;

    const { tabState, settings } = res;
    toggleAutoEl.checked = Boolean(settings.autoDownload);
    toggleHdEl.checked = Boolean(settings.preferHd);
    historyCountEl.textContent = `Đã tải: ${(settings.downloadedKeys || []).length} video`;

    renderVideos(tabState, settings);
  }

  toggleAutoEl.addEventListener('change', async () => {
    await sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: { autoDownload: toggleAutoEl.checked }
    });
  });

  toggleHdEl.addEventListener('change', async () => {
    await sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: { preferHd: toggleHdEl.checked }
    });
  });

  btnRescan.addEventListener('click', async () => {
    if (typeof activeTabId !== 'number') return;
    btnRescan.textContent = 'Đang quét...';
    await sendMessage({ type: 'RESCAN_TAB', tabId: activeTabId });
    setTimeout(() => {
      btnRescan.textContent = 'Quét lại';
      refresh();
    }, 350);
  });

  btnClearHistory.addEventListener('click', async () => {
    await sendMessage({ type: 'CLEAR_HISTORY' });
    refresh();
  });

  refresh();
})();
