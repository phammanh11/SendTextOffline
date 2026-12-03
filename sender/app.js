'use strict';

(() => {
  const SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const TX_CHAR_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

  const PACKET_START = 0x01;
  const PACKET_DATA = 0x02;
  const PACKET_END = 0x03;
  const PACKET_HELLO = 0x04;
  const PACKET_BYE = 0x05;
  const PACKET_ACK_OK = 0x10;
  const PACKET_NACK_CRC = 0x11;
  const PACKET_NACK_MISSING = 0x12;

  const CHUNK_TIERS = [160, 80, 20]; // Adaptive MTU fallback tiers
  const MAX_MESSAGE_BYTES = 256 * 1024;
  const ACK_TIMEOUT_MS = 3500;
  const HEARTBEAT_INTERVAL_MS = 4000;
  const HISTORY_STORAGE_KEY = 'sendtext_sender_history_v1';
  const AUTOCLEAR_STORAGE_KEY = 'sendtext_sender_autoclear_v1';
  const NAME_FILTER_STORAGE_KEY = 'sendtext_sender_name_filter_v1';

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

  function encodeTextToFrames(text, chunkPayloadSize) {
    const encoder = new TextEncoder();
    const utf8Bytes = encoder.encode(text);
    if (utf8Bytes.length === 0) {
      throw new Error('Nội dung trống.');
    }
    if (utf8Bytes.length > MAX_MESSAGE_BYTES) {
      throw new Error(`Nội dung vượt quá giới hạn ${Math.round(MAX_MESSAGE_BYTES / 1024)} KB.`);
    }

    const effectiveChunk = Math.max(20, Math.min(chunkPayloadSize || CHUNK_TIERS[0], CHUNK_TIERS[0]));
    const totalChunks = Math.ceil(utf8Bytes.length / effectiveChunk);
    if (totalChunks > 0xffff) {
      throw new Error('Văn bản quá dài cho kích thước gói BLE hiện tại.');
    }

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
      const start = seq * effectiveChunk;
      const end = Math.min(start + effectiveChunk, utf8Bytes.length);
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

    return { msgId, totalChunks, totalBytes: utf8Bytes.length, crc32, chunkSize: effectiveChunk, frames };
  }

  function buildPresencePacket(type, clientId) {
    const buf = new ArrayBuffer(3);
    const view = new DataView(buf);
    view.setUint8(0, type);
    view.setUint16(1, clientId & 0xffff, false);
    return new Uint8Array(buf);
  }

  const state = {
    device: null,
    server: null,
    rxChar: null,
    txChar: null,
    clientId: (Math.floor(Math.random() * 0xfffe) + 1) & 0xffff,
    heartbeatTimer: null,
    heartbeatInFlight: false,
    ackEnabled: false,
    pendingAck: null, // { msgId, resolve, timer }
    chunkTierIndex: 0,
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
    nameFilterInput: document.getElementById('nameFilterInput'),
    scanAllToggle: document.getElementById('scanAllToggle'),
    autoClearToggle: document.getElementById('autoClearToggle'),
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
    setTimeout(() => el.remove(), 2800);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function currentChunkSize() {
    return CHUNK_TIERS[Math.min(state.chunkTierIndex, CHUNK_TIERS.length - 1)];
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
      els.connSub.textContent = state.ackEnabled
        ? 'Đã kết nối • Xác thực 2 chiều CRC32'
        : 'Đã kết nối • Sẵn sàng gửi Text';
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
    els.scanAllToggle.disabled = state.isConnecting || state.isSending;
    els.nameFilterInput.disabled = state.isConnecting || state.isSending || els.scanAllToggle.checked;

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
    const cSize = currentChunkSize();
    const chunks = bytes > 0 ? Math.ceil(bytes / cSize) : 0;
    const isOverLimit = bytes > MAX_MESSAGE_BYTES;
    els.statsText.textContent = isOverLimit
      ? `${text.length} ký tự • ${formatBytes(bytes)} (Vượt giới hạn ${Math.round(MAX_MESSAGE_BYTES / 1024)} KB!)`
      : `${text.length} ký tự • ${formatBytes(bytes)}`;
    els.statsText.classList.toggle('stats-error', isOverLimit);
    els.chunksText.textContent = `${chunks} gói BLE (MTU ${cSize}B)`;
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

  let bleWriteChain = Promise.resolve();

  function writeBlePacket(characteristic, uint8Array) {
    const run = async () => {
      if (typeof characteristic.writeValueWithResponse === 'function') {
        await characteristic.writeValueWithResponse(uint8Array);
      } else {
        await characteristic.writeValue(uint8Array);
      }
    };
    const next = bleWriteChain.then(run, run);
    bleWriteChain = next.catch(() => {});
    return next;
  }

  function handleTxNotification(event) {
    const view = event && event.target && event.target.value;
    if (!view || view.byteLength < 4) return;

    const ackType = view.getUint8(0);
    const msgId = view.getUint16(1, false);
    const code = view.getUint8(3);

    if (state.pendingAck && state.pendingAck.msgId === msgId) {
      const pending = state.pendingAck;
      state.pendingAck = null;
      clearTimeout(pending.timer);
      pending.resolve({ ackType, msgId, code });
    }
  }

  function clearPendingAck() {
    if (state.pendingAck) {
      clearTimeout(state.pendingAck.timer);
      state.pendingAck.resolve(null);
      state.pendingAck = null;
    }
  }

  function waitForAck(msgId) {
    if (!state.ackEnabled) {
      return Promise.resolve(null);
    }
    clearPendingAck();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (state.pendingAck && state.pendingAck.msgId === msgId) {
          state.pendingAck = null;
        }
        resolve(null);
      }, ACK_TIMEOUT_MS);
      state.pendingAck = { msgId, resolve, timer };
    });
  }

  function stopHeartbeat() {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    state.heartbeatInFlight = false;
  }

  async function sendPresence(type) {
    if (!isConnected() || !state.rxChar) return;
    try {
      await writeBlePacket(state.rxChar, buildPresencePacket(type, state.clientId));
    } catch {
      // Ignore transient presence write failures
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    state.heartbeatTimer = setInterval(async () => {
      if (!isConnected() || state.isSending || state.heartbeatInFlight) return;
      state.heartbeatInFlight = true;
      try {
        await writeBlePacket(state.rxChar, buildPresencePacket(PACKET_HELLO, state.clientId));
      } catch {
        // Ignore transient errors; disconnect handler will clean up if link dropped
      } finally {
        state.heartbeatInFlight = false;
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function handleDisconnected() {
    const wasManual = state.manualDisconnect;
    state.manualDisconnect = false;
    stopHeartbeat();
    clearPendingAck();
    if (state.txChar) {
      try {
        state.txChar.removeEventListener('characteristicvaluechanged', handleTxNotification);
      } catch {}
    }
    state.server = null;
    state.rxChar = null;
    state.txChar = null;
    state.ackEnabled = false;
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
      stopHeartbeat();
      clearPendingAck();
      // Tell Laptop app explicitly before disconnecting GATT (OS may keep BLE link alive)
      await sendPresence(PACKET_BYE);
      if (state.txChar) {
        try {
          state.txChar.removeEventListener('characteristicvaluechanged', handleTxNotification);
          await state.txChar.stopNotifications();
        } catch {}
      }
      try {
        state.device.gatt.disconnect();
      } catch {}
      state.server = null;
      state.rxChar = null;
      state.txChar = null;
      state.ackEnabled = false;
      updateUiState();
      return;
    }

    state.isConnecting = true;
    updateUiState();

    try {
      const namePrefix = (els.nameFilterInput.value || '').trim();
      const useScanAll = els.scanAllToggle.checked || namePrefix.length === 0;
      const requestOpts = useScanAll
        ? { acceptAllDevices: true, optionalServices: [SERVICE_UUID] }
        : { filters: [{ namePrefix }], optionalServices: [SERVICE_UUID] };

      const device = await navigator.bluetooth.requestDevice(requestOpts);
      device.removeEventListener('gattserverdisconnected', handleDisconnected);
      device.addEventListener('gattserverdisconnected', handleDisconnected);

      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE_UUID);
      const rxChar = await service.getCharacteristic(RX_CHAR_UUID);

      let txChar = null;
      let ackEnabled = false;
      try {
        txChar = await service.getCharacteristic(TX_CHAR_UUID);
        await txChar.startNotifications();
        txChar.removeEventListener('characteristicvaluechanged', handleTxNotification);
        txChar.addEventListener('characteristicvaluechanged', handleTxNotification);
        ackEnabled = true;
      } catch {
        // Fallback gracefully if client/Bluefy version does not allow TX notifications
        ackEnabled = false;
      }

      state.device = device;
      state.server = server;
      state.rxChar = rxChar;
      state.txChar = txChar;
      state.ackEnabled = ackEnabled;
      state.clientId = (Math.floor(Math.random() * 0xfffe) + 1) & 0xffff;
      state.chunkTierIndex = 0; // Start at fastest MTU tier on fresh connection
      if (device.name && !els.nameFilterInput.value.trim()) {
        els.nameFilterInput.value = device.name;
        try { localStorage.setItem(NAME_FILTER_STORAGE_KEY, device.name); } catch {}
      }
      await sendPresence(PACKET_HELLO);
      startHeartbeat();
      updateStats();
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

  async function transmitOnce(text, chunkSize) {
    const encoded = encodeTextToFrames(text, chunkSize);
    const totalFrames = encoded.frames.length;
    els.sendProgressLabel.textContent = `Đang gửi ${encoded.totalChunks} gói BLE (${encoded.chunkSize}B/gói)...`;

    // Arm ACK listener right before sending END frame
    let ackPromise = null;
    for (let i = 0; i < totalFrames; i++) {
      if (state.cancelRequested) {
        throw Object.assign(new Error('Đã hủy gửi.'), { isCancel: true });
      }
      if (i === totalFrames - 1 && state.ackEnabled) {
        ackPromise = waitForAck(encoded.msgId);
      }
      try {
        await writeBlePacket(state.rxChar, encoded.frames[i]);
      } catch (writeErr) {
        clearPendingAck();
        throw Object.assign(writeErr || new Error('BLE write failed'), { isWriteError: true, frameIndex: i });
      }

      const pct = Math.round(((i + 1) / totalFrames) * 100);
      els.sendProgressFill.style.width = `${pct}%`;
      els.sendProgressPct.textContent = `${pct}%`;
    }

    if (ackPromise) {
      els.sendProgressLabel.textContent = 'Đang chờ Laptop xác thực CRC32...';
      const ack = await ackPromise;
      if (ack && ack.ackType === PACKET_ACK_OK) {
        return { verified: true, encoded };
      }
      if (ack && (ack.ackType === PACKET_NACK_CRC || ack.ackType === PACKET_NACK_MISSING)) {
        throw Object.assign(new Error('Laptop báo lỗi toàn vẹn gói tin (CRC/Thiếu gói).'), { isNack: true });
      }
    }

    return { verified: false, encoded };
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
    if (state.currentByteLength > MAX_MESSAGE_BYTES) {
      showToast(`Nội dung vượt quá giới hạn ${Math.round(MAX_MESSAGE_BYTES / 1024)} KB.`, true);
      return;
    }

    state.isSending = true;
    state.cancelRequested = false;
    els.sendProgressWrap.classList.remove('hidden');
    els.sendProgressFill.style.width = '0%';
    els.sendProgressPct.textContent = '0%';
    updateUiState();

    const startedAt = performance.now();
    try {
      let result = null;
      let attempts = 0;
      let nackRetries = 0;
      const maxAttempts = CHUNK_TIERS.length + 2;

      while (attempts < maxAttempts) {
        attempts += 1;
        try {
          result = await transmitOnce(text, currentChunkSize());
          break;
        } catch (err) {
          if (err && err.isCancel) {
            throw err;
          }
          if (!isConnected()) {
            throw new Error('Kết nối Bluetooth bị ngắt giữa chừng.');
          }
          // Adaptive MTU downgrade on write error (e.g., iOS/Bluefy MTU limit)
          if (err && err.isWriteError && state.chunkTierIndex < CHUNK_TIERS.length - 1) {
            state.chunkTierIndex += 1;
            updateStats();
            els.sendProgressFill.style.width = '0%';
            els.sendProgressPct.textContent = '0%';
            showToast(`Tự giảm kích thước gói xuống ${currentChunkSize()}B để tương thích MTU...`);
            continue;
          }
          // Auto-retry once on NACK CRC/missing chunk (independent of MTU adjustments)
          if (err && err.isNack && nackRetries < 1) {
            nackRetries += 1;
            els.sendProgressFill.style.width = '0%';
            els.sendProgressPct.textContent = '0%';
            showToast('Phát hiện nhiễu sóng BLE, đang tự gửi lại...');
            continue;
          }
          throw err;
        }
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

      if (els.autoClearToggle.checked) {
        els.textInput.value = '';
        updateStats();
      }

      const badge = result && result.verified ? ' • CRC32 OK' : '';
      showToast(`Đã gửi ${text.length} ký tự (${elapsed} ms${badge})!`);
    } catch (err) {
      showToast(`Gửi thất bại: ${err.message || err}`, true);
    } finally {
      clearPendingAck();
      state.isSending = false;
      state.cancelRequested = false;
      setTimeout(() => {
        els.sendProgressWrap.classList.add('hidden');
      }, 650);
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
  els.textInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !els.sendBtn.disabled) {
      e.preventDefault();
      sendCurrentText();
    }
  });

  els.nameFilterInput.addEventListener('input', () => {
    try {
      localStorage.setItem(NAME_FILTER_STORAGE_KEY, els.nameFilterInput.value.trim());
    } catch {}
  });

  els.scanAllToggle.addEventListener('change', () => {
    updateUiState();
  });

  els.autoClearToggle.addEventListener('change', () => {
    try {
      localStorage.setItem(AUTOCLEAR_STORAGE_KEY, els.autoClearToggle.checked ? '1' : '0');
    } catch {}
  });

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
  els.autoClearToggle.checked = localStorage.getItem(AUTOCLEAR_STORAGE_KEY) === '1';
  els.nameFilterInput.value = localStorage.getItem(NAME_FILTER_STORAGE_KEY) || '';
  loadHistory();
  updateStats();
})();
