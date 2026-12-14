/**
 * Method C sender page: several cimbar codes on screen at once.
 *
 * The file is cut into parts, one per code. Each code has its own worker with its own WASM
 * encoder (cimbar-send-worker.js) and its own encode id, so the receiver can tell the parts apart.
 * The workers send finished frames back as bitmaps. On each due tick we paint all codes together
 * on one canvas, so the grid counts as ONE frame shown. Pacing and meter are the same as A and B:
 * if any code is not ready when due, the whole tick is late.
 *
 * Before Start, one setup QR (run code, mode, layout, file, SHA-256, parts) is shown instead of
 * the codes; Start swaps them, as in method B.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const MODES = { B: 68, Bm: 67, Bu: 66 }; // upstream mode values
  const LAYOUT = { name: "1x2", cols: 2, rows: 1 };
  const CODES = LAYOUT.cols * LAYOUT.rows;
  const FIRST_ENCODE_ID = 110; // the id a fresh upstream sender uses; the receiver needs id % 8 to differ

  const fileSelect = $("file-select");
  const fpsInput = $("fps-input");
  const prepareBtn = $("prepare-btn");
  const prepareMsg = $("prepare-msg");
  const settingsBox = $("send-settings");
  const stage = $("send-stage");
  const setupCanvas = $("setup-canvas");
  const grid = $("grid-canvas");
  const ctx = grid.getContext("2d");
  const stateEl = $("send-state");
  const liveEl = $("send-live");
  const startBtn = $("start-btn");
  const stopBtn = $("stop-btn");

  let workers = [];
  let job = 0; // goes up on every Prepare, so late replies from an older one are ignored
  let codeW = 0, codeH = 0;
  let gap = 0; // white px between codes (gap setting x code width)
  let frames = []; // one ready bitmap per code
  let buildMs = 0; // slowest code of the frame being built
  let waiting = null; // { count, resolve, reject } while workers load or prepare
  let meter = null;
  let fps = 15;
  let size = "fit";
  let setupBytes = null;
  let showingSetup = false;
  let running = false;
  let nextDue = 0;
  // After Start, and after Fullscreen on / off while sending, the first frame stays up for
  // HOLD_MS (upstream main.js pauses the same way) so the phone camera can focus.
  const HOLD_MS = 1000;
  let hold = false;
  let holds = 0;
  let liveTimer = null;
  let wakeLock = null;

  for (const f of TestFiles.FILES) {
    fileSelect.add(new Option(f.name + " (" + Math.round(f.size / 1024) + " KB)", f.name));
  }
  fileSelect.value = "rand-256k.bin";
  OwnFile.attach(fileSelect);
  fpsInput.addEventListener("input", () => ($("fps-value").textContent = fpsInput.value));
  $("gap-input").addEventListener("input", () => ($("gap-value").textContent = $("gap-input").value));

  // ---- Workers ----

  function waitForAll(send) {
    return new Promise((resolve, reject) => {
      waiting = { count: CODES, resolve, reject };
      send();
    });
  }

  function fail(message) {
    if (waiting) {
      waiting.reject(new Error(message));
      waiting = null;
    } else {
      stopSending();
      stateEl.textContent = "Error: " + message;
    }
  }

  function onWorkerMessage(i, d) {
    if (d.job !== undefined && d.job !== job) {
      if (d.bitmap) d.bitmap.close();
      return;
    }
    if (d.type === "error") return fail("code " + (i + 1) + ": " + d.message);
    if (d.type === "frame") {
      frames[i] = d.bitmap;
      buildMs = Math.max(buildMs, d.ms);
      if (allReady()) meter.built(buildMs);
      return;
    }
    if (d.type === "prepared") {
      codeW = d.width;
      codeH = d.height;
    }
    if (waiting && --waiting.count === 0) { // "ready" or "prepared" from every worker
      waiting.resolve();
      waiting = null;
    }
  }

  function startWorkers() {
    return waitForAll(() => {
      for (let i = 0; i < CODES; i++) {
        const w = new Worker(CimbarBuilds.worker("/static/js/cimbar/cimbar-send-worker.js")); // same WASM build as the page
        w.onmessage = (e) => onWorkerMessage(i, e.data);
        w.onerror = (e) => fail("worker " + (i + 1) + ": " + (e.message || "could not load"));
        workers.push(w);
      }
    });
  }

  // Cut the file into one part per code (the first parts are 1 byte longer if it doesn't divide).
  function splitFile(bytes) {
    const out = [];
    let at = 0;
    for (let i = 0; i < CODES; i++) {
      const len = Math.ceil((bytes.length - at) / (CODES - i));
      out.push(bytes.slice(at, at + len));
      at += len;
    }
    return out;
  }

  const allReady = () => frames.length === CODES && frames.every(Boolean);

  function buildNext() {
    for (const b of frames) if (b) b.close();
    frames = new Array(CODES).fill(null);
    buildMs = 0;
    for (const w of workers) w.postMessage({ type: "build", job });
  }

  // ---- Drawing ----

  function paintGrid() {
    frames.forEach((b, i) => {
      const col = i % LAYOUT.cols, row = Math.floor(i / LAYOUT.cols);
      ctx.drawImage(b, col * (codeW + gap), row * (codeH + gap));
    });
  }

  // "fit" shrinks or grows the grid to the window; "sharp" shows 1 code pixel as 1 screen pixel.
  // Black page round the grid (as /send/b), the grid in the middle on whole screen pixels, with a
  // black margin of MARGIN on every side in "fit" (the white gap between the codes stays: the
  // receiver's divider finds it).
  const MARGIN = 0.05;
  function scaleCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const snap = (v) => Math.max(0, Math.floor(v * dpr) / dpr);
    const w = window.innerWidth;
    const h = window.innerHeight - document.querySelector(".send-bar").offsetHeight;
    const fit = Math.min(w / grid.width, h / grid.height) / (1 + 2 * MARGIN);
    const scale = size === "sharp" ? 1 / dpr : fit;
    grid.style.width = grid.width * scale + "px";
    grid.style.height = grid.height * scale + "px";
    grid.style.marginLeft = snap((w - grid.width * scale) / 2) + "px";
    grid.style.marginTop = snap((h - grid.height * scale) / 2) + "px";
    if (showingSetup) {
      const side = Math.floor(Math.min(w, h) / (1 + 2 * MARGIN));
      SetupQR.draw(setupCanvas, setupBytes, side);
      setupCanvas.style.marginLeft = snap((w - side) / 2) + "px";
      setupCanvas.style.marginTop = snap((h - side) / 2) + "px";
    }
    $("size-info").textContent =
      "shown at " + Math.round(scale * dpr * 100) + "%" + (scale > fit + 0.001 ? " (does not fit, press Fullscreen)" : "");
  }

  function showSetup(on) {
    showingSetup = on;
    setupCanvas.classList.toggle("hidden", !on);
    grid.classList.toggle("hidden", on);
    scaleCanvas();
  }

  // ---- Frame loop (same pacing as methods A and B) ----

  function tick(ts) {
    if (!running) return;
    requestAnimationFrame(tick);
    const interval = 1000 / fps;
    if (nextDue && ts < nextDue - 2) return; // 2 ms slack for timer jitter
    if (!allReady()) {
      meter.lateTick();
      return;
    }
    paintGrid();
    meter.frameShown(ts);
    nextDue = nextDue && ts - nextDue < interval ? nextDue + interval : ts + interval;
    if (hold) {
      // as upstream: keep this frame up for HOLD_MS, so the phone can focus on it
      nextDue = ts + HOLD_MS;
      hold = false;
      holds++;
    }
    buildNext();
  }

  function showLive() {
    const s = meter.stats();
    liveEl.textContent =
      "Frame " + meter.shown() + " · shown " + meter.liveFps().toFixed(1) + " fps (target " + fps + ")" +
      " · build " + s.build_ms_avg + " ms · late " + s.late_ticks;
  }

  // ---- Buttons ----

  function showStage(on) {
    stage.classList.toggle("hidden", !on);
    settingsBox.classList.toggle("hidden", on);
    document.body.classList.toggle("stage-on", on);
  }

  async function sha256Hex(bytes) {
    const h = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  prepareBtn.addEventListener("click", async () => {
    prepareBtn.disabled = true;
    prepareMsg.textContent = "Preparing…";
    try {
      const { name: fullName, bytes } = await OwnFile.read(fileSelect);
      const name = OwnFile.setupName(fullName);
      const mode = $("mode-select").value;
      const parts = splitFile(bytes);
      fps = parseInt(fpsInput.value, 10);
      size = $("size-select").value;
      job++;
      await waitForAll(() => {
        workers.forEach((w, i) =>
          w.postMessage({
            type: "prepare",
            job,
            modeVal: MODES[mode],
            name: name + "." + (i + 1) + "of" + CODES,
            bytes: parts[i],
            encodeId: FIRST_ENCODE_ID + i,
          })
        );
      });

      const gapPct = parseInt($("gap-input").value, 10);
      gap = Math.round((codeW * gapPct) / 100);
      grid.width = LAYOUT.cols * codeW + (LAYOUT.cols - 1) * gap;
      grid.height = LAYOUT.rows * codeH + (LAYOUT.rows - 1) * gap;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, grid.width, grid.height);

      const run = RunCode.make();
      setupBytes = SetupQR.make({
        run,
        method: "C",
        mode,
        mode_val: MODES[mode],
        grid: LAYOUT.name,
        file: name,
        size: bytes.length,
        sha256: await sha256Hex(bytes),
        parts: parts.map((p, i) => ({ id: FIRST_ENCODE_ID + i, size: p.length })),
      });
      meter = SendMeter.create({
        run,
        method: "C",
        settings: {
          hold_ms: HOLD_MS,
          get holds() {
            return holds;
          },
          file: OwnFile.label(fullName),
          file_size: bytes.length,
          mode,
          grid: LAYOUT.name,
          size,
          fps,
          gap_pct: gapPct,
          gap_px: gap,
          canvas: grid.width + "x" + grid.height,
          wasm: CimbarBuilds.build.name,
        },
      });
      buildNext(); // first frame of every code ready for the first paint
      $("run-code").textContent = run;
      stateEl.textContent = "Setup QR: scan it with the receiver, then press Start.";
      liveEl.textContent = name + " in " + CODES + " parts · mode " + mode + " · " + fps + " fps";
      startBtn.textContent = "Start";
      startBtn.classList.remove("hidden");
      stopBtn.classList.add("hidden");
      prepareMsg.textContent = "";
      showStage(true);
      showSetup(true);
    } catch (e) {
      prepareMsg.textContent = "Could not prepare: " + (e.message || e);
      showStage(false);
    } finally {
      prepareBtn.disabled = false;
    }
  });

  startBtn.addEventListener("click", async () => {
    if (running) return;
    running = true;
    nextDue = 0;
    hold = true;
    holds = 0;
    meter.start();
    showSetup(false);
    startBtn.classList.add("hidden");
    stopBtn.classList.remove("hidden");
    stateEl.textContent = "Sending…";
    liveTimer = setInterval(showLive, 500);
    requestAnimationFrame(tick);
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch (e) {
      wakeLock = null;
    }
  });

  function stopSending() {
    if (!running) return;
    running = false;
    meter.stop();
    clearInterval(liveTimer);
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
    const s = meter.stats();
    stateEl.textContent = "Stopped.";
    liveEl.textContent =
      s.frames_shown + " frames · shown " + s.fps_shown + " fps (target " + fps + ") · late " + s.late_ticks;
    stopBtn.classList.add("hidden");
    startBtn.textContent = "Resume";
    startBtn.classList.remove("hidden");
  }

  stopBtn.addEventListener("click", stopSending);

  $("back-btn").addEventListener("click", () => {
    stopSending();
    showStage(false);
    if (document.fullscreenElement) document.exitFullscreen();
  });

  $("fullscreen-btn").addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  document.addEventListener("fullscreenchange", () => {
    if (running) hold = true;
  });
  window.addEventListener("resize", () => {
    if (!stage.classList.contains("hidden")) scaleCanvas();
  });

  // ---- Load the WASM in every worker, then allow Prepare ----

  prepareBtn.disabled = true;
  prepareMsg.textContent = "Loading cimbar WASM…";
  startWorkers().then(
    () => {
      prepareBtn.disabled = false;
      prepareMsg.textContent = "";
    },
    (e) => (prepareMsg.textContent = "Could not load cimbar: " + e.message)
  );
})();
