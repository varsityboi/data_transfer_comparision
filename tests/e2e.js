/**
 * End-to-end test without a phone, for any method.
 *
 * 1. Headless Chrome opens the real sender page (/send/<m>), shows the setup QR,
 *    presses Start and records every frame the page paints (as JPEG).
 * 2. Setup QR (~2 s) + data frames are joined into an MJPEG file, all the same size.
 * 3. A second headless Chrome opens the real receiver page (/receive/<m>) with that
 *    file as a fake camera; we wait for "Transfer complete" and the SHA-256 result,
 *    and check that sender + receiver results are joined under the run code.
 *
 * Needs: Flask running on 127.0.0.1:5000, Google Chrome, Node 22+ (built-in WebSocket).
 * Run:   node tests\e2e.js <method> [file] [fps] [grid]
 *        node tests\e2e.js a rand-64k.bin 15 3
 *        node tests\e2e.js b rand-256k.bin 15
 *        node tests\e2e.js c rand-256k.bin 15     (method C: 2 codes, 1x2)
 *        node tests\e2e.js d rand-256k.bin 15     (method D: same page as B, mode D1 = 8 colours, our D build)
 *        node tests\e2e.js c rand-256k.bin 15 --portrait --split=auto
 *          --portrait: method C only, every camera frame turned 90° (1080x1920, codes top / bottom)
 *          --split=auto|lr|tb: method C receiver split (default auto); the test checks the split in use
 *          --divider=follow|middle: method C receiver dividing line (default: the page's "follow")
 *          --shift=N: method C, codes shown at 80% size and moved N% of the frame width to the right
 *            (a hand that drifted), e.g. --shift=10
 *          --gap=0..30: method C sender gap between the codes, % of code width (default: the page's 10)
 *          --blank=N: N white camera frames (no code) between the setup QR and the data; the test then
 *            checks that the scan-mode border went red, then green, then done
 *          --page=white|black: methods B / D, every camera frame is a 1920x1080 "laptop screen" like the
 *            sender's Fullscreen 1:1 layout: code at the top-left, dark button bar on the right
 *            (288 px), the rest of the page white or black
 *          --save-frames: cimbar methods, tick "Save frames" on the receiver, download the file at the
 *            end and check it (frame count, kinds, sizes)
 *          --send-wasm=ours / --recv-wasm=ours: cimbar methods, use our own WASM build on the sender /
 *            receiver page instead of the official v0.6.9 release (?wasm=ours)
 * Old-receiver check for method A (protocol v3): run the OLD project's app on port 5001, then
 *        $env:RECEIVER_URL = "http://127.0.0.1:5001/receive"; node tests\e2e.js a
 * Note: a fake camera plays frames back cleanly, so this checks the code path, not real speed.
 */
const fs = require("fs");
const zlib = require("zlib");
const os = require("os");
const path = require("path");
const { sleep, launch, waitFor, fetchArray, dataUrlsToMjpeg, fakeCameraArgs } = require("./chrome");

const BASE = "http://127.0.0.1:5000";
const ARGS = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const FLAGS = process.argv.slice(2).filter((a) => a.startsWith("--"));
const METHOD = (ARGS[0] || "a").toLowerCase();
const FILE = ARGS[1] || "rand-64k.bin";
const FPS = ARGS[2] || "15";
const GRID = ARGS[3] || "3";
const PORTRAIT = FLAGS.includes("--portrait");
const SPLIT = (FLAGS.find((f) => f.startsWith("--split=")) || "--split=auto").slice(8);
const DIVIDER = (FLAGS.find((f) => f.startsWith("--divider=")) || "").slice(10);
const SHIFT = parseFloat((FLAGS.find((f) => f.startsWith("--shift=")) || "--shift=0").slice(8)) || 0;
const GAP = (FLAGS.find((f) => f.startsWith("--gap=")) || "").slice(6);
// Method C: turn a 1920x1080 frame canvas t into a 1080x1920 one (code 1 ends up on top).
const TURN = PORTRAIT
  ? `(() => { const r = document.createElement("canvas"); r.width = 1080; r.height = 1920;
       const g = r.getContext("2d"); g.translate(1080, 0); g.rotate(Math.PI / 2); g.drawImage(t, 0, 0); return r; })()`
  : `t`;
