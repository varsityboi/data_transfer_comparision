/* Copied from the old project (static/js/qr-worker.js); only the vendor paths changed. */
/* QR decode worker. Uses ZXing-C++ (WebAssembly) which, unlike jsQR, can locate
 * and decode MANY QR codes in a single image. We hand it the full camera frame
 * and it returns every QR it finds (one fountain symbol each). Runs on an
 * OffscreenCanvas off the main thread. */
/* global ZXingWASM, OffscreenCanvas, importScripts */

importScripts("/static/vendor/zxing/zxing-reader.js");

ZXingWASM.prepareZXingModule({
  overrides: {
    locateFile: (filename, prefix) =>
      filename.endsWith(".wasm")
        ? "/static/vendor/zxing/zxing_reader.wasm"
        : prefix + filename,
  },
  fireImmediately: true,
});

// FAST path: our QRs are large, crisp and screen-rendered (not noisy real-world
// labels), so the expensive multi-pass options (tryHarder / tryDownscale /
// tryRotate) rarely help but roughly double decode latency — and decode latency
// is what caps how many camera frames we can process per second. We decode fast
// by default and only fall back to the thorough pass on frames that produced
// nothing, so we never pay the cost on a frame that already worked.
const FAST_OPTIONS = {
  formats: ["QRCode"],
  tryHarder: false,
  tryRotate: false,
  tryInvert: false,
  tryDownscale: false,
  maxNumberOfSymbols: 24,
};
const THOROUGH_OPTIONS = {
  formats: ["QRCode"],
  tryHarder: true,
  tryRotate: false,
  tryInvert: false,
  tryDownscale: true,
  maxNumberOfSymbols: 24,
};

let canvas = null;
let ctx = null;

// QR mask pattern index (0-7) from ZXing's `extra` JSON, or null if absent.
// Protocol v3 carries the frame version + type in it (see protocol.js).
function dataMask(r) {
  try {
    const m = JSON.parse(r.extra || "{}").DataMask;
    return Number.isInteger(m) ? m : null;
  } catch (err) {
    return null;
  }
}

self.onmessage = async function (e) {
  const { id, bitmap } = e.data;
  let list = [];
  let masks = [];
  const t0 = (self.performance || Date).now();
  let usedThorough = false;
  try {
    const w = bitmap.width;
    const h = bitmap.height;
    if (!canvas) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(bitmap, 0, 0);
    const img = ctx.getImageData(0, 0, w, h);
    let results = await ZXingWASM.readBarcodes(img, FAST_OPTIONS);
    if (!results || !results.length) {
      usedThorough = true;
      results = await ZXingWASM.readBarcodes(img, THOROUGH_OPTIONS);
    }
    for (const r of results) {
      if (r && r.bytes && r.bytes.length) {
        list.push(Uint8Array.from(r.bytes));
        masks.push(dataMask(r));
      }
    }
  } catch (err) {
    list = [];
    masks = [];
  } finally {
    if (bitmap && bitmap.close) bitmap.close();
  }
  const ms = (self.performance || Date).now() - t0;
  const transfer = list.map((u) => u.buffer);
  self.postMessage({ id, list, masks, ms, thorough: usedThorough }, transfer);
};
