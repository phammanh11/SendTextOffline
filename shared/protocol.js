'use strict';

/**
 * SendTextOffline BLE Framing Protocol v1
 *
 * Packet types:
 *  0x01 START: [type(1), msgId(2), totalChunks(2), totalBytes(4), crc32(4), flags(1)] = 14 bytes
 *  0x02 DATA : [type(1), msgId(2), seq(2), ...payloadBytes(<=160)]
 *  0x03 END  : [type(1), msgId(2)] = 3 bytes
 *  0x04 HELLO: [type(1), clientId(2)] = 3 bytes (connect & 4s heartbeat)
 *  0x05 BYE  : [type(1), clientId(2)] = 3 bytes (explicit disconnect)
 *
 * ACK types (Laptop -> iPhone notify):
 *  0x10 ACK_OK
 *  0x11 NACK_CRC_ERROR
 *  0x12 NACK_MISSING_CHUNK
 *  0x13 NACK_INVALID_PACKET
 */

const BLE_UUIDS = Object.freeze({
  SERVICE: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  RX_WRITE: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  TX_NOTIFY: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
});

const PACKET_TYPE = Object.freeze({
  START: 0x01,
  DATA: 0x02,
  END: 0x03,
  HELLO: 0x04,
  BYE: 0x05,
  ACK_OK: 0x10,
  NACK_CRC_ERROR: 0x11,
  NACK_MISSING_CHUNK: 0x12,
  NACK_INVALID_PACKET: 0x13,
});

const MAX_CHUNK_PAYLOAD = 160;
const MAX_MESSAGE_BYTES = 256 * 1024; // 256 KB UTF-8
const SESSION_TIMEOUT_MS = 30 * 1000;

// Precomputed IEEE 802.3 CRC32 table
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

function encodeTextToFrames(text, msgId = null, chunkSize = MAX_CHUNK_PAYLOAD) {
  if (typeof text !== 'string') {
    throw new Error('Text must be a string');
  }
  const utf8Bytes = Buffer.from(text, 'utf8');
  if (utf8Bytes.length === 0) {
    throw new Error('Text cannot be empty');
  }
  if (utf8Bytes.length > MAX_MESSAGE_BYTES) {
    throw new Error(`Text exceeds maximum size of ${MAX_MESSAGE_BYTES} bytes`);
  }

  const effectiveChunkSize = Math.max(20, Math.min(chunkSize, MAX_CHUNK_PAYLOAD));
  const totalChunks = Math.ceil(utf8Bytes.length / effectiveChunkSize);
  if (totalChunks > 0xffff) {
    throw new Error('Message requires too many BLE chunks');
  }

  const id = (msgId === null || msgId === undefined)
    ? (Math.floor(Math.random() * 0xfffe) + 1)
    : (msgId & 0xffff);
  const crc32 = computeCrc32(utf8Bytes);

  const frames = [];

  // START packet (14 bytes)
  const startBuf = Buffer.alloc(14);
  startBuf.writeUInt8(PACKET_TYPE.START, 0);
  startBuf.writeUInt16BE(id, 1);
  startBuf.writeUInt16BE(totalChunks, 3);
  startBuf.writeUInt32BE(utf8Bytes.length, 5);
  startBuf.writeUInt32BE(crc32, 9);
  startBuf.writeUInt8(0x00, 13);
  frames.push(startBuf);

  // DATA packets
  for (let seq = 0; seq < totalChunks; seq++) {
    const start = seq * effectiveChunkSize;
    const end = Math.min(start + effectiveChunkSize, utf8Bytes.length);
    const slice = utf8Bytes.subarray(start, end);
    const dataBuf = Buffer.alloc(5 + slice.length);
    dataBuf.writeUInt8(PACKET_TYPE.DATA, 0);
    dataBuf.writeUInt16BE(id, 1);
    dataBuf.writeUInt16BE(seq, 3);
    slice.copy(dataBuf, 5);
    frames.push(dataBuf);
  }

  // END packet (3 bytes)
  const endBuf = Buffer.alloc(3);
  endBuf.writeUInt8(PACKET_TYPE.END, 0);
  endBuf.writeUInt16BE(id, 1);
  frames.push(endBuf);

  return {
    msgId: id,
    totalChunks,
    totalBytes: utf8Bytes.length,
    crc32,
    frames,
  };
}