// ?test=1 marks the saved results as a test run (hidden on the compare page).
const flagValue = (name) => (process.argv.slice(2).find((f) => f.startsWith("--" + name + "=")) || "").slice(name.length + 3);
const SEND_WASM = flagValue("send-wasm");
const BLANK = parseInt(flagValue("blank"), 10) || 0;
const SAVE_FRAMES = FLAGS.includes("--save-frames");
// --cam-fps=15|30, --cam-pick=environment|best: the receiver's camera settings
const CAM_FPS = flagValue("cam-fps");
const CAM_PICK = flagValue("cam-pick");
// --open: method B receiver in Open mode (ignores the setup QR, nothing posted to the server)
const OPEN = FLAGS.includes("--open");
// --own-file=path: send a real file through "Your own file…" instead of a test file
const OWN_FILE = flagValue("own-file") ? path.resolve(flagValue("own-file")) : "";
const fileSize = (f) => (OWN_FILE ? require("fs").statSync(OWN_FILE).size : FILE_SIZES[f]);
const PAGE = flagValue("page"); // "", "white" or "black"
// --page: put a canvas on a 1920x1080 screen (runs in the sender page; c = canvas to draw)
const ON_PAGE = `((c) => {
  const t = document.createElement("canvas"); t.width = 1920; t.height = 1080;
  const q = t.getContext("2d");
  q.fillStyle = ${JSON.stringify(PAGE === "black" ? "#000" : "#fff")}; q.fillRect(0, 0, 1920, 1080);
  q.fillStyle = "#111827"; q.fillRect(1920 - 288, 0, 288, 1080);
  q.drawImage(c, 0, 0);
  return t; })`;
const RECV_WASM = flagValue("recv-wasm");
const RECEIVER_URL = process.env.RECEIVER_URL || BASE + "/receive/" + METHOD + "?test=1" + (RECV_WASM ? "&wasm=" + RECV_WASM : "");
const OLD_RECEIVER = !!process.env.RECEIVER_URL;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-" + METHOD + "-"));
const FILE_SIZES = { "rand-64k.bin": 65536, "rand-256k.bin": 262144, "rand-1m.bin": 1048576 };

