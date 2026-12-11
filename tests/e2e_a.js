/**
 * End-to-end test of method A without a phone.
 *
 * 1. Headless Chrome opens the real sender page (/send/a), shows the setup QR,
 *    presses Start, and records every frame painted on the canvas (as JPEG).
 * 2. The frames (setup QR first, then data) are joined into an MJPEG file.
 * 3. A second headless Chrome opens the real receiver page (/receive/a) with that
 *    file as a fake camera, and we wait for "Transfer complete" + the SHA-256 result.
 *
 * Needs: Flask running on 127.0.0.1:5000, Google Chrome, Node 22+ (built-in WebSocket).
 * Run:   node tests\e2e_a.js [file] [grid] [fps]
 *        node tests\e2e_a.js rand-64k.bin 3 15
 * Note: a fake camera plays frames back cleanly, so this checks the code path, not real speed.
 *
 * Old-receiver check (protocol v3 compatibility): run the OLD project's app on port 5001,
 * then:  $env:RECEIVER_URL = "http://127.0.0.1:5001/receive"; node tests\e2e_a.js
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE = "http://127.0.0.1:5000";
const CHROME =
  process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const FILE = process.argv[2] || "rand-64k.bin";
const GRID = process.argv[3] || "3";
const FPS = process.argv[4] || "15";
const RECEIVER_URL = process.env.RECEIVER_URL || BASE + "/receive/a";
const OLD_RECEIVER = !!process.env.RECEIVER_URL;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-a-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(port, extraArgs) {
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=" + port,
      "--user-data-dir=" + path.join(TMP, "profile-" + port),
      "--window-size=1100,1200",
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
  throw new Error("Timed out waiting for " + what);
}

(async () => {
  console.log("Sender: " + FILE + ", grid " + GRID + ", " + FPS + " fps");
  const snd = await launch(9333, []);
  let rcv = null;
  try {
    await snd.cdp.goto(BASE + "/send/a");
    await snd.cdp.evaluate(`
      document.getElementById("file-select").value = ${JSON.stringify(FILE)};
      document.getElementById("grid-select").value = ${JSON.stringify(GRID)};
      document.getElementById("fps-input").value = ${JSON.stringify(FPS)};
      document.getElementById("prepare-btn").click();`);
    await waitFor(snd.cdp, `!document.getElementById("send-stage").classList.contains("hidden")`, 15000, "setup QR");
    const run = await snd.cdp.evaluate(`document.getElementById("run-code").textContent`);
    const setupJpeg = await snd.cdp.evaluate(`document.getElementById("send-canvas").toDataURL("image/jpeg", 0.92)`);

    // Record every frame the page paints: hook the visible canvas's drawImage.
    await snd.cdp.evaluate(`
      window.__frames = [];
      const cv = document.getElementById("send-canvas");
      const c = cv.getContext("2d");
      const orig = c.drawImage;
      c.drawImage = function (...a) { orig.apply(this, a); window.__frames.push(cv.toDataURL("image/jpeg", 0.92)); };
      document.getElementById("start-btn").click();`);
    const blocks = await snd.cdp.evaluate(`document.getElementById("send-live").textContent`);
    const k = parseInt(/(\d+) blocks/.exec(blocks) ? /(\d+) blocks/.exec(blocks)[1] : "300", 10);
    const want = Math.ceil((k * 1.6) / (parseInt(GRID, 10) ** 2)) + 10;
    await waitFor(snd.cdp, `window.__frames.length >= ${want}`, 120000, want + " frames");
    await snd.cdp.evaluate(`document.getElementById("stop-btn").click()`);
    const frames = await snd.cdp.evaluate(`window.__frames`);
    await sleep(500);
    const senderStats = await (await fetch(BASE + "/api/results/" + run)).json();
    console.log("  run " + run + ", " + k + " blocks, recorded " + frames.length + " frames");
    console.log("  sender: shown " + senderStats.sender.fps_shown + " fps (target " + senderStats.sender.fps_target +
      "), build " + senderStats.sender.build_ms_avg + " ms, late ticks " + senderStats.sender.late_ticks);

    // Fake camera: setup QR for ~2 s, then the data frames.
    const jpeg = (d) => Buffer.from(d.split(",")[1], "base64");
    const parts = [];
    for (let i = 0; i < 60; i++) parts.push(jpeg(setupJpeg));
    for (const f of frames) parts.push(jpeg(f));
    const mjpeg = path.join(TMP, "camera.mjpeg");
    fs.writeFileSync(mjpeg, Buffer.concat(parts));

    console.log("Receiver: fake camera with " + parts.length + " frames");
    rcv = await launch(9334, [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-video-capture=" + mjpeg,
    ]);
    await rcv.cdp.goto(RECEIVER_URL);
    console.log("  page: " + RECEIVER_URL);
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
      console.log(out.done && !out.err ? "\nOLD RECEIVER PASS (it rebuilt the file from the new JS sender)" : "\nOLD RECEIVER FAIL");
      process.exitCode = out.done && !out.err ? 0 : 1;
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
  console.error(e);
  process.exit(1);
});
