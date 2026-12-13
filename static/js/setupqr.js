/**
 * Setup QR for methods B, C and D (decision 3 in PLAN.md).
 *
 * A normal QR (ECC M, any mask) holding JSON:
 *   { "t": "setup", "v": 1, "run", "method", "mode", "mode_val", "grid",
 *     "file", "size", "sha256" }
 * Method C adds "parts": [{ "id", "size" }, ...], one per code in reading order: the cimbar
 * encode id and the byte count of that part. Joined in this order they give the file.
 * The sender shows it before Start; the receiver reads it first, takes the cimbar
 * mode from it (no autodetect) and the run code to join the results.
 * (Method A uses its v3 manifest QR as the setup QR instead.)
 */
const SetupQR = (() => {
  const QUIET = 4;

  function make(info) {
    const o = Object.assign({ t: "setup", v: 1 }, info);
    return new TextEncoder().encode(JSON.stringify(o));
  }

  // bytes (Uint8Array) -> setup object, or null if this QR is not a setup QR.
  function parse(bytes) {
    try {
      const o = JSON.parse(new TextDecoder().decode(bytes));
      return o && o.t === "setup" && o.v === 1 && o.run ? o : null;
    } catch (e) {
      return null;
    }
  }

  // Draw the QR for these bytes on a 2d canvas of cssSide x cssSide CSS pixels.
  function draw(canvas, bytes, cssSide) {
    const seg = qrcodegen.QrSegment.makeBytes(Array.from(bytes));
    const qr = qrcodegen.QrCode.encodeSegments([seg], qrcodegen.QrCode.Ecc.MEDIUM);
    const dpr = window.devicePixelRatio || 1;
    const px = Math.floor(cssSide * dpr);
    canvas.width = canvas.height = px;
    canvas.style.width = canvas.style.height = cssSide + "px";
    const c = canvas.getContext("2d");
    c.fillStyle = "#fff";
    c.fillRect(0, 0, px, px);
    const total = qr.size + 2 * QUIET;
    const scale = Math.max(1, Math.floor(px / total)); // whole pixels per module
    const off = Math.floor((px - total * scale) / 2) + QUIET * scale;
    c.fillStyle = "#000";
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.getModule(x, y)) c.fillRect(off + x * scale, off + y * scale, scale, scale);
      }
    }
    return qr.version;
  }

  return { make, parse, draw };
})();

if (typeof module !== "undefined") module.exports = SetupQR;