function buildAckPacket(ackType, msgId, code = 0) {
  const buf = Buffer.alloc(4);
  buf.writeUInt8(ackType & 0xff, 0);
  buf.writeUInt16BE(msgId & 0xffff, 1);
  buf.writeUInt8(code & 0xff, 3);
  return buf;
}

function encodePresencePacket(type, clientId) {
  const buf = Buffer.alloc(3);
  buf.writeUInt8(type & 0xff, 0);
  buf.writeUInt16BE(clientId & 0xffff, 1);
  return buf;
}

class BleFrameAssembler {
  constructor(options = {}) {
    this.sessions = new Map();
    this.timeoutMs = options.timeoutMs || SESSION_TIMEOUT_MS;
    this.maxMessageBytes = options.maxMessageBytes || MAX_MESSAGE_BYTES;
    this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    this.onComplete = typeof options.onComplete === 'function' ? options.onComplete : () => {};
    this.onError = typeof options.onError === 'function' ? options.onError : () => {};
  }

  cleanupExpired(now = Date.now()) {
    for (const [msgId, session] of this.sessions.entries()) {
      if (now - session.updatedAt > this.timeoutMs) {
        this.sessions.delete(msgId);
        this.onError({
          msgId,
          code: 'TIMEOUT',
          message: `Transfer session #${msgId} timed out before completion`,
        });
      }
    }
  }

  feedPacket(rawBuffer) {
    this.cleanupExpired();

    const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    if (buf.length < 3) {
      return {
        status: 'error',
        ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, 0, 1),
        error: 'Packet shorter than 3 bytes',
      };
    }

    const type = buf.readUInt8(0);
    const msgId = buf.readUInt16BE(1);

    if (type === PACKET_TYPE.HELLO) {
      return { status: 'hello', clientId: msgId };
    }

    if (type === PACKET_TYPE.BYE) {
      return { status: 'bye', clientId: msgId };
    }

