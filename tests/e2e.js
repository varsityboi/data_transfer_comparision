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
 * Old-receiver check for method A (protocol v3): run the OLD project's app on port 5001, then
 *        $env:RECEIVER_URL = "http://127.0.0.1:5001/receive"; node tests\e2e.js a
 * Note: a fake camera plays frames back cleanly, so this checks the code path, not real speed.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE = "http://127.0.0.1:5000";
const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const METHOD = (process.argv[2] || "a").toLowerCase();
const FILE = process.argv[3] || "rand-64k.bin";
const FPS = process.argv[4] || "15";
const GRID = process.argv[5] || "3";
const RECEIVER_URL = process.env.RECEIVER_URL || BASE + "/receive/" + METHOD;
const OLD_RECEIVER = !!process.env.RECEIVER_URL;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-" + METHOD + "-"));
const FILE_SIZES = { "rand-64k.bin": 65536, "rand-256k.bin": 262144, "rand-1m.bin": 1048576 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-method sender details. Each runs inside the sender page.
const SENDERS = {
  a: {
    ready: `true`,
    settings: `document.getElementById("grid-select").value = ${JSON.stringify(GRID)};`,
    // the setup QR is drawn on the same canvas as the data frames
    setupFrame: `document.getElementById("send-canvas").toDataURL("image/jpeg", 0.92)`,
    hookFrames: `
      const cv = document.getElementById("send-canvas");
      const c = cv.getContext("2d");
      const orig = c.drawImage;
      c.drawImage = function (...a) { orig.apply(this, a); window.__frames.push(cv.toDataURL("image/jpeg", 0.92)); };`,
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
      return t.toDataURL("image/jpeg", 0.92); })()`,
    // WebGL: copy the canvas right after render(), while its drawing buffer is valid
    hookFrames: `
      const cv = document.getElementById("canvas");
      const orig = CimbarSend.render;
      CimbarSend.render = function () { const r = orig(); window.__frames.push(cv.toDataURL("image/jpeg", 0.92)); return r; };`,
    framesWanted: async () => Math.ceil((FILE_SIZES[FILE] / 7500) * 2) + 10,
  },
};

async function launch(port, extraArgs) {
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=" + port,
      "--user-data-dir=" + path.join(TMP, "profile-" + port),
      "--window-size=1100,1200",
      "--enable-unsafe-swiftshader", // WebGL in headless Chrome (cimbar sender)
      "--no-first-run",
      "--no-default-browser-check",
      ...extraArgs,
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
      const page = list.find((t) => t.type === "page");
      if (page) return { proc, cdp: await connect(page.webSocketDebuggerUrl) };
    } catch (e) {}
    await sleep(200);
  }
  throw new Error("Chrome did not start");
}

function connect(wsUrl) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const waiting = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      }
    };
    const send = (method, params = {}) =>
      new Promise((res) => {
        const n = ++id;
        waiting.set(n, res);
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    const evaluate = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    const goto = async (url) => {
      await send("Page.navigate", { url });
      for (let i = 0; i < 100; i++) {
        await sleep(100);
        if ((await evaluate("document.readyState")) === "complete") return;
      }
    };
    ws.onopen = () => resolve({ send, evaluate, goto, close: () => ws.close() });
  });
}

async function waitFor(cdp, expr, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cdp.evaluate(expr)) return;
    await sleep(250);
  }
  let live = "";
  try {
    live = await cdp.evaluate(
      `Array.from(document.querySelectorAll("#diag-live dt")).map(d => d.textContent + ": " + d.nextElementSibling.textContent).join(" | ")`
    );
  } catch (e) {}
  throw new Error("Timed out waiting for " + what + (live ? "\n  live meter: " + live : ""));
}

(async () => {
  const S = SENDERS[METHOD];
  if (!S) throw new Error("Unknown method " + METHOD + " (have: " + Object.keys(SENDERS).join(", ") + ")");
  console.log("Method " + METHOD.toUpperCase() + " sender: " + FILE + ", " + FPS + " fps" + (METHOD === "a" ? ", grid " + GRID : ""));
  const snd = await launch(9333, []);
  let rcv = null;
  try {
    await snd.cdp.goto(BASE + "/send/" + METHOD);
    await waitFor(snd.cdp, S.ready, 30000, "sender page to load");
    await snd.cdp.evaluate(`
      document.getElementById("file-select").value = ${JSON.stringify(FILE)};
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
    // Fetch in batches: all frames at once can be a ~200 MB message, too big for CDP.
    const count = await snd.cdp.evaluate(`window.__frames.length`);
    const frames = [];
    for (let i = 0; i < count; i += 20) {
      frames.push(...(await snd.cdp.evaluate(`window.__frames.slice(${i}, ${i + 20})`)));
    }
    await sleep(500);
    const senderStats = await (await fetch(BASE + "/api/results/" + run)).json();
    const ss = senderStats.sender;
    console.log("  run " + run + ", recorded " + frames.length + " frames");
    console.log("  sender: shown " + ss.fps_shown + " fps (target " + ss.fps_target + "), build " + ss.build_ms_avg +
      " ms, late ticks " + ss.late_ticks);

    // Fake camera: setup QR for ~2 s, then the data frames.
    const jpeg = (d) => Buffer.from(d.split(",")[1], "base64");
    const parts = [];
    for (let i = 0; i < 60; i++) parts.push(jpeg(setupJpeg));
    for (const f of frames) parts.push(jpeg(f));
    const mjpeg = path.join(TMP, "camera.mjpeg");
    fs.writeFileSync(mjpeg, Buffer.concat(parts));

    console.log("Receiver: fake camera with " + parts.length + " frames, page " + RECEIVER_URL);
    rcv = await launch(9334, [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-video-capture=" + mjpeg,
    ]);
    await rcv.cdp.goto(RECEIVER_URL);
    await sleep(1500); // let the WASM / workers load
    await rcv.cdp.evaluate(`document.getElementById("start-btn").click()`);
    await waitFor(
      rcv.cdp,
      `!document.getElementById("status-complete").classList.contains("hidden") ||
       !document.getElementById("status-error").classList.contains("hidden")`,
      120000,
      "receiver to finish"
    );
    await sleep(1500); // let it post + fetch the sender's numbers
    const out = await rcv.cdp.evaluate(`({
      done: !document.getElementById("status-complete").classList.contains("hidden"),
      sha: (document.getElementById("complete-sha") || {}).textContent,
      err: document.getElementById("error-message").textContent,
      stats: Array.from(document.querySelectorAll("#diag-summary dt")).map(dt => dt.textContent + ": " + dt.nextElementSibling.textContent)
    })`);
    console.log(out.stats.map((s) => "  " + s).join("\n"));
    if (out.err) console.log("  ERROR: " + out.err);

    if (OLD_RECEIVER) {
      // The old receiver checks the manifest SHA-256 itself; "complete" means it passed.
      const ok = out.done && !out.err;
      console.log(ok ? "\nOLD RECEIVER PASS (it rebuilt the file from the new JS sender)" : "\nOLD RECEIVER FAIL");
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const both = await (await fetch(BASE + "/api/results/" + run)).json();
    const ok = out.sha === "PASS" && both.receiver && both.receiver.sha_ok === true && both.sender;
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