// Per-method sender details. Each runs inside the sender page.
const SENDERS = {
  a: {
    ready: `true`,
    settings: `document.getElementById("grid-select").value = ${JSON.stringify(GRID)};`,
    // The setup QR is drawn on the same canvas as the data frames. Every fake-camera frame is a
    // 1920x1080 "laptop screen" with the canvas at 900x900, as /send/a shows it in fullscreen
    // (min(92vmin, 900px)); a bigger frame would be cropped by the fake camera.
    setupFrame: `(() => {
      const cv = document.getElementById("send-canvas");
      const t = document.createElement("canvas"); t.width = 1920; t.height = 1080;
      const q = t.getContext("2d"); q.fillStyle = "#fff"; q.fillRect(0, 0, 1920, 1080);
      q.drawImage(cv, 510, 90, 900, 900);
      return t.toDataURL("image/jpeg", 0.92); })()`,
    hookFrames: `
      const cv = document.getElementById("send-canvas");
      const c = cv.getContext("2d");
      const orig = c.drawImage;
      const t = document.createElement("canvas"); t.width = 1920; t.height = 1080;
      const q = t.getContext("2d");
      c.drawImage = function (...a) {
        orig.apply(this, a);
        q.fillStyle = "#fff"; q.fillRect(0, 0, 1920, 1080);
        q.drawImage(cv, 510, 90, 900, 900);
        window.__frames.push(t.toDataURL("image/jpeg", 0.92));
      };`,
    framesWanted: async (cdp) => {
      const live = await cdp.evaluate(`document.getElementById("send-live").textContent`);
      const m = /(\d+) blocks/.exec(live);
      const k = m ? parseInt(m[1], 10) : 300;
      return Math.ceil((k * 1.6) / parseInt(GRID, 10) ** 2) + 10;
    },
  },
  b: {
    ready: `!document.getElementById("prepare-btn").disabled`, // WASM loaded
    settings: ``,
    // setup QR has its own 2d canvas: paint it at the cimbar canvas size, so every
    // fake-camera frame has the same size
    setupFrame: `(() => {
      const sc = document.getElementById("setup-canvas"), cv = document.getElementById("canvas");
      const t = document.createElement("canvas"); t.width = cv.width; t.height = cv.height;
      const c = t.getContext("2d"); c.fillStyle = "#fff"; c.fillRect(0, 0, t.width, t.height);
      const side = Math.min(t.width, t.height);
      c.drawImage(sc, (t.width - side) / 2, (t.height - side) / 2, side, side);
      return (${PAGE ? "ON_PAGE_FN(t)" : "t"}).toDataURL("image/jpeg", 0.92); })()`.replace("ON_PAGE_FN", ON_PAGE),
    // WebGL: copy the canvas right after render(), while its drawing buffer is valid
    hookFrames: `
      const cv = document.getElementById("canvas");
      const orig = CimbarSend.render;
      CimbarSend.render = function () { const r = orig(); window.__frames.push((${PAGE ? ON_PAGE + "(cv)" : "cv"}).toDataURL("image/jpeg", 0.92)); return r; };`,
    framesWanted: async () => Math.ceil((fileSize(FILE) / 7500) * 2) + 10,
  },
  c: {
    ready: `!document.getElementById("prepare-btn").disabled`, // WASM loaded in every worker
    settings: GAP ? `document.getElementById("gap-input").max = "60"; document.getElementById("gap-input").value = ${JSON.stringify(GAP)};` : ``,
    // Every fake-camera frame is a 1920x1080 "laptop screen". (The 2112 px wide grid as it is would be
    // squeezed by the fake camera, which stops at 1920 px.) Setup QR in the middle, 1000 px.
    setupFrame: `(() => {
      const sc = document.getElementById("setup-canvas");
      const t = document.createElement("canvas"); t.width = 1920; t.height = 1080;
      const c = t.getContext("2d"); c.fillStyle = "#fff"; c.fillRect(0, 0, 1920, 1080);
      c.drawImage(sc, (1920 - 1000) / 2, 40, 1000, 1000);
      return ${TURN}.toDataURL("image/jpeg", 0.92); })()`,
    // The page paints both codes (2 drawImage calls) per frame: copy after the 2nd, shrunk to fit
    // the screen as fullscreen would show it.
    hookFrames: `
      const cv = document.getElementById("grid-canvas"), c = cv.getContext("2d"), orig = c.drawImage;
      const t = document.createElement("canvas"); t.width = 1920; t.height = 1080;
      const q = t.getContext("2d");
      let n = 0;
      c.drawImage = function (...a) {
        orig.apply(this, a);
        if (++n % 2) return;
        const s = Math.min(1912 / cv.width, 1072 / cv.height) * (${SHIFT} ? 0.8 : 1), w = cv.width * s, h = cv.height * s;
        q.fillStyle = "#fff"; q.fillRect(0, 0, 1920, 1080);
        q.drawImage(cv, (1920 - w) / 2 + ${SHIFT} * 19.2, (1080 - h) / 2, w, h);
        window.__frames.push(${TURN}.toDataURL("image/jpeg", 0.92));
      };`,
    framesWanted: async () => Math.ceil((fileSize(FILE) / 2 / 7500) * 2) + 10, // each code carries half
  },
};

SENDERS.d = SENDERS.b; // same sender page as B (the mode list shows D's modes)

