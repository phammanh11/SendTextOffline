'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const {
  BLE_UUIDS,
  MAX_MESSAGE_BYTES,
  encodeTextToFrames,
  BleFrameAssembler,
} = require('../shared/protocol');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 4789);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const BIN_DIR = path.join(__dirname, 'bin');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const BLE_SOURCE_PATH = path.join(__dirname, 'BleGattServer.cs');
const BLE_EXE_PATH = path.join(BIN_DIR, 'BleGattServer.exe');
const MAX_HISTORY_ITEMS = 100;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function loadJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function saveJsonSafe(filePath, data) {
  ensureDir(path.dirname(filePath));
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = `${filePath}.${uniqueSuffix}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function findDotNetFrameworkDir() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'csc.exe'))) {
      return dir;
    }
  }
  return null;
}

function ensureBleExecutable() {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'BLE WinRT GATT Server chi ho tro Windows 10/11.' };
  }

  ensureDir(BIN_DIR);

  let needsCompile = true;
  if (fs.existsSync(BLE_EXE_PATH) && fs.existsSync(BLE_SOURCE_PATH)) {
    const exeStat = fs.statSync(BLE_EXE_PATH);
    const srcStat = fs.statSync(BLE_SOURCE_PATH);
    if (exeStat.mtimeMs >= srcStat.mtimeMs && exeStat.size > 0) {
      needsCompile = false;
    }
  }

  if (!needsCompile) {
    return { ok: true, exePath: BLE_EXE_PATH, compiledNow: false };
  }

  const netDir = findDotNetFrameworkDir();
  if (!netDir) {
    return { ok: false, error: 'Khong tim thay trinh bien dich .NET Framework (csc.exe) tren Windows.' };
  }

  const windir = process.env.WINDIR || 'C:\\Windows';
  const winMetaDir = path.join(windir, 'System32', 'WinMetadata');
  const cscPath = path.join(netDir, 'csc.exe');

  const refs = [
    path.join(netDir, 'System.Runtime.dll'),
    path.join(netDir, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
    path.join(winMetaDir, 'Windows.Foundation.winmd'),
    path.join(winMetaDir, 'Windows.Devices.winmd'),
    path.join(winMetaDir, 'Windows.Storage.winmd'),
  ];

  for (const ref of refs) {
    if (!fs.existsSync(ref)) {
      return { ok: false, error: `Thieu thanh phan Windows WinRT: ${ref}` };
    }
  }

  const args = [
    '/nologo',
    '/optimize+',
    '/target:exe',
    `/out:${BLE_EXE_PATH}`,
    ...refs.map((r) => `/r:${r}`),
    BLE_SOURCE_PATH,
  ];

  const result = spawnSync(cscPath, args, {
    encoding: 'utf8',
    windowsHide: true,
  });

  if (result.status !== 0) {
    const detail = (result.stdout || result.stderr || 'Unknown compiler error').trim();
    return { ok: false, error: `Loi bien dich BleGattServer.cs: ${detail}` };
  }

  return { ok: true, exePath: BLE_EXE_PATH, compiledNow: true };
}

function copyTextToWindowsClipboard(text) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({ ok: false, error: 'Clipboard helper is Windows-only' });
    }
    const psCmd = '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t';
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve({ ok: true });
      } else {
        resolve({ ok: false, error: stderr.trim() || `Exit code ${code}` });
      }
    });

    child.stdin.write(text, 'utf8');
    child.stdin.end();
  });
}

function createReceiverApp(options = {}) {
  const enableBle = options.enableBle !== false;
  const historyPath = options.historyFile || HISTORY_FILE;
  const settingsPath = options.settingsFile || SETTINGS_FILE;

  let history = loadJsonSafe(historyPath, []);
  if (!Array.isArray(history)) history = [];

  const loadedSettings = loadJsonSafe(settingsPath, { autoCopy: true, soundEnabled: true });
  const settings = {
    autoCopy: typeof loadedSettings.autoCopy === 'boolean' ? loadedSettings.autoCopy : true,
    soundEnabled: typeof loadedSettings.soundEnabled === 'boolean' ? loadedSettings.soundEnabled : true,
  };

  let bleState = {
    status: enableBle ? 'STARTING' : 'DISABLED',
    deviceName: os.hostname() || 'SendText-PC',
    serviceUuid: BLE_UUIDS.SERVICE,
    connectedClients: 0,
    message: enableBle
      ? 'Đang khởi động Native WinRT BLE Server...'
      : 'Chế độ kiểm thử (BLE disabled)',
    updatedAt: new Date().toISOString(),
  };

  const sseClients = new Set();
  const activeClients = new Map(); // clientId -> lastSeenMs (App-level BLE presence)
  const CLIENT_PRESENCE_TIMEOUT_MS = options.clientPresenceTimeoutMs || 10000;
  let bleProcess = null;
  let bleRetryTimer = null;

  function syncActiveClientsCount() {
    const count = activeClients.size;
    if (bleState.connectedClients !== count) {
      updateBleState({ connectedClients: count });
    }
  }

  function pruneExpiredClients(now = Date.now()) {
    let removed = false;
    for (const [cid, lastSeen] of activeClients.entries()) {
      if (now - lastSeen > CLIENT_PRESENCE_TIMEOUT_MS) {
        activeClients.delete(cid);
        removed = true;
      }
    }
    if (removed) {
      syncActiveClientsCount();
    }
  }

  function touchAllActiveClients(now = Date.now()) {
    if (activeClients.size === 0) {
      activeClients.set(0, now);
      syncActiveClientsCount();
      return;
    }
    for (const cid of activeClients.keys()) {
      activeClients.set(cid, now);
    }
  }

  function handleIncomingBlePacket(rawBuf) {
    const feedRes = assembler.feedPacket(rawBuf);
    if (!feedRes) return null;

    if (feedRes.status === 'hello') {
      activeClients.delete(0); // Replace fallback slot with real clientId
      activeClients.set(feedRes.clientId, Date.now());
      syncActiveClientsCount();
      return feedRes;
    }

    if (feedRes.status === 'bye') {
      activeClients.delete(0);
      activeClients.delete(feedRes.clientId);
      syncActiveClientsCount();
      return feedRes;
    }

    // Any real transfer packet also proves client is alive
    if (feedRes.status === 'started' || feedRes.status === 'chunk' || feedRes.status === 'complete') {
      touchAllActiveClients();
    }

    if (feedRes.ack) {
      sendBleCommand(`NOTIFY:${feedRes.ack.toString('base64')}`);
    }
    return feedRes;
  }

  function broadcastSse(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function getStatusPayload() {
    return {
      bleStatus: bleState.status,
      bleMessage: bleState.message,
      deviceName: bleState.deviceName,
      serviceUuid: bleState.serviceUuid,
      connectedClients: bleState.connectedClients,
      autoCopy: settings.autoCopy,
      soundEnabled: settings.soundEnabled,
      historyCount: history.length,
      serverPort: PORT,
      updatedAt: bleState.updatedAt,
    };
  }

  function updateBleState(partial) {
    bleState = {
      ...bleState,
      ...partial,
      updatedAt: new Date().toISOString(),
    };
    broadcastSse('status', getStatusPayload());
  }

  function sendBleCommand(commandLine) {
    if (bleProcess && bleProcess.stdin && !bleProcess.stdin.destroyed) {
      try {
        bleProcess.stdin.write(`${commandLine}\n`, 'utf8');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async function recordCompletedMessage(result, source = 'ble') {
    const item = {
      id: crypto.randomUUID(),
      msgId: result.msgId,
      text: result.text,
      byteLength: result.byteLength,
      charLength: result.charLength,
      crc32: result.crc32,
      durationMs: result.durationMs,
      source,
      receivedAt: new Date().toISOString(),
      copiedToClipboard: false,
    };

    if (settings.autoCopy && options.enableClipboard !== false) {
      const clipRes = await copyTextToWindowsClipboard(item.text);
      item.copiedToClipboard = clipRes.ok;
    }

    history.unshift(item);
    if (history.length > MAX_HISTORY_ITEMS) {
      history = history.slice(0, MAX_HISTORY_ITEMS);
    }
    saveJsonSafe(historyPath, history);

    broadcastSse('message', item);
    broadcastSse('status', getStatusPayload());
    return item;
  }

  const assembler = new BleFrameAssembler({
    onProgress(progress) {
      broadcastSse('progress', progress);
    },
    onComplete(result) {
      recordCompletedMessage(result, 'ble').catch((err) => {
        console.error('[Receiver] Failed to record message:', err);
      });
    },
    onError(errInfo) {
      broadcastSse('transfer_error', errInfo);
    },
  });

  const cleanupTimer = setInterval(() => {
    assembler.cleanupExpired();
    pruneExpiredClients();
  }, 2000);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  function stopBleWorker() {
    if (bleRetryTimer) {
      clearTimeout(bleRetryTimer);
      bleRetryTimer = null;
    }
    if (bleProcess) {
      const proc = bleProcess;
      bleProcess = null;
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('QUIT\n');
          proc.stdin.end();
        }
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill();
        } catch {
          // ignore
        }
      }, 250);
    }
  }

  function startBleWorker() {
    if (!enableBle) return;
    stopBleWorker();

    updateBleState({
      status: 'STARTING',
      connectedClients: 0,
      message: 'Đang chuẩn bị Native WinRT BLE Server...',
    });

    const buildRes = ensureBleExecutable();
    if (!buildRes.ok) {
      updateBleState({
        status: 'ERROR',
        connectedClients: 0,
        message: buildRes.error,
      });
      return;
    }

    const child = spawn(buildRes.exePath, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    bleProcess = child;
    let stdoutBuffer = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.type === 'status') {
            const nextStatus = msg.status || 'ERROR';
            if (nextStatus !== 'ADVERTISING') {
              activeClients.clear();
            }
            updateBleState({
              status: nextStatus,
              deviceName: msg.deviceName || bleState.deviceName,
              connectedClients: activeClients.size,
              message: msg.message || '',
            });
          } else if (msg.type === 'clients' && typeof msg.count === 'number') {
            // If OS reports 0 active GATT sessions, immediately clear app-level presence
            if (msg.count === 0 && activeClients.size > 0) {
              activeClients.clear();
              syncActiveClientsCount();
            }
          } else if (msg.type === 'packet' && typeof msg.data === 'string') {
            const rawBuf = Buffer.from(msg.data, 'base64');
            handleIncomingBlePacket(rawBuf);
          } else if (msg.type === 'error') {
            broadcastSse('transfer_error', {
              code: 'BLE_PACKET_ERROR',
              message: msg.message || 'Unknown BLE error',
            });
          }
        } catch {
          // Ignore non-JSON diagnostic output
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        console.error('[BLE Engine stderr]', text);
      }
    });

    child.on('close', () => {
      if (bleProcess !== child) return;
      bleProcess = null;
      if (bleState.status === 'ADVERTISING' || bleState.status === 'STARTING') {
        updateBleState({
          status: 'STOPPED',
          connectedClients: 0,
          message: 'Dịch vụ BLE đã dừng. Nhấn Thử lại để khởi động lại.',
        });
      }
    });
  }

  function readJsonBody(req, maxBytes = MAX_MESSAGE_BYTES + 16384) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function serveStatic(res, urlPath) {
    let relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const fullPath = path.resolve(PUBLIC_DIR, relPath);
    const relative = path.relative(PUBLIC_DIR, fullPath);

    if (
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      !fs.existsSync(fullPath) ||
      fs.statSync(fullPath).isDirectory()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(fullPath).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = parsedUrl.pathname;
    const method = req.method.toUpperCase();

    // Guard /api/* against cross-origin browser requests (CSRF / DNS rebinding)
    if (pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
        return sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      }
    }

    try {
      if (method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, getStatusPayload());
      }

      if (method === 'GET' && pathname === '/api/history') {
        return sendJson(res, 200, { items: history });
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: status\ndata: ${JSON.stringify(getStatusPayload())}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req, 4096);
        let changed = false;
        if (body.autoCopy !== undefined) {
          if (typeof body.autoCopy !== 'boolean') {
            return sendJson(res, 400, { error: 'autoCopy must be a boolean' });
          }
          settings.autoCopy = body.autoCopy;
          changed = true;
        }
        if (body.soundEnabled !== undefined) {
          if (typeof body.soundEnabled !== 'boolean') {
            return sendJson(res, 400, { error: 'soundEnabled must be a boolean' });
          }
          settings.soundEnabled = body.soundEnabled;
          changed = true;
        }
        if (!changed) {
          return sendJson(res, 400, { error: 'No valid setting provided' });
        }
        saveJsonSafe(settingsPath, settings);
        broadcastSse('status', getStatusPayload());
        return sendJson(res, 200, {
          ok: true,
          autoCopy: settings.autoCopy,
          soundEnabled: settings.soundEnabled,
        });
      }

      if (method === 'POST' && pathname === '/api/copy') {
        const body = await readJsonBody(req);
        let textToCopy = '';
        if (typeof body.id === 'string' && body.id.trim()) {
          const found = history.find((item) => item.id === body.id);
          if (!found) {
            return sendJson(res, 404, { error: 'History item not found' });
          }
          textToCopy = found.text;
        } else if (typeof body.text === 'string' && body.text.length > 0) {
          textToCopy = body.text;
        } else {
          return sendJson(res, 400, { error: 'Missing id or text to copy' });
        }

        if (options.enableClipboard === false) {
          return sendJson(res, 200, { ok: true, simulated: true });
        }

        const clipRes = await copyTextToWindowsClipboard(textToCopy);
        if (!clipRes.ok) {
          return sendJson(res, 500, { error: clipRes.error || 'Clipboard write failed' });
        }
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/ble/restart') {
        if (enableBle) {
          if (!sendBleCommand('RESTART')) {
            startBleWorker();
          }
        }
        return sendJson(res, 200, { ok: true, status: getStatusPayload() });
      }

      if (method === 'POST' && pathname === '/api/simulate') {
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          return sendJson(res, 400, { error: 'Text cannot be empty' });
        }
        const encoded = encodeTextToFrames(body.text);
        let lastOutput = null;
        const simAssembler = new BleFrameAssembler();
        for (const frame of encoded.frames) {
          lastOutput = simAssembler.feedPacket(frame);
        }
        if (!lastOutput || lastOutput.status !== 'complete') {
          return sendJson(res, 500, { error: 'Protocol simulation failed' });
        }
        const savedItem = await recordCompletedMessage(lastOutput.result, 'simulate');
        return sendJson(res, 200, {
          ok: true,
          framesCount: encoded.frames.length,
          item: savedItem,
        });
      }

      if (method === 'DELETE' && pathname === '/api/history') {
        history = [];
        saveJsonSafe(historyPath, history);
        broadcastSse('history_updated', { items: history });
        broadcastSse('status', getStatusPayload());
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'DELETE' && pathname.startsWith('/api/history/')) {
        let id;
        try {
          id = decodeURIComponent(pathname.slice('/api/history/'.length));
        } catch {
          return sendJson(res, 400, { error: 'Malformed history id encoding' });
        }
        const before = history.length;
        history = history.filter((item) => item.id !== id);
        if (history.length === before) {
          return sendJson(res, 404, { error: 'History item not found' });
        }
        saveJsonSafe(historyPath, history);
        broadcastSse('history_updated', { items: history });
        broadcastSse('status', getStatusPayload());
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET') {
        return serveStatic(res, pathname);
      }

      return sendJson(res, 405, { error: 'Method Not Allowed' });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      return sendJson(res, statusCode, { error: err.message || 'Internal Server Error' });
    }
  });

  function shutdown() {
    clearInterval(cleanupTimer);
    stopBleWorker();
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    server,
    startBleWorker,
    stopBleWorker,
    handleIncomingBlePacket,
    pruneExpiredClients,
    shutdown,
  };
}

function openBrowserUrl(url) {
  if (process.platform !== 'win32') return;
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // ignore
  }
}

if (require.main === module) {
  const shouldOpenBrowser = process.argv.includes('--open');
  const uiUrl = `http://${HOST}:${PORT}`;
  const app = createReceiverApp({ enableBle: true });
  app.server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[INFO] SendTextOffline dang chay san tai ${uiUrl}`);
      if (shouldOpenBrowser) {
        openBrowserUrl(uiUrl);
      }
      process.exit(0);
    }
    console.error('[LOI] Khong the khoi dong server:', err.message);
    process.exit(1);
  });
  app.server.listen(PORT, HOST, () => {
    console.log('====================================================');
    console.log('  SendTextOffline v2 - Native WinRT BLE Receiver');
    console.log(`  Local UI : ${uiUrl}`);
    console.log(`  BLE UUID : ${BLE_UUIDS.SERVICE}`);
    console.log('  Status   : 100% Offline (No Wi-Fi/LAN required)');
    console.log('====================================================');
    app.startBleWorker();
    if (shouldOpenBrowser) {
      openBrowserUrl(uiUrl);
    }
  });

  process.on('SIGINT', () => {
    app.shutdown();
    app.server.close(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    app.shutdown();
    app.server.close(() => process.exit(0));
  });
}

module.exports = {
  createReceiverApp,
  ensureBleExecutable,
  copyTextToWindowsClipboard,
};
