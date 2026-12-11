/**
 * Small helpers to drive headless Google Chrome over the DevTools protocol (CDP).
 * Used by tests/e2e.js and tests/faithful_b.js. Needs Node 22+ (built-in WebSocket).
 */
const { spawn } = require("child_process");
const path = require("path");

const CHROME = process.env.CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start Chrome with its own profile folder inside tmpDir; returns { proc, cdp }.
async function launch(port, tmpDir, extraArgs = []) {
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=" + port,
      "--user-data-dir=" + path.join(tmpDir, "profile-" + port),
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

// Poll a JS expression in the page until it is true. On timeout, show our live meter if the page has one.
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

// Read a big array from the page in small batches (one huge CDP message can fail).
async function fetchArray(cdp, expr, batch = 20) {
  const count = await cdp.evaluate(`${expr}.length`);
  const out = [];
  for (let i = 0; i < count; i += batch) out.push(...(await cdp.evaluate(`${expr}.slice(${i}, ${i + batch})`)));
  return out;
}

// Join JPEG data URLs into one MJPEG file for Chrome's fake camera.
function dataUrlsToMjpeg(dataUrls) {
  return Buffer.concat(dataUrls.map((d) => Buffer.from(d.split(",")[1], "base64")));
}

function fakeCameraArgs(mjpegPath) {
  return [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--use-file-for-fake-video-capture=" + mjpegPath,
  ];
}

module.exports = { CHROME, sleep, launch, connect, waitFor, fetchArray, dataUrlsToMjpeg, fakeCameraArgs };
