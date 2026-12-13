/**
 * Faithfulness check for method B: is our cimbar the same as the official libcimbar web app?
 *
 * The official pages (libcimbar web/index.html and web/recv.html, unchanged) are served from the
 * libcimbar clone next to this repo, with the same v0.6.9 release WASM we vendor.
 *
 *  1. Same frames:   official sender and our /send/b get the same file. Every frame our sender
 *                    draws must be pixel-identical to the official sender's frame, in order.
 *  2. Official recv: the official receiver (fake camera) must rebuild the file from our sender.
 *  3. Our recv:      our /receive/b (fake camera) must rebuild the file from the official sender
 *                    (our setup QR first, since our receiver needs it; then the official frames).
 *
 * Needs: Flask running on 127.0.0.1:5000, Google Chrome, Node 22+, libcimbar cloned at ..\libcimbar
 *        (or set $env:LIBCIMBAR_WEB to its web folder).
 * Run:   node tests\faithful_b.js [file]        e.g. node tests\faithful_b.js rand-256k.bin
 */
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { sleep, launch, waitFor, fetchArray, dataUrlsToMjpeg, fakeCameraArgs } = require("./chrome");
const TestFiles = require("../static/js/testfiles.js");

const BASE = "http://127.0.0.1:5000";
const OFFICIAL_PORT = 5002;
const OFFICIAL = "http://127.0.0.1:" + OFFICIAL_PORT;
const FILE = process.argv[2] || "rand-64k.bin";
const COMPARE_FRAMES = 40; // check 1 compares this many frames
const WEB = process.env.LIBCIMBAR_WEB || path.join(__dirname, "..", "..", "libcimbar", "web");
const WASM_DIR = path.join(__dirname, "..", "static", "vendor", "cimbar", "v0.6.9");
const WASM_JS = "cimbar_js.2026-11-18T0531.js";
const WASM_BIN = "cimbar_js.2026-11-18T0531.wasm";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "faithful-b-"));

const info = TestFiles.find(FILE);
if (!info) throw new Error("Unknown test file " + FILE);
const fileBytes = TestFiles.generate(FILE);
const filePath = path.join(TMP, FILE); // official sender reads a real file (same name: it is in the frames)
fs.writeFileSync(filePath, fileBytes);
// frames to record: about 2x what the file needs, and at least enough for check 1
const RECORD = Math.max(COMPARE_FRAMES + 5, Math.ceil((info.size / 7500) * 2) + 10);

// --- serve the official web app with our vendored release WASM -----------------------------
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };
function serveOfficial() {
  const server = http.createServer((req, res) => {
    let name = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    let file;
    if (name === "cimbar_js.js" || name === WASM_JS) file = path.join(WASM_DIR, WASM_JS);
    else if (name === "cimbar_js.wasm" || name === WASM_BIN) file = path.join(WASM_DIR, WASM_BIN);
    else file = path.join(WEB, name);
    if (!path.resolve(file).startsWith(path.resolve(WEB)) && !path.resolve(file).startsWith(path.resolve(WASM_DIR))) file = "";
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(data);
    });
  });
  return new Promise((r) => server.listen(OFFICIAL_PORT, "127.0.0.1", () => r(server)));
}

// Runs in a sender page: after each _cimbare_render, store a hash of the pixels and a JPEG.
// Both pages draw with Module._cimbare_render, so the same hook works on both.
const HOOK_RENDER = `(() => {
  window.__hashes = []; window.__frames = []; window.__rec = false;
  const cv = document.getElementById("canvas");
  const t = document.createElement("canvas"), c = t.getContext("2d", { willReadFrequently: true });
  const orig = Module._cimbare_render;
  Module._cimbare_render = function () {
    const r = orig.apply(this, arguments);
    if (window.__rec && window.__hashes.length < ${RECORD + 20}) {
      t.width = cv.width; t.height = cv.height; c.drawImage(cv, 0, 0);
      const px = c.getImageData(0, 0, t.width, t.height).data;
      let h = 0x811c9dc5;
      for (let i = 0; i < px.length; i++) h = Math.imul(h ^ px[i], 16777619);
      window.__hashes.push(t.width + "x" + t.height + ":" + (h >>> 0).toString(16));
      window.__frames.push(cv.toDataURL("image/jpeg", 0.92));
    }
    return r;
  };
})()`;

