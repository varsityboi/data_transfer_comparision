/**
 * Copied from the old project (static/js/protocol.js). Added in this project: the v3
 * encoder half (encodeManifestFrame, encodeSymbolFrame, manifestJson, frameMask,
 * BLOCK_SIZE), mirroring protocol.py. tests/check_vectors.js proves they match.
 *
 * QR transfer protocol v2 / v3 (browser). Mirrors protocol.py framing.
 *
 * v2 common header (8 bytes): magic(2)="QR" version(1)=2 session(4 BE) type(1)
 * v3 common header (6 bytes): magic(2)="QR" session(4 BE); version + type are
 *   carried in the QR mask index: mask = (version_tag << 1) | type, where
 *   version_tag 1 = v3 and 0 = in-band v2 header (v2 senders use mask 0).
 *   type 0 manifest: crc32(4 BE) + json
 *   type 1 symbol:   seed(4 BE) + K(4 BE) + crc32(4 BE) + payload
 */
const QRProtocol = (() => {
  const MAGIC = [0x51, 0x52];
  const VERSION = 2;
  const IM_TAG = 1; // mask version_tag for v3
  const TYPE_MANIFEST = 0;
  const TYPE_SYMBOL = 1;
  const COMMON_SIZE = 8;
  const COMMON_SIZE_IM = 6;
  const SYMBOL_HEADER_SIZE = 12;

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function readU32BE(b, o) {
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  }

  // `mask` is the QR mask index the reader reported; a v3 tag in it selects the
  // mask-carried header, anything else (or null) means v2.
  function decodeFrame(input, mask) {
    if (!input) return null;
    const data = input instanceof Uint8Array ? input : Uint8Array.from(input);

    let sessionId, type, commonSize;
    if (Number.isInteger(mask) && mask >> 1 === IM_TAG) {
      if (data.length < COMMON_SIZE_IM) return null;
      sessionId = readU32BE(data, 2);
      type = mask & 1;
      commonSize = COMMON_SIZE_IM;
    } else {
      if (data.length < COMMON_SIZE) return null;
      if (data[2] !== VERSION) return null;
      sessionId = readU32BE(data, 3);
      type = data[7];
      commonSize = COMMON_SIZE;
    }
    if (data[0] !== MAGIC[0] || data[1] !== MAGIC[1]) return null;
    const prefixSize = commonSize + SYMBOL_HEADER_SIZE;

    if (type === TYPE_MANIFEST) {
      if (data.length < commonSize + 4) return null;
      const expectedCrc = readU32BE(data, commonSize);
      const body = data.slice(commonSize + 4);
      if (crc32(body) !== expectedCrc) return null;
      return { type, sessionId, manifestJson: body };
    }

    if (type === TYPE_SYMBOL) {
      if (data.length < prefixSize) return null;
      const seed = readU32BE(data, commonSize);
      const numBlocks = readU32BE(data, commonSize + 4);
      const expectedCrc = readU32BE(data, commonSize + 8);
      const payload = data.slice(prefixSize);
      if (crc32(payload) !== expectedCrc) return null;
      return { type, sessionId, seed, numBlocks, payload };
    }

    return null;
  }

  // ---- Encoder half (v3 only; mirrors protocol.py with IM_MASK = True) ----

  const BLOCK_SIZE = 303; // 303 + 18-byte v3 prefix = 321 B = QR version 11, ECC L

  // QR mask index (0-7) a frame of this type must be drawn with: (tag << 1) | type.
  function frameMask(type) {
    return (IM_TAG << 1) | type;
  }

  function writeU32BE(b, o, v) {
    b[o] = (v >>> 24) & 255;
    b[o + 1] = (v >>> 16) & 255;
    b[o + 2] = (v >>> 8) & 255;
    b[o + 3] = v & 255;
  }

  // v3 common header: "QR" + session (4 BE).
  function commonHeader(out, sessionId) {
    out[0] = MAGIC[0];
    out[1] = MAGIC[1];
    writeU32BE(out, 2, sessionId >>> 0);
  }

  function encodeManifestFrame(sessionId, jsonBytes) {
    const out = new Uint8Array(COMMON_SIZE_IM + 4 + jsonBytes.length);
    commonHeader(out, sessionId);
    writeU32BE(out, COMMON_SIZE_IM, crc32(jsonBytes));
    out.set(jsonBytes, COMMON_SIZE_IM + 4);
    return out;
  }

  function encodeSymbolFrame(sessionId, seed, numBlocks, payload) {
    const prefix = COMMON_SIZE_IM + SYMBOL_HEADER_SIZE;
    const out = new Uint8Array(prefix + payload.length);
    commonHeader(out, sessionId);
    writeU32BE(out, COMMON_SIZE_IM, seed >>> 0);
    writeU32BE(out, COMMON_SIZE_IM + 4, numBlocks >>> 0);
    writeU32BE(out, COMMON_SIZE_IM + 8, crc32(payload));
    out.set(payload, prefix);
    return out;
  }

  // Manifest JSON bytes, same key order and separators as protocol.py Manifest.to_json().
  // `extras` (run code, method, ...) are appended after the standard keys; old
  // receivers ignore unknown keys, so this stays v3 compatible.
  function manifestJson(m, extras) {
    const o = {
      filename: m.filename,
      mime_type: m.mime_type,
      original_size: m.original_size,
      data_size: m.data_size,
      block_size: m.block_size,
      num_blocks: m.num_blocks,
      sha256: m.sha256,
      compressed: m.compressed,
      image_recompressed: m.image_recompressed || false,
      image_quality: m.image_quality == null ? null : m.image_quality,
    };
    if (extras) Object.assign(o, extras);
    return new TextEncoder().encode(JSON.stringify(o));
  }

  function parseManifest(jsonBytes) {
    return JSON.parse(new TextDecoder().decode(jsonBytes));
  }

  async function sha256Hex(bytes) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function decompressIfNeeded(bytes, manifest) {
    if (!manifest.compressed) return bytes;
    if (typeof fflate === "undefined") throw new Error("Compression library not loaded");
    return fflate.gunzipSync(bytes);
  }

  return {
    decodeFrame,
    encodeManifestFrame,
    encodeSymbolFrame,
    manifestJson,
    frameMask,
    BLOCK_SIZE,
    parseManifest,
    sha256Hex,
    decompressIfNeeded,
    TYPE_MANIFEST,
    TYPE_SYMBOL,
  };
})();

if (typeof module !== "undefined") module.exports = QRProtocol;
