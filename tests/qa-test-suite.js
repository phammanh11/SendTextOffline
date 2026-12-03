'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const {
  BLE_UUIDS,
  PACKET_TYPE,
  MAX_MESSAGE_BYTES,
  encodeTextToFrames,
  encodePresencePacket,
  BleFrameAssembler,
} = require('../shared/protocol');
const { createReceiverApp, ensureBleExecutable } = require('../receiver/server');

function httpRequest(port, method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(rawBody !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(rawBody, 'utf8'),
              }
            : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
}

async function runTests() {
  const results = [];
  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, pass: true });
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      results.push({ name, pass: false, error: err.message });
      console.error(`  [FAIL] ${name}: ${err.message}`);
    }
  }

  console.log('\n=== QA-INTEGRATION & QA-DESTRUCTIVE TEST SUITE (v2) ===\n');

  // 1. UTF-8 Vietnamese + Code + Emoji roundtrip + ACK_OK verification
  await test('Protocol: UTF-8 Vietnamese + Code + Emoji roundtrip & ACK_OK', () => {
    const sample = 'Bài giải Toán học:\n- Bước 1: Tính đạo hàm f\'(x) = 2x + 3\n- Code: const a = "<script>alert(1)</script>";\n- Emoji: 🚀✅🔥';
    const encoded = encodeTextToFrames(sample, 1001);
    const assembler = new BleFrameAssembler();
    let finalRes = null;
    for (const f of encoded.frames) {
      finalRes = assembler.feedPacket(f);
    }
    assert.strictEqual(finalRes.status, 'complete');
    assert.strictEqual(finalRes.ack.readUInt8(0), PACKET_TYPE.ACK_OK);
    assert.strictEqual(finalRes.ack.readUInt16BE(1), 1001);
    assert.strictEqual(finalRes.result.text, sample);
    assert.strictEqual(finalRes.result.crc32, encoded.crc32.toString(16).padStart(8, '0'));
  });

  // 2. Adaptive MTU chunk sizes (160B, 80B, 20B)
  await test('Protocol: Adaptive MTU chunk tiers (160B, 80B, 20B) all decode identically', () => {
    const sample = 'Kiểm thử chia gói BLE đa kích thước MTU với tiếng Việt có dấu 100% chuẩn xác! '.repeat(12);
    for (const chunkSize of [160, 80, 20]) {
      const encoded = encodeTextToFrames(sample, 1100 + chunkSize, chunkSize);
      const assembler = new BleFrameAssembler();
      let last = null;
      for (const f of encoded.frames) {
        last = assembler.feedPacket(f);
      }
      assert.strictEqual(last.status, 'complete');
      assert.strictEqual(last.result.text, sample);
    }
  });

  // 3. Large payload (~50KB -> 300+ chunks)
  await test('Protocol: Large 50KB Vietnamese text (300+ chunks)', () => {
    const unit = 'Đoạn văn bản tiếng Việt dài có dấu và xuống dòng để kiểm thử phân mảnh BLE.\n';
    const bigText = unit.repeat(600);
    const encoded = encodeTextToFrames(bigText, 2002);
    assert(encoded.totalChunks > 250, 'Expected > 250 chunks');
    const assembler = new BleFrameAssembler();
    let last = null;
    for (const f of encoded.frames) {
      last = assembler.feedPacket(f);
    }
    assert.strictEqual(last.status, 'complete');
    assert.strictEqual(last.result.text, bigText);
  });

  // 4. Out-of-order chunk delivery
  await test('Protocol: Out-of-order DATA chunks reassembled accurately', () => {
    const sample = 'A'.repeat(500) + 'Tiếng Việt ở cuối cùng!';
    const encoded = encodeTextToFrames(sample, 3003);
    const startFrame = encoded.frames[0];
    const dataFrames = encoded.frames.slice(1, -1).reverse();
    const endFrame = encoded.frames[encoded.frames.length - 1];

    const assembler = new BleFrameAssembler();
    assembler.feedPacket(startFrame);
    for (const df of dataFrames) {
      assembler.feedPacket(df);
    }
    const last = assembler.feedPacket(endFrame);
    assert.strictEqual(last.status, 'complete');
    assert.strictEqual(last.result.text, sample);
  });

  // 5. Destructive: Corrupted bit triggers NACK_CRC_ERROR
  await test('RedTeam: Corrupted payload bit rejected by CRC32', () => {
    const encoded = encodeTextToFrames('Dữ liệu quan trọng không được sai lệch', 4004);
    encoded.frames[1][5] ^= 0x01;
    const assembler = new BleFrameAssembler();
    let last = null;
    for (const f of encoded.frames) {
      last = assembler.feedPacket(f);
    }
    assert.strictEqual(last.status, 'error');
    assert.strictEqual(last.ack.readUInt8(0), PACKET_TYPE.NACK_CRC_ERROR);
  });

  // 6. Destructive: Missing chunk triggers NACK_MISSING_CHUNK
  await test('RedTeam: Missing middle chunk rejected cleanly', () => {
    const encoded = encodeTextToFrames('X'.repeat(600), 5005);
    const assembler = new BleFrameAssembler();
    assembler.feedPacket(encoded.frames[0]);
    assembler.feedPacket(encoded.frames[1]);
    const last = assembler.feedPacket(encoded.frames[encoded.frames.length - 1]);
    assert.strictEqual(last.status, 'error');
    assert.strictEqual(last.ack.readUInt8(0), PACKET_TYPE.NACK_MISSING_CHUNK);
  });

  // 7. Destructive: Malformed / Oversized packets
  await test('RedTeam: Garbage & oversized packets rejected without crash', () => {
    const assembler = new BleFrameAssembler();
    const r1 = assembler.feedPacket(Buffer.from([0x01]));
    assert.strictEqual(r1.status, 'error');
    const r2 = assembler.feedPacket(Buffer.from([0xff, 0x00, 0x01, 0x02]));
    assert.strictEqual(r2.status, 'error');
    assert.throws(() => encodeTextToFrames(''), /empty/i);
    assert.throws(() => encodeTextToFrames('a'.repeat(MAX_MESSAGE_BYTES + 10)), /maximum size/i);
  });

  // 8. Destructive: Session timeout cleanup (Anti memory-leak)
  await test('RedTeam: Incomplete session expires and frees memory', () => {
    let timedOut = false;
    const assembler = new BleFrameAssembler({
      timeoutMs: 20,
      onError: (e) => {
        if (e.code === 'TIMEOUT') timedOut = true;
      },
    });
    const encoded = encodeTextToFrames('Incomplete message', 6006);
    assembler.feedPacket(encoded.frames[0]);
    assert.strictEqual(assembler.sessions.size, 1);
    assembler.cleanupExpired(Date.now() + 50);
    assert.strictEqual(assembler.sessions.size, 0);
    assert.strictEqual(timedOut, true);
  });

  // 9. Cross-contract parity check across Sender, C# BLE Engine, and Protocol
  await test('Cross-Check: All 3 BLE UUIDs match & zero innerHTML XSS guards', () => {
    const senderJs = fs.readFileSync(path.join(__dirname, '..', 'sender', 'app.js'), 'utf8');
    const bleCs = fs.readFileSync(path.join(__dirname, '..', 'receiver', 'BleGattServer.cs'), 'utf8');
    const receiverJs = fs.readFileSync(path.join(__dirname, '..', 'receiver', 'public', 'app.js'), 'utf8');

    for (const uuid of [BLE_UUIDS.SERVICE, BLE_UUIDS.RX_WRITE, BLE_UUIDS.TX_NOTIFY]) {
      assert(senderJs.includes(uuid), `Sender missing UUID ${uuid}`);
      assert(bleCs.includes(uuid), `BleGattServer.cs missing UUID ${uuid}`);
    }
    assert(!senderJs.includes('innerHTML'), 'Sender must not use innerHTML');
    assert(!receiverJs.includes('innerHTML'), 'Receiver UI must not use innerHTML');
  });

  // 10. Native C# WinRT BLE Engine compile & live boot + graceful QUIT
  await test('Native WinRT BLE Engine: compiles with csc.exe, emits NDJSON status, quits cleanly', async () => {
    const build = ensureBleExecutable();
    assert.strictEqual(build.ok, true, build.error || 'Compilation failed');
    assert(fs.existsSync(build.exePath), 'BleGattServer.exe missing');

    const firstStatus = await new Promise((resolve, reject) => {
      const child = spawn(build.exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill(); } catch {}
          reject(new Error('Timed out waiting for BLE engine status'));
        }
      }, 5000);

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line.trim());
            if (parsed.type === 'status' && !settled) {
              settled = true;
              clearTimeout(timer);
              child.stdin.write('QUIT\n');
              child.stdin.end();
              child.on('close', (code) => {
                resolve({ parsed, exitCode: code });
              });
            }
          } catch {}
        }
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    assert(
      ['ADVERTISING', 'BLUETOOTH_OFF', 'NO_ADAPTER', 'UNSUPPORTED'].includes(firstStatus.parsed.status),
      `Unexpected BLE status: ${firstStatus.parsed.status}`
    );
    assert.strictEqual(firstStatus.exitCode, 0, 'BLE engine did not exit cleanly on QUIT');
  });

  // 11-14. End-to-End HTTP API & Security Tests
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendtext-qa-'));
  const app = createReceiverApp({
    enableBle: false,
    enableClipboard: false,
    historyFile: path.join(tmpDir, 'history.json'),
    settingsFile: path.join(tmpDir, 'settings.json'),
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  try {
    await test('API: GET /api/status returns v2 contract (with connectedClients & soundEnabled)', async () => {
      const res = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.serviceUuid, BLE_UUIDS.SERVICE);
      assert.strictEqual(typeof res.json.autoCopy, 'boolean');
      assert.strictEqual(typeof res.json.soundEnabled, 'boolean');
      assert.strictEqual(typeof res.json.connectedClients, 'number');
    });

    await test('API: POST /api/simulate encodes/decodes Vietnamese + XSS payload safely', async () => {
      const payload = 'Tiếng Việt 100% <img src=x onerror=alert(1)>';
      const res = await httpRequest(port, 'POST', '/api/simulate', { text: payload });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(res.json.item.text, payload);

      const hist = await httpRequest(port, 'GET', '/api/history');
      assert.strictEqual(hist.status, 200);
      assert.strictEqual(hist.json.items.length, 1);
      assert.strictEqual(hist.json.items[0].text, payload);
    });

    await test('API: RedTeam malformed JSON, empty text, bad URI, path traversal, CSRF Origin', async () => {
      const badJson = await httpRequest(port, 'POST', '/api/simulate', '{broken json');
      assert.strictEqual(badJson.status, 400);

      const emptyText = await httpRequest(port, 'POST', '/api/simulate', { text: '   ' });
      assert.strictEqual(emptyText.status, 400);

      const badSetting = await httpRequest(port, 'POST', '/api/settings', { autoCopy: 'yes' });
      assert.strictEqual(badSetting.status, 400);

      const emptySetting = await httpRequest(port, 'POST', '/api/settings', {});
      assert.strictEqual(emptySetting.status, 400);

      const traversal = await httpRequest(port, 'GET', '/../../receiver/server.js');
      assert.strictEqual(traversal.status, 404);

      const missingDel = await httpRequest(port, 'DELETE', '/api/history/non-existent-id');
      assert.strictEqual(missingDel.status, 404);

      const malformedUriDel = await httpRequest(port, 'DELETE', '/api/history/%E0%A4%A');
      assert.strictEqual(malformedUriDel.status, 400);

      const csrfAttempt = await httpRequest(
        port,
        'DELETE',
        '/api/history',
        null,
        { Origin: 'https://evil.example.com' }
      );
      assert.strictEqual(csrfAttempt.status, 403);
    });

    await test('API: Presence HELLO -> 1, BYE -> 0, and Heartbeat timeout -> 0', async () => {
      const helloPkt = encodePresencePacket(PACKET_TYPE.HELLO, 4321);
      app.handleIncomingBlePacket(helloPkt);
      let st = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(st.json.connectedClients, 1);

      const byePkt = encodePresencePacket(PACKET_TYPE.BYE, 4321);
      app.handleIncomingBlePacket(byePkt);
      st = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(st.json.connectedClients, 0);

      // Simulate abrupt app close (no BYE) -> expires after timeout
      app.handleIncomingBlePacket(encodePresencePacket(PACKET_TYPE.HELLO, 9999));
      st = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(st.json.connectedClients, 1);

      app.pruneExpiredClients(Date.now() + 15000);
      st = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(st.json.connectedClients, 0);
    });

    await test('API: Settings (autoCopy + soundEnabled) & history delete lifecycle', async () => {
      const setRes = await httpRequest(port, 'POST', '/api/settings', {
        autoCopy: false,
        soundEnabled: false,
      });
      assert.strictEqual(setRes.status, 200);
      assert.strictEqual(setRes.json.autoCopy, false);
      assert.strictEqual(setRes.json.soundEnabled, false);

      const clearRes = await httpRequest(port, 'DELETE', '/api/history');
      assert.strictEqual(clearRes.status, 200);

      const histAfter = await httpRequest(port, 'GET', '/api/history');
      assert.strictEqual(histAfter.json.items.length, 0);
    });
  } finally {
    app.shutdown();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== SUMMARY: ${results.length - failed.length}/${results.length} PASSED ===\n`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