async function recordOfficialSender() {
  const s = await launch(9335, TMP);
  try {
    await s.cdp.goto(OFFICIAL + "/index.html");
    await waitFor(s.cdp, `typeof Module !== "undefined" && !!Module._cimbare_render && document.getElementById("canvas").width > 0`, 30000, "official sender WASM");
    await s.cdp.evaluate(HOOK_RENDER);
    await s.cdp.evaluate(`window.__rec = true`);
    // pick the file in its (hidden) file input, like a user would
    const doc = await s.cdp.send("DOM.getDocument", {});
    const q = await s.cdp.send("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#file_input" });
    await s.cdp.send("DOM.setFileInputFiles", { nodeId: q.result.nodeId, files: [filePath] });
    await waitFor(s.cdp, `window.__hashes.length >= ${RECORD + 20}`, 120000, "official sender frames");
    return { hashes: await s.cdp.evaluate(`window.__hashes`), frames: await fetchArray(s.cdp, "window.__frames") };
  } finally {
    s.cdp.close(); s.proc.kill();
  }
}

async function recordOurSender() {
  const s = await launch(9336, TMP);
  try {
    await s.cdp.goto(BASE + "/send/b?test=1"); // ?test=1: saved as a test run
    await waitFor(s.cdp, `!document.getElementById("prepare-btn").disabled`, 30000, "our sender WASM");
    await s.cdp.evaluate(`
      document.getElementById("file-select").value = ${JSON.stringify(FILE)};
      document.getElementById("fps-input").value = "15";
      document.getElementById("prepare-btn").click();`);
    await waitFor(s.cdp, `!document.getElementById("send-stage").classList.contains("hidden")`, 15000, "setup QR");
    await sleep(300);
    // the setup QR, painted at the cimbar canvas size (all fake-camera frames must be one size)
    const setupJpeg = await s.cdp.evaluate(`(() => {
      const sc = document.getElementById("setup-canvas"), cv = document.getElementById("canvas");
      const t = document.createElement("canvas"); t.width = cv.width; t.height = cv.height;
      const c = t.getContext("2d"); c.fillStyle = "#fff"; c.fillRect(0, 0, t.width, t.height);
      const side = Math.min(t.width, t.height);
      c.drawImage(sc, (t.width - side) / 2, (t.height - side) / 2, side, side);
      return t.toDataURL("image/jpeg", 0.92); })()`);
    await s.cdp.evaluate(HOOK_RENDER);
    await s.cdp.evaluate(`window.__rec = true; document.getElementById("start-btn").click();`);
    await waitFor(s.cdp, `window.__hashes.length >= ${RECORD}`, 120000, "our sender frames");
    await s.cdp.evaluate(`document.getElementById("stop-btn").click()`);
    return { setupJpeg, hashes: await s.cdp.evaluate(`window.__hashes`), frames: await fetchArray(s.cdp, "window.__frames") };
  } finally {
    s.cdp.close(); s.proc.kill();
  }
}

// Check 1: our frames must appear, in the same order, in the official sequence.
function compareFrames(ours, official) {
  const start = official.indexOf(ours[0]);
  if (start < 0) return { ok: false, start, same: 0, msg: "our first frame never appears in the official sender's frames" };
  let same = 0;
  for (let i = 0; i < COMPARE_FRAMES; i++) if (ours[i] === official[start + i]) same++;
  const distinct = new Set(ours.slice(0, COMPARE_FRAMES)).size; // guard: frames must really change
  return { ok: same === COMPARE_FRAMES && distinct === COMPARE_FRAMES, start, same,
    msg: same + "/" + COMPARE_FRAMES + " frames pixel-identical, " + distinct + " different frames" };
}

