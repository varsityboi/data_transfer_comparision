/**
 * Method A sender page: draws the QR grid on a <canvas>, fully in the browser.
 *
 * Flow:  pick settings -> "Show setup QR" (manifest, mask 2, with run code)
 *        -> receiver reads it -> Start -> data frames at the target fps -> Stop.
 *
 * The next frame is built into a hidden "back" canvas right after the current one is
 * shown, so a tick only has to copy it. If it is not ready when due, the tick is
 * counted as late and the old frame stays up.
 *
 * Layout = the old project's sender (encoder.py render_frame + .qr-frame img CSS):
 * the frame is CELL_BORDER + g x CELL_PX + gaps of CELL_GAP px, each QR with its 4-module
 * quiet zone stretched (nearest neighbour) to CELL_PX; shown at min(92vmin, 900px).
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const fileSelect = $("file-select");
  const gridSelect = $("grid-select");
  const fpsInput = $("fps-input");
  const fpsValue = $("fps-value");
  const prepareBtn = $("prepare-btn");
  const prepareMsg = $("prepare-msg");
  const settingsBox = $("send-settings");
  const stage = $("send-stage");
  const canvas = $("send-canvas");
  const ctx = canvas.getContext("2d");
  const runCodeEl = $("run-code");
  const stateEl = $("send-state");
  const liveEl = $("send-live");
  const startBtn = $("start-btn");
  const stopBtn = $("stop-btn");
  const fullscreenBtn = $("fullscreen-btn");
  const backBtn = $("back-btn");

  const back = document.createElement("canvas"); // next frame is built here
  const backCtx = back.getContext("2d");
  const modCanvas = document.createElement("canvas"); // one QR + quiet zone, 1 px per module
  const modCtx = modCanvas.getContext("2d");

  const SYMBOL_MASK = QRProtocol.frameMask(QRProtocol.TYPE_SYMBOL);
  const MANIFEST_MASK = QRProtocol.frameMask(QRProtocol.TYPE_MANIFEST);
  const QUIET = 4; // quiet-zone modules around each QR
  // From the old encoder.py: pixels per QR cell, gap between cells, outer border.
  const CELL_PX = 520;
  const CELL_GAP = 14;
  const CELL_BORDER = 36;

  let t = null; // prepared transfer
  let meter = null;
  let run = null;
  let fps = 15;
  let running = false;
  let started = false; // Start pressed at least once
  let frameNo = 1; // next data frame to show (frame 0 = setup QR)
  let nextReady = false;
  let nextDue = 0;
  let liveTimer = null;
  let wakeLock = null;

  for (const f of TestFiles.FILES) {
    const o = document.createElement("option");
    o.value = f.name;
    o.textContent = f.name + " (" + Math.round(f.size / 1024) + " KB)";
    fileSelect.appendChild(o);
  }
  fileSelect.value = "rand-256k.bin";
  OwnFile.attach(fileSelect);
  fpsInput.addEventListener("input", () => (fpsValue.textContent = fpsInput.value));

  async function sha256Hex(bytes) {
    const h = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ---- Drawing ----

  // Same size as the old sender's PNG frame; the browser scales it to min(92vmin, 900px).
  function sizeCanvas() {
    const g = t.gridDim;
    const px = CELL_BORDER * 2 + g * CELL_PX + (g - 1) * CELL_GAP;
    canvas.width = canvas.height = px;
    back.width = back.height = px;
    canvas.style.width = canvas.style.height = "min(92vmin, 900px)";
  }

  // One QR with its quiet zone, stretched to size px at (x, y), like the old PIL NEAREST resize.
  function drawQR(c, m, x, y, size) {
    putModules(m);
    const total = m.size + 2 * QUIET;
    c.drawImage(modCanvas, 0, 0, total, total, x, y, size, size);
  }

  // Draw a g x g grid of QR codes (list of { size, dark }), as the old render_frame.
  function drawGrid(c, mods, g) {
    const side = c.canvas.width;
    c.fillStyle = "#fff";
    c.fillRect(0, 0, side, side);
    c.imageSmoothingEnabled = false;
    for (let i = 0; i < mods.length; i++) {
      const row = Math.floor(i / g);
      const col = i % g;
      drawQR(c, mods[i], CELL_BORDER + col * (CELL_PX + CELL_GAP), CELL_BORDER + row * (CELL_PX + CELL_GAP), CELL_PX);
    }
  }

  // QR modules plus a white quiet zone, 1 px per module.
  function putModules(m) {
    const total = m.size + 2 * QUIET;
    if (modCanvas.width !== total) modCanvas.width = modCanvas.height = total;
    const img = modCtx.createImageData(total, total);
    img.data.fill(255);
    const d = img.data;
    for (let i = 0; i < m.dark.length; i++) {
      if (!m.dark[i]) continue;
      const p = ((Math.floor(i / m.size) + QUIET) * total + (i % m.size) + QUIET) * 4;
      d[p] = d[p + 1] = d[p + 2] = 0;
    }
    modCtx.putImageData(img, 0, 0);
  }

  // The setup (manifest) QR fills the frame inside the border, as the old _full_manifest_png.
  function drawSetup() {
    const mod = QREncode.qrModules(QREncode.manifestFrame(t), MANIFEST_MASK);
    const side = canvas.width;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, side, side);
    ctx.imageSmoothingEnabled = false;
    drawQR(ctx, mod, CELL_BORDER, CELL_BORDER, side - 2 * CELL_BORDER);
  }

  function buildFrame(c, n) {
    const mods = QREncode.frameSeeds(t, n).map((seed) =>
      QREncode.qrModules(QREncode.symbolFrame(t, seed), SYMBOL_MASK)
    );
    drawGrid(c, mods, t.gridDim);
  }

  function buildNext() {
    const t0 = performance.now();
    buildFrame(backCtx, frameNo);
    meter.built(performance.now() - t0);
    nextReady = true;
  }

  // ---- Loop ----

  function tick(ts) {
    if (!running) return;
    requestAnimationFrame(tick);
    const interval = 1000 / fps;
    if (nextDue && ts < nextDue - 2) return; // 2 ms slack for timer jitter
    if (!nextReady) {
      meter.lateTick();
      return;
    }
    ctx.drawImage(back, 0, 0);
    meter.frameShown(ts);
    frameNo++;
    nextReady = false;
    // Keep the average on target; if we fell far behind, restart the schedule.
    nextDue = nextDue && ts - nextDue < interval ? nextDue + interval : ts + interval;
    setTimeout(buildNext, 0);
  }

  function showLive() {
    const s = meter.stats();
    liveEl.textContent =
      "Frame " + (frameNo - 1) + " · shown " + meter.liveFps().toFixed(1) + " fps (target " + fps + ")" +
      " · build " + s.build_ms_avg + " ms · late " + s.late_ticks;
  }

  // ---- Buttons ----

  prepareBtn.addEventListener("click", async () => {
    prepareBtn.disabled = true;
    prepareMsg.textContent = "Preparing…";
    try {
      const { name, bytes } = await OwnFile.read(fileSelect);
      const gridDim = parseInt(gridSelect.value, 10);
      fps = parseInt(fpsInput.value, 10);
      run = RunCode.make();
      const sid = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
      t = await QREncode.prepareTransfer(bytes, {
        filename: OwnFile.setupName(name),
        mimeType: "application/octet-stream",
        sessionId: sid,
        gridDim,
        // file_sha256: the original file's hash (the manifest's sha256 is of the gzipped data),
        // so the receiver can check an own file too
        extras: { run, method: "A", grid_dim: gridDim, file_sha256: await sha256Hex(bytes) },
        gzip: (b) => fflate.gzipSync(b, { level: 6 }),
        sha256Hex,
      });

      settingsBox.classList.add("hidden");
      stage.classList.remove("hidden");
      document.body.classList.add("stage-on");
      sizeCanvas();
      meter = SendMeter.create({
        run,
        method: "A",
        settings: {
          file: OwnFile.label(name),
          file_size: bytes.length,
          grid: gridDim + "x" + gridDim,
          fps,
          blocks: t.k,
          compressed: t.manifest.compressed,
          canvas: canvas.width + "x" + canvas.height,
        },
      });
      runCodeEl.textContent = run;
      frameNo = 1;
      started = false;
      nextReady = false;
      drawSetup();
      buildNext();
      stateEl.textContent = "Setup QR: scan it with the receiver, then press Start.";
      liveEl.textContent = name + " · " + t.k + " blocks · " + gridDim + "×" + gridDim + " · " + fps + " fps";
      startBtn.textContent = "Start";
      startBtn.classList.remove("hidden");
      stopBtn.classList.add("hidden");
      prepareMsg.textContent = "";
    } catch (e) {
      prepareMsg.textContent = "Could not prepare: " + (e.message || e);
    } finally {
      prepareBtn.disabled = false;
    }
  });

  startBtn.addEventListener("click", async () => {
    if (running) return;
    running = true;
    started = true;
    nextDue = 0;
    meter.start();
    startBtn.classList.add("hidden");
    stopBtn.classList.remove("hidden");
    stateEl.textContent = "Sending…";
    liveTimer = setInterval(showLive, 500);
    try {
      wakeLock = await navigator.wakeLock.request("screen");
    } catch (e) {
      wakeLock = null;
    }
    requestAnimationFrame(tick);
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

  backBtn.addEventListener("click", () => {
    stopSending();
    stage.classList.add("hidden");
    document.body.classList.remove("stage-on");
    settingsBox.classList.remove("hidden");
    if (document.fullscreenElement) document.exitFullscreen();
  });

  fullscreenBtn.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  // No resize handler: the canvas has a fixed size and CSS scales it, as the old <img>.
})();