(async () => {
  const S = SENDERS[METHOD];
  if (!S) throw new Error("Unknown method " + METHOD + " (have: " + Object.keys(SENDERS).join(", ") + ")");
  if (PORTRAIT && METHOD !== "c") throw new Error("--portrait is for method C only");
  console.log("Method " + METHOD.toUpperCase() + " sender: " + FILE + ", " + FPS + " fps" + (METHOD === "a" ? ", grid " + GRID : "") +
    (METHOD === "c" ? ", camera " + (PORTRAIT ? "portrait 1080x1920" : "landscape 1920x1080") + ", split " + SPLIT : ""));
  const snd = await launch(9333, TMP);
  let rcv = null;
  try {
    await snd.cdp.goto(BASE + "/send/" + METHOD + "?test=1" + (SEND_WASM ? "&wasm=" + SEND_WASM : ""));
    await waitFor(snd.cdp, S.ready, 30000, "sender page to load");
    if (OWN_FILE) {
      // pick the file the way a person would: "Your own file…", then the file picker
      await snd.cdp.evaluate(`const s = document.getElementById("file-select"); s.value = "__own__";`);
      const doc = await snd.cdp.send("DOM.getDocument", {});
      const q = await snd.cdp.send("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#own-file-input" });
      await snd.cdp.send("DOM.setFileInputFiles", { nodeId: q.result.nodeId, files: [OWN_FILE] });
      await waitFor(snd.cdp, `document.getElementById("file-select").selectedOptions[0].textContent.startsWith("Your file:")`, 5000, "own file picked");
      console.log("  own file: " + path.basename(OWN_FILE) + " (" + fileSize() + " bytes), shown as: " +
        (await snd.cdp.evaluate(`document.getElementById("file-select").selectedOptions[0].textContent`)));
    }
    await snd.cdp.evaluate(`
      if (!${JSON.stringify(OWN_FILE)}) document.getElementById("file-select").value = ${JSON.stringify(FILE)};
      document.getElementById("fps-input").value = ${JSON.stringify(FPS)};
      ${S.settings}
      document.getElementById("prepare-btn").click();`);
    await waitFor(snd.cdp, `!document.getElementById("send-stage").classList.contains("hidden")`, 15000, "setup QR");
    await sleep(300);
    const run = await snd.cdp.evaluate(`document.getElementById("run-code").textContent`);
    const setupJpeg = await snd.cdp.evaluate(S.setupFrame);
    const want = await S.framesWanted(snd.cdp);

    await snd.cdp.evaluate(`window.__frames = []; ${S.hookFrames} document.getElementById("start-btn").click();`);
    await waitFor(snd.cdp, `window.__frames.length >= ${want}`, 120000, want + " frames");
    await snd.cdp.evaluate(`document.getElementById("stop-btn").click()`);
    const frames = await fetchArray(snd.cdp, "window.__frames"); // in batches: too big for one CDP message
    await sleep(500);
    const senderStats = await (await fetch(BASE + "/api/results/" + run)).json();
    const ss = senderStats.sender;
    console.log("  run " + run + ", recorded " + frames.length + " frames");
    console.log("  sender: shown " + ss.fps_shown + " fps (target " + ss.fps_target + "), build " + ss.build_ms_avg +
      " ms, late ticks " + ss.late_ticks);

    // Fake camera: setup QR for ~2 s, then the data frames.
    // --blank: white frames of the same size, after the setup QR
    const blankJpeg = BLANK
      ? await snd.cdp.evaluate(`new Promise((done) => {
          const im = new Image();
          im.onload = () => {
            const t = document.createElement("canvas"); t.width = im.width; t.height = im.height;
            const c = t.getContext("2d"); c.fillStyle = "#fff"; c.fillRect(0, 0, t.width, t.height);
            done(t.toDataURL("image/jpeg", 0.92));
          };
          im.src = ${JSON.stringify(setupJpeg)};
        })`)
      : null;
    const parts = [...Array(60).fill(setupJpeg), ...Array(BLANK).fill(blankJpeg), ...frames];
    const mjpeg = path.join(TMP, "camera.mjpeg");
    fs.writeFileSync(mjpeg, dataUrlsToMjpeg(parts));

    console.log("Receiver: fake camera with " + parts.length + " frames, page " + RECEIVER_URL);
    rcv = await launch(9334, TMP, fakeCameraArgs(mjpeg));
    await rcv.cdp.goto(RECEIVER_URL);
    await sleep(1500); // let the WASM / workers load
    if (METHOD === "c") await rcv.cdp.evaluate(`document.getElementById("split-select").value = ${JSON.stringify(SPLIT)}`);
    if (METHOD === "c" && DIVIDER) await rcv.cdp.evaluate(`document.getElementById("divider-select").value = ${JSON.stringify(DIVIDER)}`);
    if (SAVE_FRAMES) await rcv.cdp.evaluate(`document.getElementById("save-frames").checked = true`);
    if (CAM_FPS) await rcv.cdp.evaluate(`document.getElementById("cam-fps-select").value = ${JSON.stringify(CAM_FPS)}`);
    if (OPEN) await rcv.cdp.evaluate(`document.getElementById("open-mode").checked = true`);
    if (CAM_PICK) await rcv.cdp.evaluate(`document.getElementById("cam-pick-select").value = ${JSON.stringify(CAM_PICK)}`);
    await rcv.cdp.evaluate(`document.getElementById("start-btn").click()`);
    // scan-mode border colours, in the order they show (scan.js: body.dataset.scanBorder)
    const borders = [];
    let polling = true;
    const poll = (async () => {
      while (polling) {
        const b = await rcv.cdp.evaluate(`document.body.dataset.scanBorder || ""`);
        if (b && b !== borders[borders.length - 1]) borders.push(b);
        await sleep(100);
      }
    })();
    await waitFor(
      rcv.cdp,
      `!document.getElementById("status-complete").classList.contains("hidden") ||
       !document.getElementById("status-error").classList.contains("hidden")`,
      120000,
      "receiver to finish"
    );
    await sleep(1500); // let it post + fetch the sender's numbers
    polling = false;
    await poll;
    let framesOk = true;
    if (SAVE_FRAMES) framesOk = await checkSavedFrames(rcv.cdp);
    const out = await rcv.cdp.evaluate(`({
      done: !document.getElementById("status-complete").classList.contains("hidden"),
      sha: (document.getElementById("complete-sha") || {}).textContent,
      err: document.getElementById("error-message").textContent,
      stats: Array.from(document.querySelectorAll("#diag-summary dt")).map(dt => dt.textContent + ": " + dt.nextElementSibling.textContent)
    })`);
    console.log(out.stats.map((s) => "  " + s).join("\n"));
    if (out.err) console.log("  ERROR: " + out.err);

    if (OPEN) {
      // no SHA check on the page: compare the file's hash (in the stats) with the test file's
      const want = await rcv.cdp.evaluate(`TestFiles.find(${JSON.stringify(FILE)}).sha256`);
      const row = out.stats.find((x) => x.startsWith("File SHA-256: ")) || "";
      const ok = out.done && row.endsWith(want) && /not checked/.test(out.sha || "");
      console.log("  open mode: page says " + out.sha + ", file SHA-256 " + (row.endsWith(want) ? "= " + FILE + " ✓" : "✗ " + row));
      console.log(ok ? "\nOPEN MODE PASS (file rebuilt with no setup QR)" : "\nOPEN MODE FAIL");
      process.exitCode = ok ? 0 : 1;
      return;
    }
    if (OLD_RECEIVER) {
      // The old receiver checks the manifest SHA-256 itself; "complete" means it passed.
      const ok = out.done && !out.err;
      console.log(ok ? "\nOLD RECEIVER PASS (it rebuilt the file from the new JS sender)" : "\nOLD RECEIVER FAIL");
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const both = await (await fetch(BASE + "/api/results/" + run)).json();
    let ok = out.sha === "PASS" && both.receiver && both.receiver.sha_ok === true && both.sender;
    if (METHOD !== "a") {
      // each page records the cimbar WASM build it really loaded: it must be the one asked for
      const name = (w) => ({ ours: "our build of v0.6.9", d: "our build with D modes", "v0.6.9": "official v0.6.9" }[w || (METHOD === "d" ? "d" : "v0.6.9")]);
      const sentWith = (both.sender.settings || {}).wasm, readWith = (both.receiver.extras || {})["cimbar WASM"];
      const wasmOk = sentWith === name(SEND_WASM) && readWith === name(RECV_WASM);
      console.log("  WASM check: sender " + sentWith + ", receiver " + readWith + (wasmOk ? " ✓" : " ✗ (expected " + name(SEND_WASM) + " / " + name(RECV_WASM) + ")"));
      ok = ok && wasmOk;
    }
    if (OWN_FILE) {
      // the phone's file must be the real file, and the server must never see its name
      const want = require("crypto").createHash("sha256").update(require("fs").readFileSync(OWN_FILE)).digest("hex");
      const shaOwn = both.receiver.sha256 === want;
      const names = [(both.sender.settings || {}).file, both.receiver.file];
      const hidden = names.every((n) => n === "own file") && !JSON.stringify(both).includes(path.basename(OWN_FILE));
      console.log("  own file check: receiver SHA-256 " + (shaOwn ? "= the file on disk ✓" : "≠ the file on disk ✗") +
        ", names on the server: " + names.join(" / ") + (hidden ? " ✓" : " ✗"));
      if (!hidden) {
        const where = (o, at) => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => where(v, at + "." + k))
          : String(o).includes(path.basename(OWN_FILE)) ? [at + " = " + o] : []);
        console.log("  file name found at: " + where(both, "result").join(", "));
      }
      ok = ok && shaOwn && hidden;
    }
    if (METHOD === "c") {
      // the split in use must match how the codes sit in the camera frame
      const want = PORTRAIT ? "top / bottom" : "left / right";
      const got = (both.receiver.extras || {}).Split || "";
      const splitOk = got.startsWith(want);
      console.log("  split check: want " + want + ", got " + (got || "none") + (splitOk ? " ✓" : " ✗"));
      ok = ok && splitOk;
    }
    // scan-mode border: with --blank, red (no code) must come before green (reading), ending done
    const seq = borders.join(" → ") || "none";
    if (BLANK) {
      const red = borders.indexOf("red"), green = borders.indexOf("green", red + 1);
      const borderOk = red >= 0 && green > red && borders[borders.length - 1] === "done";
      console.log("  scan border: " + seq + (borderOk ? " ✓" : " ✗ (want red, then green, then done)"));
      ok = ok && borderOk;
    } else {
      console.log("  scan border: " + seq);
    }
    ok = ok && framesOk;
    console.log(ok ? "\nE2E PASS (SHA-256 OK, sender + receiver results joined under run " + run + ")" : "\nE2E FAIL");
    process.exitCode = ok ? 0 : 1;
  } finally {
    snd.cdp.close();
    snd.proc.kill();
    if (rcv) {
      rcv.cdp.close();
      rcv.proc.kill();
    }
  }
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});