// Check 2: the official receiver page with our frames as its camera.
async function officialReceiver(frames) {
  const mjpeg = path.join(TMP, "ours.mjpeg");
  fs.writeFileSync(mjpeg, dataUrlsToMjpeg(frames));
  const r = await launch(9337, TMP, fakeCameraArgs(mjpeg));
  try {
    await r.cdp.goto(OFFICIAL + "/recv.html");
    await waitFor(r.cdp, `typeof Zstd !== "undefined" && typeof Zstd.download_blob === "function"`, 30000, "official receiver page");
    // when it finishes, the official receiver "downloads" the file: catch that blob instead
    await r.cdp.evaluate(`(() => {
      Zstd.download_blob = async function (name, blob) {
        const buf = await blob.arrayBuffer();
        const h = await crypto.subtle.digest("SHA-256", buf);
        window.__got = { name, size: buf.byteLength, sha: Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, "0")).join("") };
      };
    })()`);
    await waitFor(r.cdp, `!!window.__got`, 120000, "official receiver to finish");
    return await r.cdp.evaluate(`window.__got`);
  } finally {
    r.cdp.close(); r.proc.kill();
  }
}

// Check 3: our receiver with our setup QR, then the official sender's frames.
async function ourReceiver(setupJpeg, frames) {
  const mjpeg = path.join(TMP, "official.mjpeg");
  fs.writeFileSync(mjpeg, dataUrlsToMjpeg([...Array(60).fill(setupJpeg), ...frames]));
  const r = await launch(9338, TMP, fakeCameraArgs(mjpeg));
  try {
    await r.cdp.goto(BASE + "/receive/b?test=1");
    await sleep(1500);
    await r.cdp.evaluate(`document.getElementById("start-btn").click()`);
    await waitFor(r.cdp, `!document.getElementById("status-complete").classList.contains("hidden") ||
      !document.getElementById("status-error").classList.contains("hidden")`, 120000, "our receiver to finish");
    return await r.cdp.evaluate(`({ sha: (document.getElementById("complete-sha") || {}).textContent,
      err: document.getElementById("error-message").textContent })`);
  } finally {
    r.cdp.close(); r.proc.kill();
  }
}

(async () => {
  if (!fs.existsSync(path.join(WEB, "recv.html"))) throw new Error("libcimbar web folder not found: " + WEB);
  const sha = crypto.createHash("sha256").update(fileBytes).digest("hex");
  console.log("Method B faithfulness: " + FILE + " (" + info.size + " bytes, sha " + sha.slice(0, 12) + "…)");
  console.log("Official pages: " + WEB + " + vendored " + WASM_JS);
  const server = await serveOfficial();
  const results = [];
  try {
    const off = await recordOfficialSender();
    const ours = await recordOurSender();
    console.log("  recorded " + off.hashes.length + " official frames, " + ours.hashes.length + " of ours (" + ours.hashes[0].split(":")[0] + " px)");

    const c1 = compareFrames(ours.hashes, off.hashes);
    console.log("1. Same frames as the official sender: " + (c1.ok ? "PASS" : "FAIL") + " (" + c1.msg + ")");
    results.push(c1.ok);

    const c2 = await officialReceiver(ours.frames);
    const ok2 = c2.sha === sha && c2.name === FILE;
    console.log("2. Official receiver reads our sender:  " + (ok2 ? "PASS" : "FAIL") + " (got " + c2.name + ", " + c2.size + " bytes, sha " + (c2.sha === sha ? "matches" : "DIFFERENT") + ")");
    results.push(ok2);

    // the official frames from where its data starts (before the file was picked it draws idle frames)
    const offData = off.frames.slice(c1.start >= 0 ? c1.start : 0);
    const c3 = await ourReceiver(ours.setupJpeg, offData);
    const ok3 = c3.sha === "PASS";
    console.log("3. Our receiver reads official sender:  " + (ok3 ? "PASS" : "FAIL") + " (SHA-256 " + (c3.sha || "-") + (c3.err ? ", error: " + c3.err : "") + ")");
    results.push(ok3);
  } finally {
    server.close();
  }
  const ok = results.length === 3 && results.every(Boolean);
  console.log(ok ? "\nFAITHFUL PASS" : "\nFAITHFUL FAIL");
  process.exitCode = ok ? 0 : 1;
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
