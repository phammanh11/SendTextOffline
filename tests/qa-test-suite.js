'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const {
  BLE_UUIDS,
  PACKET_TYPE,
  MAX_MESSAGE_BYTES,
  computeCrc32,
  encodeTextToFrames,
  BleFrameAssembler,
} = require('../shared/protocol');
const { createReceiverApp } = require('../receiver/server');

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

  console.log('\n=== QA-INTEGRATION & QA-DESTRUCTIVE TEST SUITE ===\n');

  // 1. UTF-8 Vietnamese + Code + Emoji roundtrip
  await test('Protocol: UTF-8 Vietnamese + Code + Emoji roundtrip', () => {
    const sample = 'Bài giải Toán học:\n- Bước 1: Tính đạo hàm f\'(x) = 2x + 3\n- Code: const a = "<script>alert(1)</script>";\n- Emoji: 🚀✅🔥';
    const encoded = encodeTextToFrames(sample, 1001);
    const assembler = new BleFrameAssembler();
    let finalRes = null;
    for (const f of encoded.frames) {
      finalRes = assembler.feedPacket(f);
    }
    assert.strictEqual(finalRes.status, 'complete');
    assert.strictEqual(finalRes.result.text, sample);
    assert.strictEqual(finalRes.result.crc32, encoded.crc32.toString(16).padStart(8, '0'));
  });

  // 2. Large payload (~50KB -> 300+ chunks)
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

  // 3. Out-of-order chunk delivery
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

  // 4. Destructive: Corrupted bit triggers NACK_CRC_ERROR
  await test('RedTeam: Corrupted payload bit rejected by CRC32', () => {
    const encoded = encodeTextToFrames('Dữ liệu quan trọng không được sai lệch', 4004);
    // Flip a bit in first DATA packet payload
    encoded.frames[1][5] ^= 0x01;
    const assembler = new BleFrameAssembler();
    let last = null;
    for (const f of encoded.frames) {
      last = assembler.feedPacket(f);
    }
    assert.strictEqual(last.status, 'error');
    assert.strictEqual(last.ack.readUInt8(0), PACKET_TYPE.NACK_CRC_ERROR);
  });

  // 5. Destructive: Missing chunk triggers NACK_MISSING_CHUNK
  await test('RedTeam: Missing middle chunk rejected cleanly', () => {
    const encoded = encodeTextToFrames('X'.repeat(600), 5005);
    const assembler = new BleFrameAssembler();
    assembler.feedPacket(encoded.frames[0]); // START
    assembler.feedPacket(encoded.frames[1]); // chunk 0 only
    const last = assembler.feedPacket(encoded.frames[encoded.frames.length - 1]); // END
    assert.strictEqual(last.status, 'error');
    assert.strictEqual(last.ack.readUInt8(0), PACKET_TYPE.NACK_MISSING_CHUNK);
  });

  // 6. Destructive: Malformed / Oversized packets
  await test('RedTeam: Garbage & oversized packets rejected without crash', () => {
    const assembler = new BleFrameAssembler();
    const r1 = assembler.feedPacket(Buffer.from([0x01]));
    assert.strictEqual(r1.status, 'error');
    const r2 = assembler.feedPacket(Buffer.from([0xff, 0x00, 0x01, 0x02]));
    assert.strictEqual(r2.status, 'error');
    assert.throws(() => encodeTextToFrames(''), /empty/i);
    assert.throws(() => encodeTextToFrames('a'.repeat(MAX_MESSAGE_BYTES + 10)), /maximum size/i);
  });

  // 7. Destructive: Session timeout cleanup (Anti memory-leak)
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

  // 8. Cross-contract parity check between sender/app.js and shared/protocol.js
  await test('Cross-Check: Sender UUIDs & framing constants match Receiver 100%', () => {
    const senderJs = fs.readFileSync(path.join(__dirname, '..', 'sender', 'app.js'), 'utf8');
    const receiverPs1 = fs.readFileSync(path.join(__dirname, '..', 'receiver', 'ble-gatt-server.ps1'), 'utf8');
    assert(senderJs.includes(BLE_UUIDS.SERVICE), 'Sender missing SERVICE_UUID');
    assert(senderJs.includes(BLE_UUIDS.RX_WRITE), 'Sender missing RX_CHAR_UUID');
    assert(receiverPs1.includes(BLE_UUIDS.SERVICE), 'PS1 missing SERVICE_UUID');
    assert(receiverPs1.includes(BLE_UUIDS.RX_WRITE), 'PS1 missing RX_CHAR_UUID');
    assert(!senderJs.includes('innerHTML'), 'Sender must not use innerHTML (XSS guard)');
    const receiverJs = fs.readFileSync(path.join(__dirname, '..', 'receiver', 'public', 'app.js'), 'utf8');
    assert(!receiverJs.includes('innerHTML'), 'Receiver UI must not use innerHTML (XSS guard)');
  });

  // 9. End-to-End HTTP API & Security Tests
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
    await test('API: GET /api/status returns valid contract', async () => {
      const res = await httpRequest(port, 'GET', '/api/status');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.serviceUuid, BLE_UUIDS.SERVICE);
      assert.strictEqual(typeof res.json.autoCopy, 'boolean');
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

    await test('API: RedTeam malformed JSON, empty text, invalid setting, path traversal', async () => {
      const badJson = await httpRequest(port, 'POST', '/api/simulate', '{broken json');
      assert.strictEqual(badJson.status, 400);

      const emptyText = await httpRequest(port, 'POST', '/api/simulate', { text: '   ' });
      assert.strictEqual(emptyText.status, 400);

      const badSetting = await httpRequest(port, 'POST', '/api/settings', { autoCopy: 'yes' });
      assert.strictEqual(badSetting.status, 400);

      const traversal = await httpRequest(port, 'GET', '/../../receiver/server.js');
      assert.strictEqual(traversal.status, 404);

      const missingDel = await httpRequest(port, 'DELETE', '/api/history/non-existent-id');
      assert.strictEqual(missingDel.status, 404);

      const csrfAttempt = await httpRequest(
        port,
        'DELETE',
        '/api/history',
        null,
        { Origin: 'https://evil.example.com' }
      );
      assert.strictEqual(csrfAttempt.status, 403);
    });

    await test('API: Settings toggle & history delete lifecycle', async () => {
      const setRes = await httpRequest(port, 'POST', '/api/settings', { autoCopy: false });
      assert.strictEqual(setRes.status, 200);
      assert.strictEqual(setRes.json.autoCopy, false);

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
