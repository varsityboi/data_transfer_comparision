/**
 * Method A sender core: file -> fountain symbols -> protocol v3 frames -> QR modules.
 * No DOM here, so the same code runs in the browser and in tests/check_vectors.js.
 *
 * Mirrors the old Python sender (encoder.py prepare_file / render_frame):
 *  - gzip only if it makes the data smaller
 *  - 303-byte blocks, robust soliton CDF
 *  - data frame n (n >= 1) carries seeds (n-1)*cells ... (n-1)*cells + cells-1
 *  - QR: byte mode, ECC L (boosted if it fits, like segno), fixed mask from protocol v3
 *
 * Needs globals: Fountain, QRProtocol, qrcodegen.
 */
const QREncode = (() => {
  /**
   * opts: { filename, mimeType, sessionId, gridDim, extras, gzip(bytes)->bytes, sha256Hex(bytes)->Promise<hex> }
   */
  async function prepareTransfer(bytes, opts) {
    let data = bytes;
    let compressed = false;
    const gz = opts.gzip(bytes);
    if (gz.length < bytes.length) {
      data = gz;
      compressed = true;
    }
    const blockSize = QRProtocol.BLOCK_SIZE;
    const blocks = Fountain.makeBlocks(data, blockSize);
    const k = blocks.length;
    const gridDim = Math.max(1, Math.min(4, opts.gridDim || 3));
    const manifest = {
      filename: opts.filename,
      mime_type: opts.mimeType || "application/octet-stream",
      original_size: bytes.length,
      data_size: data.length,
      block_size: blockSize,
      num_blocks: k,
      sha256: await opts.sha256Hex(data),
      compressed,
      image_recompressed: false,
      image_quality: null,
    };
    return {
      sessionId: opts.sessionId >>> 0,
      gridDim,
      cells: gridDim * gridDim,
      blocks,
      k,
      cdf: Fountain.solitonCdf(k),
      manifest,
      extras: opts.extras || null,
    };
  }

  // Bytes of the manifest (setup) frame. withExtras=false gives the plain old-format JSON.
  function manifestFrame(t, withExtras = true) {
    const json = QRProtocol.manifestJson(t.manifest, withExtras ? t.extras : null);
    return QRProtocol.encodeManifestFrame(t.sessionId, json);
  }

  function symbolFrame(t, seed) {
    const payload = Fountain.encodeSymbol(seed, t.blocks, t.cdf);
    return QRProtocol.encodeSymbolFrame(t.sessionId, seed, t.k, payload);
  }

  // Seeds shown in data frame n (n >= 1), same layout as the old encoder.render_frame.
  function frameSeeds(t, frameNo) {
    const base = (frameNo - 1) * t.cells;
    const seeds = [];
    for (let c = 0; c < t.cells; c++) seeds.push((base + c) >>> 0);
    return seeds;
  }

  /** QR module grid for these bytes with a fixed mask. Returns { size, dark: Uint8Array(size*size) }. */
  function qrModules(bytes, mask) {
    const seg = qrcodegen.QrSegment.makeBytes(Array.from(bytes));
    const qr = qrcodegen.QrCode.encodeSegments([seg], qrcodegen.QrCode.Ecc.LOW, 1, 40, mask, true);
    const size = qr.size;
    const dark = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) dark[y * size + x] = qr.getModule(x, y) ? 1 : 0;
    }
    return { size, dark, version: qr.version, mask: qr.mask };
  }

  return { prepareTransfer, manifestFrame, symbolFrame, frameSeeds, qrModules };
})();

if (typeof module !== "undefined") module.exports = QREncode;
