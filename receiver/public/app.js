'use strict';

(() => {
  const state = {
    items: [],
    selectedId: null,
    searchQuery: '',
    autoCopy: true,
    soundEnabled: true,
    sseDisconnected: false,
    clearConfirmTimer: null,
    clearConfirmArmed: false,
    eventSource: null,
  };

  const els = {
    bleBadge: document.getElementById('bleBadge'),
    bleBadgeText: document.getElementById('bleBadgeText'),
    autoCopyToggle: document.getElementById('autoCopyToggle'),
    soundToggle: document.getElementById('soundToggle'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIconSun: document.getElementById('themeIconSun'),
    themeIconMoon: document.getElementById('themeIconMoon'),
    alertBanner: document.getElementById('alertBanner'),
    alertTitle: document.getElementById('alertTitle'),
    alertMessage: document.getElementById('alertMessage'),
    retryBleBtn: document.getElementById('retryBleBtn'),
    progressBanner: document.getElementById('progressBanner'),
    progressMeta: document.getElementById('progressMeta'),
    progressFill: document.getElementById('progressFill'),
    deviceNameValue: document.getElementById('deviceNameValue'),
    connectedClientsValue: document.getElementById('connectedClientsValue'),
    serviceUuidValue: document.getElementById('serviceUuidValue'),
    historyCountValue: document.getElementById('historyCountValue'),
    testSimulateBtn: document.getElementById('testSimulateBtn'),
    latestMeta: document.getElementById('latestMeta'),
    downloadTxtBtn: document.getElementById('downloadTxtBtn'),
    copyLatestBtn: document.getElementById('copyLatestBtn'),
    latestEmptyState: document.getElementById('latestEmptyState'),
    latestContent: document.getElementById('latestContent'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    clearAllBtnText: document.getElementById('clearAllBtnText'),
    searchInput: document.getElementById('searchInput'),
    historyLoading: document.getElementById('historyLoading'),
    historyEmpty: document.getElementById('historyEmpty'),
    historyList: document.getElementById('historyList'),
    toastContainer: document.getElementById('toastContainer'),
  };

  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = `toast${isError ? ' toast-error' : ''}`;
    el.textContent = message;
    els.toastContainer.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 2800);
  }

  function playNotificationChime() {
    if (!state.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.09);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.24);
      setTimeout(() => {
        ctx.close().catch(() => {});
      }, 350);
    } catch {
      // Ignore if audio autoplay is blocked before user gesture
    }
  }

  function formatTime(iso) {
    try {
      const d = new Date(iso);
      return d.toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        day: '2-digit',
        month: '2-digit',
      });
    } catch {
      return iso || '';
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('sendtext_receiver_theme', theme);
    if (theme === 'dark') {
      els.themeIconSun.classList.remove('hidden');
      els.themeIconMoon.classList.add('hidden');
    } else {
      els.themeIconSun.classList.add('hidden');
      els.themeIconMoon.classList.remove('hidden');
    }
  }

  function resetClearConfirm() {
    if (state.clearConfirmTimer) {
      clearTimeout(state.clearConfirmTimer);
      state.clearConfirmTimer = null;
    }
    state.clearConfirmArmed = false;
    els.clearAllBtnText.textContent = 'Xóa hết';
  }

  function renderStatus(status) {
    els.deviceNameValue.textContent = status.deviceName || 'SendText-PC';
    if (status.serviceUuid) {
      els.serviceUuidValue.textContent = status.serviceUuid;
    }
    const clientCount = Number(status.connectedClients || 0);
    els.connectedClientsValue.textContent = clientCount > 0
      ? `${clientCount} thiết bị đang nối`
      : '0 thiết bị';

    els.historyCountValue.textContent = String(status.historyCount ?? state.items.length);
    state.autoCopy = Boolean(status.autoCopy);
    els.autoCopyToggle.checked = state.autoCopy;
    if (typeof status.soundEnabled === 'boolean') {
      state.soundEnabled = status.soundEnabled;
      els.soundToggle.checked = state.soundEnabled;
    }

    els.bleBadge.className = 'status-pill';
    const bleStatus = status.bleStatus || 'STARTING';

    if (bleStatus === 'ADVERTISING') {
      els.bleBadge.classList.add('status-advertising');
      els.bleBadgeText.textContent = clientCount > 0
        ? `Điện thoại đã kết nối (${clientCount})`
        : 'BLE Sẵn sàng nhận';
      els.alertBanner.classList.add('hidden');
    } else if (bleStatus === 'BLUETOOTH_OFF') {
      els.bleBadge.classList.add('status-off');
      els.bleBadgeText.textContent = 'Bluetooth đang tắt';
      els.alertTitle.textContent = 'Bluetooth trên Windows đang tắt';
      els.alertMessage.textContent = status.bleMessage || 'Hãy bật Bluetooth trong Windows Settings (sẽ tự động nhận ngay khi bật).';
      els.alertBanner.classList.remove('hidden');
    } else if (bleStatus === 'ERROR' || bleStatus === 'NO_ADAPTER' || bleStatus === 'UNSUPPORTED' || bleStatus === 'STOPPED') {
      els.bleBadge.classList.add('status-error');
      els.bleBadgeText.textContent = 'BLE chưa hoạt động';
      els.alertTitle.textContent = 'Không thể phát Bluetooth BLE';
      els.alertMessage.textContent = status.bleMessage || 'Kiểm tra phần cứng Bluetooth và thử lại.';
      els.alertBanner.classList.remove('hidden');
    } else {
      els.bleBadge.classList.add('status-starting');
      els.bleBadgeText.textContent = 'Đang khởi động BLE...';
      els.alertBanner.classList.add('hidden');
    }
  }

  function getSelectedItem() {
    return state.items.find((x) => x.id === state.selectedId) || state.items[0] || null;
  }

  function renderSelectedItem() {
    const item = getSelectedItem();
    if (!item) {
      state.selectedId = null;
      els.latestEmptyState.classList.remove('hidden');
      els.latestContent.classList.add('hidden');
      els.latestMeta.classList.add('hidden');
      els.copyLatestBtn.disabled = true;
      els.downloadTxtBtn.disabled = true;
      return;
    }

    state.selectedId = item.id;
    els.latestEmptyState.classList.add('hidden');
    els.latestContent.classList.remove('hidden');
    els.latestContent.textContent = item.text;
    els.latestMeta.classList.remove('hidden');
    els.latestMeta.textContent = `${formatTime(item.receivedAt)} • ${item.charLength} ký tự (${formatBytes(item.byteLength)}) • CRC32 OK`;
    els.copyLatestBtn.disabled = false;
    els.downloadTxtBtn.disabled = false;
  }

  function renderHistory() {
    els.historyLoading.classList.add('hidden');
    els.clearAllBtn.disabled = state.items.length === 0;
    els.historyCountValue.textContent = String(state.items.length);

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = q
      ? state.items.filter((item) => item.text.toLowerCase().includes(q))
      : state.items;

    els.historyList.textContent = '';

    if (filtered.length === 0) {
      els.historyEmpty.textContent = state.items.length === 0
        ? 'Chưa có lịch sử nào.'
        : 'Không tìm thấy văn bản phù hợp.';
      els.historyEmpty.classList.remove('hidden');
      renderSelectedItem();
      return;
    }

    els.historyEmpty.classList.add('hidden');

    for (const item of filtered) {
      const li = document.createElement('li');
      li.className = `history-item${item.id === state.selectedId ? ' active' : ''}`;
      li.setAttribute('tabindex', '0');

      const top = document.createElement('div');
      top.className = 'history-item-top';

      const timeEl = document.createElement('span');
      timeEl.className = 'history-time';
      timeEl.textContent = `${formatTime(item.receivedAt)} • ${item.charLength} ký tự`;

      const actions = document.createElement('div');
      actions.className = 'history-item-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mini-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyItemById(item.id);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini-btn mini-btn-danger';
      delBtn.textContent = 'Xóa';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteItemById(item.id);
      });

      actions.appendChild(copyBtn);
      actions.appendChild(delBtn);
      top.appendChild(timeEl);
      top.appendChild(actions);

      const preview = document.createElement('p');
      preview.className = 'history-preview';
      preview.textContent = item.text;

      li.appendChild(top);
      li.appendChild(preview);

      li.addEventListener('click', () => {
        state.selectedId = item.id;
        renderHistory();
      });
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          state.selectedId = item.id;
          renderHistory();
        }
      });

      els.historyList.appendChild(li);
    }

    renderSelectedItem();
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function loadInitialData() {
    try {
      const [status, historyData] = await Promise.all([
        apiFetch('/api/status'),
        apiFetch('/api/history'),
      ]);
      state.items = Array.isArray(historyData.items) ? historyData.items : [];
      if (!state.selectedId || !state.items.some((x) => x.id === state.selectedId)) {
        state.selectedId = state.items[0]?.id || null;
      }
      renderStatus(status);
      renderHistory();
    } catch (err) {
      els.historyLoading.textContent = `Không kết nối được server cục bộ: ${err.message}`;
      showToast('Lỗi tải dữ liệu từ server cục bộ', true);
    }
  }

  async function copyItemById(id) {
    try {
      await apiFetch('/api/copy', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      showToast('Đã copy vào Clipboard Windows!');
    } catch (err) {
      showToast(`Lỗi copy: ${err.message}`, true);
    }
  }

  function downloadSelectedAsTxt() {
    const item = getSelectedItem();
    if (!item) return;
    const blob = new Blob([item.text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date(item.receivedAt || Date.now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `SendText-${stamp}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Đã tải file .txt');
  }

  async function deleteItemById(id) {
    try {
      await apiFetch(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.items = state.items.filter((x) => x.id !== id);
      if (state.selectedId === id) {
        state.selectedId = state.items[0]?.id || null;
      }
      renderHistory();
      showToast('Đã xóa mục khỏi lịch sử');
    } catch (err) {
      showToast(`Lỗi xóa: ${err.message}`, true);
    }
  }

  function connectSse() {
    if (state.eventSource) {
      state.eventSource.close();
    }
    const es = new EventSource('/api/events');
    state.eventSource = es;

    es.onopen = () => {
      if (state.sseDisconnected) {
        state.sseDisconnected = false;
        showToast('Đã kết nối lại với server cục bộ');
        loadInitialData();
      }
    };

    es.onerror = () => {
      if (!state.sseDisconnected) {
        state.sseDisconnected = true;
        els.bleBadge.className = 'status-pill status-error';
        els.bleBadgeText.textContent = 'Mất kết nối server';
        els.alertTitle.textContent = 'Mất kết nối tới server cục bộ';
        els.alertMessage.textContent = 'Có thể cửa sổ Start-Receiver.bat đã bị đóng. Hãy mở lại để tiếp tục nhận text.';
        els.alertBanner.classList.remove('hidden');
      }
    };

    es.addEventListener('status', (e) => {
      try {
        renderStatus(JSON.parse(e.data));
      } catch {}
    });

    es.addEventListener('progress', (e) => {
      try {
        const p = JSON.parse(e.data);
        if (p.percent >= 100) {
          els.progressFill.style.width = '100%';
          els.progressMeta.textContent = '100%';
          setTimeout(() => {
            els.progressBanner.classList.add('hidden');
          }, 500);
        } else {
          els.progressBanner.classList.remove('hidden');
          els.progressFill.style.width = `${p.percent}%`;
          els.progressMeta.textContent = `${p.percent}% (${p.receivedChunks}/${p.totalChunks} gói)`;
        }
      } catch {}
    });

    es.addEventListener('message', (e) => {
      try {
        const item = JSON.parse(e.data);
        state.items = [item, ...state.items.filter((x) => x.id !== item.id)];
        state.selectedId = item.id;
        renderHistory();
        playNotificationChime();
        const suffix = item.copiedToClipboard ? ' (đã tự động Copy)' : '';
        showToast(`Đã nhận ${item.charLength} ký tự${suffix}`);
      } catch {}
    });

    es.addEventListener('history_updated', (e) => {
      try {
        const data = JSON.parse(e.data);
        state.items = Array.isArray(data.items) ? data.items : [];
        if (!state.items.some((x) => x.id === state.selectedId)) {
          state.selectedId = state.items[0]?.id || null;
        }
        renderHistory();
      } catch {}
    });

    es.addEventListener('transfer_error', (e) => {
      try {
        const err = JSON.parse(e.data);
        els.progressBanner.classList.add('hidden');
        showToast(`Lỗi nhận BLE: ${err.message || err.code}`, true);
      } catch {}
    });
  }

  // Event bindings
  els.autoCopyToggle.addEventListener('change', async () => {
    const autoCopy = els.autoCopyToggle.checked;
    try {
      await apiFetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ autoCopy }),
      });
      showToast(autoCopy ? 'Đã bật tự động Copy Clipboard' : 'Đã tắt tự động Copy Clipboard');
    } catch (err) {
      els.autoCopyToggle.checked = !autoCopy;
      showToast(`Không lưu được cài đặt: ${err.message}`, true);
    }
  });

  els.soundToggle.addEventListener('change', async () => {
    const soundEnabled = els.soundToggle.checked;
    try {
      await apiFetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ soundEnabled }),
      });
      state.soundEnabled = soundEnabled;
      if (soundEnabled) playNotificationChime();
      showToast(soundEnabled ? 'Đã bật âm báo khi nhận tin mới' : 'Đã tắt âm báo');
    } catch (err) {
      els.soundToggle.checked = !soundEnabled;
      showToast(`Không lưu được cài đặt: ${err.message}`, true);
    }
  });

  els.copyLatestBtn.addEventListener('click', () => {
    if (state.selectedId) {
      copyItemById(state.selectedId);
    }
  });

  els.downloadTxtBtn.addEventListener('click', downloadSelectedAsTxt);

  els.clearAllBtn.addEventListener('click', async () => {
    if (!state.clearConfirmArmed) {
      state.clearConfirmArmed = true;
      els.clearAllBtnText.textContent = 'Xác nhận xóa?';
      state.clearConfirmTimer = setTimeout(resetClearConfirm, 3000);
      return;
    }
    resetClearConfirm();
    try {
      await apiFetch('/api/history', { method: 'DELETE' });
      state.items = [];
      state.selectedId = null;
      renderHistory();
      showToast('Đã xóa toàn bộ lịch sử');
    } catch (err) {
      showToast(`Lỗi xóa lịch sử: ${err.message}`, true);
    }
  });

  els.retryBleBtn.addEventListener('click', async () => {
    els.retryBleBtn.disabled = true;
    try {
      await apiFetch('/api/ble/restart', { method: 'POST', body: '{}' });
      showToast('Đang thử khởi động lại Bluetooth BLE...');
    } catch (err) {
      showToast(`Lỗi khởi động lại BLE: ${err.message}`, true);
    } finally {
      setTimeout(() => {
        els.retryBleBtn.disabled = false;
      }, 1000);
    }
  });

  els.testSimulateBtn.addEventListener('click', async () => {
    els.testSimulateBtn.disabled = true;
    try {
      const sampleText = [
        'Xin chào! Đây là tin nhắn kiểm thử giao thức BLE v2 UTF-8 tiếng Việt có dấu.',
        'Dòng 2: Kiểm tra ký tự đặc biệt: <>&"\' `code` — 100% nguyên vẹn & xác thực CRC32.',
        `Thời gian test: ${new Date().toLocaleTimeString('vi-VN')}`,
      ].join('\n');
      const res = await apiFetch('/api/simulate', {
        method: 'POST',
        body: JSON.stringify({ text: sampleText }),
      });
      showToast(`Test thành công (${res.framesCount} gói BLE)!`);
    } catch (err) {
      showToast(`Test thất bại: ${err.message}`, true);
    } finally {
      els.testSimulateBtn.disabled = false;
    }
  });

  els.searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderHistory();
  });

  els.themeToggleBtn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  window.addEventListener('beforeunload', () => {
    if (state.eventSource) {
      state.eventSource.close();
    }
  });

  // Init
  const savedTheme = localStorage.getItem('sendtext_receiver_theme') || 'dark';
  applyTheme(savedTheme);
  loadInitialData();
  connectSse();
})();
