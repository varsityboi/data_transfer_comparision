/**
 * "Save frames" on the cimbar receivers (/receive/b, c, d): keeps about 20 real camera frames,
 * exactly as they went to the decoder, with what the decoder made of each, for offline tests.
 *
 * - Every 3rd decode attempt (after the setup QR) is copied before it goes to a worker, at most
 *   150 copies per run:
 *   the same bytes, size and format (NV12 / I420 from VideoFrame, or RGBA; method C: one region).
 * - When the worker's answer comes back the copy is kept or dropped, so the saved set is a mix:
 *   up to 8 "data" (decoded), 8 "found" (code found, no data or errors) and 4 "none" (not found).
 * - download(): one file, gzipped where the browser can:
 *     "CIMBARFRAMES1\n", 4 bytes header length (little endian), header JSON, then the frames' bytes
 *   header = { info: {...run, method, mode, build, camera...}, frames: [{ id, offset, size,
 *     width, height, format, mode, tag, t, kind, bytes, res, ms }] }
 */
var FrameSaver = (function () {
  const QUOTA = { data: 8, found: 8, none: 4 };
  const EVERY = 3; // copy 1 decode attempt in 3
  const MAX_COPIES = 150; // then stop copying, even if a kind never shows up (copies cost time)

  let on = false;
  let attempts = 0;
  let nextId = 1;
  let copies = 0;
  let pending = new Map(); // id -> frame waiting for its result
  let kept = [];
  let info = {};

  const count = (kind) => kept.filter((f) => f.kind === kind).length;
  const full = () => Object.keys(QUOTA).every((k) => count(k) >= QUOTA[k]);

  return {
    QUOTA,

    // start a new run (true: saving on)
    reset(enabled) {
      on = !!enabled;
      attempts = 0;
      nextId = 1;
      copies = 0;
      pending = new Map();
      kept = [];
      info = {};
    },

    // run details for the file header (merged)
    setInfo(more) {
      Object.assign(info, more);
    },

    // CimbarFrames.tap(): called with each worker message before it is sent; returns an id when
    // this one is copied (the id comes back in the result's tag)
    tap(msg) {
      if (!on || full() || !msg.pixels || copies >= MAX_COPIES) return 0;
      if (attempts++ % EVERY !== 0) return 0;
      copies++;
      const id = nextId++;
      pending.set(id, {
        id,
        pixels: msg.pixels.slice(), // a copy: the original is moved to the worker
        width: msg.width,
        height: msg.height,
        format: msg.format,
        mode: msg.mode,
        tag: msg.tag ? Object.assign({}, msg.tag) : null,
        t: Math.round(performance.now()),
      });
      return id;
    },

    // a worker result: keep the copy if its kind is still wanted
    result(data) {
      const id = data && data.tag && data.tag.saveId;
      if (!id || !pending.has(id)) return;
      const f = pending.get(id);
      pending.delete(id);
      const n = data.buff ? data.buff.length : 0;
      f.kind = data.failed_extract ? "none" : n > 0 ? "data" : "found";
      f.bytes = n;
      f.res = data.res || "";
      f.ms = Math.round(data.ms || 0);
      if (count(f.kind) < QUOTA[f.kind]) kept.push(f);
    },

    // e.g. "8 data · 3 found · 4 none"
    summary() {
      return Object.keys(QUOTA).map((k) => count(k) + " " + k).join(" · ");
    },

    size() {
      return kept.length;
    },

    async download(filename) {
      let offset = 0;
      const frames = kept.map((f) => {
        const { pixels, ...meta } = f;
        const row = Object.assign(meta, { offset, size: pixels.length });
        offset += pixels.length;
        return row;
      });
      const header = new TextEncoder().encode(JSON.stringify({ info, frames }));
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, header.length, true);
      const parts = [new TextEncoder().encode("CIMBARFRAMES1\n"), len, header, ...kept.map((f) => f.pixels)];
      let blob = new Blob(parts, { type: "application/octet-stream" });
      if (typeof CompressionStream === "function") {
        blob = await new Response(blob.stream().pipeThrough(new CompressionStream("gzip"))).blob();
        filename += ".gz";
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 5000);
      return blob.size;
    },
  };
})();
