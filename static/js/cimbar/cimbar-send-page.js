/**
 * Method B and D sender page: one cimbar code, drawn by the libcimbar WASM (WebGL) on a <canvas>.
 * B = normal cimbar (mode 68). D = cimbar with more colours / shapes, from our own libcimbar
 * build: D1 = mode 69 = mode B's layout with 8 colours (4 shape bits + 3 colour bits per tile,
 * against 4 + 2 in mode B).
 *
 * Each due tick: CimbarSend.render() puts the prepared frame on screen, the sender meter
 * counts it, then CimbarSend.nextFrame() encodes the next frame in a setTimeout, the same
 * pacing as method A. If it is not ready when due, the tick is counted as late.
 *
 * Before Start, a setup QR (run code, method, mode, file, size, SHA-256) is shown on a
 * separate 2d canvas and the cimbar canvas is hidden; Start swaps them.
 *
 * window.Module (canvas + onRuntimeInitialized) is set in the template before the WASM loads.
 */
var CimbarSendPage = (function () {
  const $ = (id) => document.getElementById(id);
  const MODES = { B: 68, D1: 69 }; // upstream: Bu=66, Bm=67, B=68. Ours: D1=69
  const METHOD = location.pathname.split("/").pop().toUpperCase() === "D" ? "D" : "B";

  const fileSelect = $("file-select");
  const fpsInput = $("fps-input");
  const fpsValue = $("fps-value");
  const prepareBtn = $("prepare-btn");
  const prepareMsg = $("prepare-msg");
  const settingsBox = $("send-settings");
  const stage = $("send-stage");
  const canvas = $("canvas");
  const setupCanvas = $("setup-canvas");
  const runCodeEl = $("run-code");
  const stateEl = $("send-state");
  const liveEl = $("send-live");
  const startBtn = $("start-btn");
  const stopBtn = $("stop-btn");
  const fullscreenBtn = $("fullscreen-btn");
  const backBtn = $("back-btn");

  let wasmReady = false;
  let windowReady = false;
  let aspect = 1;
  let meter = null;
  let run = null;
  let fps = 15;
  let mode = METHOD === "D" ? "D1" : "B";
  let running = false;
  let nextReady = false;
  let nextDue = 0;
  let liveTimer = null;
  let wakeLock = null;
  let setupBytes = null;
  let showingSetup = false;
  let shownPct = 0; // code size on screen, % of its real pixel size (100 = 1:1)
  let meterSettings = null; // the sender meter's settings: shown_pct = smallest size while sending
  const sizeInfo = $("size-info");

  for (const f of TestFiles.FILES) {
    const o = document.createElement("option");
    o.value = f.name;
    o.textContent = f.name + " (" + Math.round(f.size / 1024) + " KB)";
    fileSelect.appendChild(o);
  }
  fileSelect.value = "rand-256k.bin";
  fpsInput.addEventListener("input", () => (fpsValue.textContent = fpsInput.value));
  prepareBtn.disabled = true;
  prepareMsg.textContent = "Loading cimbar WASM…";

  // Fit the canvas (drawing size set by the WASM) into the window, keeping its aspect ratio.
  // Same idea as upstream main.js scaleCanvas, without rotation (laptop screens are landscape).
  // In Fullscreen the bar moves to the right side and the code is shown at exactly
  // 1 canvas px = 1 screen px (CSS size = canvas size / devicePixelRatio), top-left at 0,0.
  // A code shown smaller than that loses detail (each tile is less than 8 screen px), so warn.
  function scaleCanvas() {
    const bar = document.querySelector(".send-bar");
    const full = !!document.fullscreenElement;
    document.body.classList.toggle("send-full", full);
    const dpr = window.devicePixelRatio || 1;
    const availW = full ? window.innerWidth - bar.offsetWidth : window.innerWidth - 8;
    const availH = full ? window.innerHeight : window.innerHeight - bar.offsetHeight - 8;
    let w = availW, h = availH;
    if (w / h > aspect) w = Math.floor(h * aspect);
    else h = Math.floor(w / aspect);
    const realW = canvas.width / dpr, realH = canvas.height / dpr; // CSS px for 1:1
    const oneToOne = full && realW <= availW && realH <= availH;
    canvas.style.width = (oneToOne ? realW : w) + "px";
    canvas.style.height = (oneToOne ? realH : h) + "px";
    if (showingSetup) SetupQR.draw(setupCanvas, setupBytes, Math.min(w, h));

    shownPct = Math.round(((oneToOne ? realW : w) * dpr * 100) / canvas.width);
    if (running && meterSettings) meterSettings.shown_pct = Math.min(meterSettings.shown_pct || 999, shownPct);
    sizeInfo.classList.toggle("bad", shownPct < 100);
    if (shownPct === 100) sizeInfo.textContent = "code shown 1:1 ✓";
    else if (shownPct > 100) sizeInfo.textContent = "code shown at " + shownPct + "%";
    else if (!full) sizeInfo.textContent = "⚠ code shown at " + shownPct + "% (blurred): press Fullscreen";
    else sizeInfo.textContent = "⚠ code shown at " + shownPct + "%: screen too small for 1:1, lower Windows scaling or browser zoom";
  }

  function showSetup(on) {
    showingSetup = on;
    setupCanvas.classList.toggle("hidden", !on);
    canvas.classList.toggle("hidden", on);
    if (on) scaleCanvas();
  }

  async function sha256Hex(bytes) {
    const h = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function buildNext() {
    const t0 = performance.now();
    CimbarSend.nextFrame(false); // upstream default: color balance off
    meter.built(performance.now() - t0);
    nextReady = true;
  }

  function tick(ts) {
    if (!running) return;
    requestAnimationFrame(tick);
    const interval = 1000 / fps;
    if (nextDue && ts < nextDue - 2) return; // 2 ms slack for timer jitter
    if (!nextReady) {
      meter.lateTick();
      return;
    }
    CimbarSend.render();
    meter.frameShown(ts);
    nextReady = false;
    nextDue = nextDue && ts - nextDue < interval ? nextDue + interval : ts + interval;
    setTimeout(buildNext, 0);
  }

  function showLive() {
    const s = meter.stats();
    liveEl.textContent =
      "Frame " + meter.shown() + " · shown " + meter.liveFps().toFixed(1) + " fps (target " + fps + ")" +
      " · build " + s.build_ms_avg + " ms · late " + s.late_ticks;
  }

  prepareBtn.addEventListener("click", async () => {
    if (!wasmReady) return;
    prepareBtn.disabled = true;
    try {
      const name = fileSelect.value;
      const bytes = TestFiles.generate(name);
      fps = parseInt(fpsInput.value, 10);
      if ($("mode-select")) mode = $("mode-select").value;
      run = RunCode.make();
      setupBytes = SetupQR.make({
        run,
        method: METHOD,
        mode,
        mode_val: MODES[mode],
        grid: "1x1",
        file: name,
        size: bytes.length,
        sha256: await sha256Hex(bytes),
      });

      settingsBox.classList.add("hidden");
      stage.classList.remove("hidden");
      document.body.classList.add("stage-on");

      if (!windowReady) {
        if (CimbarSend.init_window() < 0) throw new Error("WebGL window failed");
        windowReady = true;
      }
      aspect = CimbarSend.setMode(MODES[mode]);
      const res = CimbarSend.importBytes(name, bytes);
      if (res !== 0) throw new Error("cimbar encode failed (" + res + ")");
      scaleCanvas();

      meterSettings = {
        file: name,
        file_size: bytes.length,
        mode,
        grid: "1x1",
        fps,
        canvas: canvas.width + "x" + canvas.height,
        wasm: CimbarBuilds.build.name,
        dpr: window.devicePixelRatio || 1,
      };
      meter = SendMeter.create({ run, method: METHOD, settings: meterSettings });
      nextReady = false;
      buildNext(); // first frame ready for the first render()
      runCodeEl.textContent = run;
      showSetup(true);
      stateEl.textContent = "Setup QR: scan it with the receiver, then press Start.";
      liveEl.textContent = name + " · mode " + mode + " · " + fps + " fps";
      startBtn.textContent = "Start";
      startBtn.classList.remove("hidden");
      stopBtn.classList.add("hidden");
      prepareMsg.textContent = "";
    } catch (e) {
      prepareMsg.textContent = "Could not prepare: " + (e.message || e);
      settingsBox.classList.remove("hidden");
      stage.classList.add("hidden");
      document.body.classList.remove("stage-on");
    } finally {
      prepareBtn.disabled = false;
    }
  });

  startBtn.addEventListener("click", async () => {
    if (running) return;
    running = true;
    nextDue = 0;
    meterSettings.shown_pct = shownPct;
    meter.start();
    showSetup(false);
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

  window.addEventListener("resize", () => {
    if (!stage.classList.contains("hidden")) scaleCanvas();
  });
  document.addEventListener("fullscreenchange", () => {
    if (!stage.classList.contains("hidden")) scaleCanvas();
  });

  return {
    // called from Module.onRuntimeInitialized (see send_b.html)
    ready: function () {
      wasmReady = true;
      prepareBtn.disabled = false;
      prepareMsg.textContent = "";
    },
    webglMissing: function () {
      prepareMsg.textContent = "WebGL is not available in this browser; cimbar needs it.";
    },
  };
})();
