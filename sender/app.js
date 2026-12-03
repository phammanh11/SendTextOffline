'use strict';

(() => {
  const SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const PACKET_START = 0x01;
  const PACKET_DATA = 0x02;
  const PACKET_END = 0x03;
  const MAX_CHUNK_PAYLOAD = 160;
  const MAX_MESSAGE_BYTES = 256 * 1024;
  const HISTORY_STORAGE_KEY = 'sendtext_sender_history_v1';

  // IEEE 802.3 CRC32 table (matches shared/protocol.js byte-for-byte)
  const CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC32_TABLE[i] = c >>> 0;
  }

  function computeCrc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function encodeTextToFrames(text) {
    const encoder = new TextEncoder();
    const utf8Bytes = encoder.encode(text);
    if (utf8Bytes.length === 0) {
      throw new Error('Nội dung trống.');
    }
    if (utf8Bytes.length > MAX_MESSAGE_BYTES) {
      throw new Error(`Nội dung vượt quá giới hạn ${Math.round(MAX_MESSAGE_BYTES / 1024)} KB.`);
    }

    const totalChunks = Math.ceil(utf8Bytes.length / MAX_CHUNK_PAYLOAD);
    const msgId = (Math.floor(Math.random() * 0xfffe) + 1) & 0xffff;
    const crc32 = computeCrc32(utf8Bytes);
    const frames = [];

    // START frame (14 bytes)
    const startBuf = new ArrayBuffer(14);
    const startView = new DataView(startBuf);
    startView.setUint8(0, PACKET_START);
    startView.setUint16(1, msgId, false);
    startView.setUint16(3, totalChunks, false);
    startView.setUint32(5, utf8Bytes.length, false);
    startView.setUint32(9, crc32, false);
    startView.setUint8(13, 0x00);
    frames.push(new Uint8Array(startBuf));

    // DATA frames
    for (let seq = 0; seq < totalChunks; seq++) {
      const start = seq * MAX_CHUNK_PAYLOAD;
      const end = Math.min(start + MAX_CHUNK_PAYLOAD, utf8Bytes.length);
      const slice = utf8Bytes.subarray(start, end);
      const dataFrame = new Uint8Array(5 + slice.length);
      const view = new DataView(dataFrame.buffer);
      view.setUint8(0, PACKET_DATA);
      view.setUint16(1, msgId, false);
      view.setUint16(3, seq, false);
      dataFrame.set(slice, 5);
      frames.push(dataFrame);
    }

    // END frame (3 bytes)
    const endBuf = new ArrayBuffer(3);
    const endView = new DataView(endBuf);
    endView.setUint8(0, PACKET_END);
    endView.setUint16(1, msgId, false);
    frames.push(new Uint8Array(endBuf));

    return { msgId, totalChunks, totalBytes: utf8Bytes.length, crc32, frames };
  }

  const state = {
    device: null,
    server: null,
    rxChar: null,
    isConnecting: false,
    isSending: false,
    cancelRequested: false,
    manualDisconnect: false,
    currentByteLength: 0,
    history: [],
  };

  const els = {
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    iconSun: document.getElementById('iconSun'),
    iconMoon: document.getElementById('iconMoon'),
    unsupportedBanner: document.getElementById('unsupportedBanner'),
    connDot: document.getElementById('connDot'),
    connTitle: document.getElementById('connTitle'),
    connSub: document.getElementById('connSub'),
    connectBtn: document.getElementById('connectBtn'),
    connectBtnText: document.getElementById('connectBtnText'),
    scanAllToggle: document.getElementById('scanAllToggle'),
    pasteBtn: document.getElementById('pasteBtn'),
    clearBtn: document.getElementById('clearBtn'),
    textInput: document.getElementById('textInput'),
    statsText: document.getElementById('statsText'),
    chunksText: document.getElementById('chunksText'),
    sendProgressWrap: document.getElementById('sendProgressWrap'),
    sendProgressLabel: document.getElementById('sendProgressLabel'),
    sendProgressPct: document.getElementById('sendProgressPct'),
    sendProgressFill: document.getElementById('sendProgressFill'),
    sendBtn: document.getElementById('sendBtn'),
    cancelSendBtn: document.getElementById('cancelSendBtn'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    historyEmpty: document.getElementById('historyEmpty'),
    historyList: document.getElementById('historyList'),
    toastContainer: document.getElementById('toastContainer'),
  };

  function showToast(message, isError = false) {
    const el = document.createElement('div');
    el.className = `toast${isError ? ' toast-error' : ''}`;
    el.textContent = message;
    els.toastContainer.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('sendtext_sender_theme', theme);
    if (theme === 'dark') {
      els.iconSun.classList.remove('hidden');
      els.iconMoon.classList.add('hidden');
    } else {
      els.iconSun.classList.add('hidden');
      els.iconMoon.classList.remove('hidden');
    }
  }

  function isConnected() {
    return Boolean(state.device && state.device.gatt && state.device.gatt.connected && state.rxChar);
  }

  function updateUiState() {
    const connected = isConnected();
    const hasText = els.textInput.value.trim().length > 0;
    const bleSupported = Boolean(navigator.bluetooth);

    if (!bleSupported) {
      els.unsupportedBanner.classList.remove('hidden');
      els.connectBtn.disabled = true;
    } else {
      els.unsupportedBanner.classList.add('hidden');
      els.connectBtn.disabled = state.isConnecting || state.isSending;
    }

    if (state.isConnecting) {
      els.connDot.className = 'conn-dot dot-connecting';
      els.connTitle.textContent = 'Đang kết nối Bluetooth...';
      els.connSub.textContent = 'Chọn tên Laptop của bạn trong danh sách';
      els.connectBtnText.textContent = 'Đang dò...';
    } else if (connected) {
      els.connDot.className = 'conn-dot dot-connected';
      els.connTitle.textContent = state.device.name || 'Laptop BLE';
      els.connSub.textContent = 'Đã kết nối • Sẵn sàng gửi Text';
      els.connectBtnText.textContent = 'Ngắt kết nối';
    } else {
      els.connDot.className = 'conn-dot dot-disconnected';
      els.connTitle.textContent = 'Chưa kết nối Laptop';
      els.connSub.textContent = 'Bật Bluetooth trên cả 2 máy rồi bấm Kết nối';
      els.connectBtnText.textContent = 'Kết nối';
    }

    const isOverLimit = state.currentByteLength > MAX_MESSAGE_BYTES;
    els.sendBtn.disabled = !connected || !hasText || isOverLimit || state.isSending;
    els.textInput.disabled = state.isSending;
    els.pasteBtn.disabled = state.isSending;
    els.clearBtn.disabled = state.isSending || els.textInput.value.length === 0;

    if (state.isSending) {
      els.cancelSendBtn.classList.remove('hidden');
    } else {
      els.cancelSendBtn.classList.add('hidden');
    }
  }

  function updateStats() {
    const text = els.textInput.value;
    const bytes = new TextEncoder().encode(text).length;
    state.currentByteLength = bytes;
    const chunks = bytes > 0 ? Math.ceil(bytes / MAX_CHUNK_PAYLOAD) : 0;
    const isOverLimit = bytes > MAX_MESSAGE_BYTES;
    els.statsText.textContent = isOverLimit
      ? `${text.length} ký tự • ${formatBytes(bytes)} (Vượt giới hạn ${Math.round(MAX_MESSAGE_BYTES / 1024)} KB!)`
      : `${text.length} ký tự • ${formatBytes(bytes)}`;
    els.statsText.classList.toggle('stats-error', isOverLimit);
    els.chunksText.textContent = `${chunks} gói BLE`;
    updateUiState();
  }

  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      state.history = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(state.history)) state.history = [];
    } catch {
      state.history = [];
    }
    renderHistory();
  }

  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(state.history.slice(0, 15)));
    } catch {}
  }

  function renderHistory() {
    els.historyList.textContent = '';
    if (state.history.length === 0) {
      els.historyEmpty.classList.remove('hidden');
      return;
    }
    els.historyEmpty.classList.add('hidden');

    for (const item of state.history) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const top = document.createElement('div');
      top.className = 'history-item-top';

      const meta = document.createElement('span');
      meta.className = 'history-meta';
      meta.textContent = `${item.time} • ${item.chars} ký tự`;

      const reuseBtn = document.createElement('button');
      reuseBtn.type = 'button';
      reuseBtn.className = 'mini-btn';
      reuseBtn.textContent = 'Điền lại';
      reuseBtn.addEventListener('click', () => {
        els.textInput.value = item.text;
        updateStats();
        els.textInput.focus();
      });

      top.appendChild(meta);
      top.appendChild(reuseBtn);

      const p = document.createElement('p');
      p.className = 'history-text';
      p.textContent = item.text;

      li.appendChild(top);
      li.appendChild(p);
      els.historyList.appendChild(li);
    }
  }

  async function writeBlePacket(characteristic, uint8Array) {
    if (typeof characteristic.writeValueWithResponse === 'function') {
      await characteristic.writeValueWithResponse(uint8Array);
    } else {
      await characteristic.writeValue(uint8Array);
    }
  }

  function handleDisconnected() {
    const wasManual = state.manualDisconnect;
    state.manualDisconnect = false;
    state.server = null;
    state.rxChar = null;
    state.isConnecting = false;
    updateUiState();
    showToast(
      wasManual ? 'Đã ngắt kết nối với Laptop' : 'Mất kết nối Bluetooth với Laptop',
      !wasManual
    );
  }

  async function toggleConnection() {
    if (!navigator.bluetooth) {
      showToast('Trình duyệt không hỗ trợ Web Bluetooth. Hãy mở bằng Bluefy.', true);
      return;
    }

    if (isConnected()) {
      state.manualDisconnect = true;
      try {
        state.device.gatt.disconnect();
      } catch {}
      state.server = null;
      state.rxChar = null;
      updateUiState();
      return;
    }

    state.isConnecting = true;
    updateUiState();

    try {
      const requestOpts = els.scanAllToggle.checked
        ? { acceptAllDevices: true, optionalServices: [SERVICE_UUID] }
        : { filters: [{ services: [SERVICE_UUID] }], optionalServices: [SERVICE_UUID] };

      const device = await navigator.bluetooth.requestDevice(requestOpts);
      device.removeEventListener('gattserverdisconnected', handleDisconnected);
      device.addEventListener('gattserverdisconnected', handleDisconnected);

      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE_UUID);
      const rxChar = await service.getCharacteristic(RX_CHAR_UUID);

      state.device = device;
      state.server = server;
      state.rxChar = rxChar;
      showToast(`Đã kết nối tới ${device.name || 'Laptop'}!`);
    } catch (err) {
      if (err && err.name !== 'NotFoundError') {
        showToast(`Lỗi kết nối: ${err.message || err}`, true);
      }
    } finally {
      state.isConnecting = false;
      updateUiState();
    }
  }

  async function sendCurrentText() {
    if (!isConnected()) {
      showToast('Hãy kết nối Bluetooth tới Laptop trước.', true);
      return;
    }
    const text = els.textInput.value;
    if (text.trim().length === 0) {
      showToast('Vui lòng nhập hoặc dán nội dung cần gửi.', true);
      return;
    }

    let encoded;
    try {
      encoded = encodeTextToFrames(text);
    } catch (err) {
      showToast(err.message, true);
      return;
    }

    state.isSending = true;
    state.cancelRequested = false;
    els.sendProgressWrap.classList.remove('hidden');
    els.sendProgressFill.style.width = '0%';
    els.sendProgressPct.textContent = '0%';
    els.sendProgressLabel.textContent = `Đang gửi ${encoded.totalChunks} gói BLE...`;
    updateUiState();

    const startedAt = performance.now();
    try {
      const totalFrames = encoded.frames.length;
      for (let i = 0; i < totalFrames; i++) {
        if (state.cancelRequested) {
          throw new Error('Đã hủy gửi.');
        }
        await writeBlePacket(state.rxChar, encoded.frames[i]);
        const pct = Math.round(((i + 1) / totalFrames) * 100);
        els.sendProgressFill.style.width = `${pct}%`;
        els.sendProgressPct.textContent = `${pct}%`;
      }

      const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
      state.history.unshift({
        text,
        chars: text.length,
        time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      });
      state.history = state.history.slice(0, 15);
      saveHistory();
      renderHistory();

      showToast(`Đã gửi xong ${text.length} ký tự (${elapsed} ms)!`);
    } catch (err) {
      showToast(`Gửi thất bại: ${err.message || err}`, true);
    } finally {
      state.isSending = false;
      state.cancelRequested = false;
      setTimeout(() => {
        els.sendProgressWrap.classList.add('hidden');
      }, 600);
      updateUiState();
    }
  }

  // Event listeners
  els.connectBtn.addEventListener('click', toggleConnection);
  els.sendBtn.addEventListener('click', sendCurrentText);
  els.cancelSendBtn.addEventListener('click', () => {
    state.cancelRequested = true;
  });

  els.textInput.addEventListener('input', updateStats);

  els.pasteBtn.addEventListener('click', async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const clip = await navigator.clipboard.readText();
        if (clip) {
          els.textInput.value = clip;
          updateStats();
          showToast('Đã dán từ Clipboard');
          return;
        }
      }
      els.textInput.focus();
      showToast('Hãy chạm giữ vào ô văn bản và chọn Dán (Paste)');
    } catch {
      els.textInput.focus();
      showToast('Hãy chạm giữ vào ô văn bản và chọn Dán (Paste)');
    }
  });

  els.clearBtn.addEventListener('click', () => {
    els.textInput.value = '';
    updateStats();
    els.textInput.focus();
  });

  els.clearHistoryBtn.addEventListener('click', () => {
    state.history = [];
    saveHistory();
    renderHistory();
    showToast('Đã xóa lịch sử gửi');
  });

  els.themeToggleBtn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  // Init
  const savedTheme = localStorage.getItem('sendtext_sender_theme') || 'dark';
  applyTheme(savedTheme);
  loadHistory();
  updateStats();
})();