    if (type === PACKET_TYPE.START) {
      if (buf.length < 14) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 2),
          error: 'START packet malformed',
        };
      }
      const totalChunks = buf.readUInt16BE(3);
      const totalBytes = buf.readUInt32BE(5);
      const expectedCrc32 = buf.readUInt32BE(9);
      const flags = buf.readUInt8(13);

      if (totalChunks === 0 || totalBytes === 0 || totalBytes > this.maxMessageBytes) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 3),
          error: `Invalid payload size (${totalBytes} bytes, ${totalChunks} chunks)`,
        };
      }

      // Limit concurrent incomplete sessions to prevent memory abuse
      if (this.sessions.size >= 8 && !this.sessions.has(msgId)) {
        const oldestKey = this.sessions.keys().next().value;
        this.sessions.delete(oldestKey);
      }

      this.sessions.set(msgId, {
        msgId,
        totalChunks,
        totalBytes,
        expectedCrc32,
        flags,
        chunks: new Map(),
        receivedBytes: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      });

      this.onProgress({
        msgId,
        receivedChunks: 0,
        totalChunks,
        receivedBytes: 0,
        totalBytes,
        percent: 0,
      });

      return { status: 'started', msgId, totalChunks, totalBytes };
    }

    if (type === PACKET_TYPE.DATA) {
      if (buf.length < 6) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 4),
          error: 'DATA packet malformed',
        };
      }
      const session = this.sessions.get(msgId);
      if (!session) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 5),
          error: `Unknown session msgId=${msgId}`,
        };
      }

      const seq = buf.readUInt16BE(3);
      if (seq >= session.totalChunks) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 6),
          error: `Chunk seq ${seq} out of range (total ${session.totalChunks})`,
        };
      }

      const payload = Buffer.from(buf.subarray(5));
      if (!session.chunks.has(seq)) {
        session.receivedBytes += payload.length;
      } else {
        session.receivedBytes = session.receivedBytes - session.chunks.get(seq).length + payload.length;
      }

      if (session.receivedBytes > this.maxMessageBytes) {
        this.sessions.delete(msgId);
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 7),
          error: 'Received bytes exceeded maximum limit',
        };
      }

      session.chunks.set(seq, payload);
      session.updatedAt = Date.now();

      const receivedChunks = session.chunks.size;
      const percent = Math.min(99, Math.round((receivedChunks / session.totalChunks) * 100));
      this.onProgress({
        msgId,
        receivedChunks,
        totalChunks: session.totalChunks,
        receivedBytes: session.receivedBytes,
        totalBytes: session.totalBytes,
        percent,
      });

      return { status: 'chunk', msgId, seq, receivedChunks, totalChunks: session.totalChunks };
    }

    if (type === PACKET_TYPE.END) {
      const session = this.sessions.get(msgId);
      if (!session) {
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 8),
          error: `END received for unknown session msgId=${msgId}`,
        };
      }

      if (session.chunks.size !== session.totalChunks) {
        const missingCount = session.totalChunks - session.chunks.size;
        this.sessions.delete(msgId);
        this.onError({
          msgId,
          code: 'MISSING_CHUNKS',
          message: `Missing ${missingCount} chunk(s) for msgId=${msgId}`,
        });
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_MISSING_CHUNK, msgId, missingCount & 0xff),
          error: `Missing ${missingCount} chunks`,
        };
      }

      const ordered = [];
      for (let i = 0; i < session.totalChunks; i++) {
        const part = session.chunks.get(i);
        if (!part) {
          this.sessions.delete(msgId);
          return {
            status: 'error',
            ack: buildAckPacket(PACKET_TYPE.NACK_MISSING_CHUNK, msgId, 1),
            error: `Missing chunk index ${i}`,
          };
        }
        ordered.push(part);
      }

      const fullBuf = Buffer.concat(ordered);
      this.sessions.delete(msgId);

      if (fullBuf.length !== session.totalBytes) {
        this.onError({
          msgId,
          code: 'SIZE_MISMATCH',
          message: `Expected ${session.totalBytes} bytes, got ${fullBuf.length}`,
        });
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_CRC_ERROR, msgId, 2),
          error: 'Byte length mismatch',
        };
      }

      const actualCrc32 = computeCrc32(fullBuf);
      if (actualCrc32 !== session.expectedCrc32) {
        this.onError({
          msgId,
          code: 'CRC_MISMATCH',
          message: `CRC32 mismatch (expected ${session.expectedCrc32.toString(16)}, got ${actualCrc32.toString(16)})`,
        });
        return {
          status: 'error',
          ack: buildAckPacket(PACKET_TYPE.NACK_CRC_ERROR, msgId, 3),
          error: 'CRC32 checksum mismatch',
        };
      }

      const text = fullBuf.toString('utf8');
      const result = {
        msgId,
        text,
        byteLength: fullBuf.length,
        charLength: text.length,
        crc32: actualCrc32.toString(16).padStart(8, '0'),
        durationMs: Math.max(1, Date.now() - session.startedAt),
      };

      this.onProgress({
        msgId,
        receivedChunks: session.totalChunks,
        totalChunks: session.totalChunks,
        receivedBytes: fullBuf.length,
        totalBytes: session.totalBytes,
        percent: 100,
      });
      this.onComplete(result);

      return {
        status: 'complete',
        ack: buildAckPacket(PACKET_TYPE.ACK_OK, msgId, 0),
        result,
      };
    }

    return {
      status: 'error',
      ack: buildAckPacket(PACKET_TYPE.NACK_INVALID_PACKET, msgId, 9),
      error: `Unknown packet type 0x${type.toString(16)}`,
    };
  }
}

module.exports = {
  BLE_UUIDS,
  PACKET_TYPE,
  MAX_CHUNK_PAYLOAD,
  MAX_MESSAGE_BYTES,
  SESSION_TIMEOUT_MS,
  computeCrc32,
  encodeTextToFrames,
  encodePresencePacket,
  buildAckPacket,
  BleFrameAssembler,
};