// --save-frames: press "Download frames", read the file (gzip or not) and check its header and sizes.
async function checkSavedFrames(cdp) {
  const dir = path.join(TMP, "downloads");
  fs.mkdirSync(dir, { recursive: true });
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
  await cdp.evaluate(`document.getElementById("frames-btn").click()`);
  let file = null;
  for (let i = 0; i < 100 && !file; i++) {
    await sleep(200);
    file = fs.readdirSync(dir).find((f) => f.startsWith("frames-") && !f.endsWith(".crdownload")) || null;
  }
  if (!file) {
    console.log("  saved frames: no file downloaded ✗");
    return false;
  }
  let buf = fs.readFileSync(path.join(dir, file));
  if (file.endsWith(".gz")) buf = zlib.gunzipSync(buf);
  const magic = "CIMBARFRAMES1\n";
  const hlen = buf.readUInt32LE(magic.length);
  const head = JSON.parse(buf.subarray(magic.length + 4, magic.length + 4 + hlen).toString("utf8"));
  const body = magic.length + 4 + hlen;
  const kinds = {};
  let sizesOk = buf.slice(0, magic.length).toString() === magic;
  for (const f of head.frames) {
    kinds[f.kind] = (kinds[f.kind] || 0) + 1;
    const want = f.format === "RGBA" ? f.width * f.height * 4 : f.width * f.height * 1.5;
    if (f.size !== want || body + f.offset + f.size > buf.length) sizesOk = false;
  }
  const ok = head.frames.length > 0 && sizesOk && !!head.info.run;
  const sizeMB = (fs.statSync(path.join(dir, file)).size / 1048576).toFixed(1);
  console.log("  saved frames: " + file + " (" + sizeMB + " MB), " + head.frames.length + " frames: " +
    Object.entries(kinds).map(([k, n]) => n + " " + k).join(", ") + ", formats " +
    [...new Set(head.frames.map((f) => f.format + " " + f.width + "x" + f.height))].join(" / ") + (ok ? " ✓" : " ✗"));
  return ok;
}
