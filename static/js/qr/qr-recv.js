/**
 * Method A receiver. Based on the old project's receive.js (same worker pool, ZXing
 * decode, protocol v3 + fountain decoder, SHA-256 check, gunzip), changed to:
 *  - use the shared Camera (1080p @ 30 fps for every method) and Meter
 *  - require the setup QR (v3 manifest with run code) before data counts
 *  - post results under the run code and show the sender's real fps
 * The main-thread fallback was dropped: it needs Web Workers + OffscreenCanvas
 * (any current Chrome / Safari has both).
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const video = $("camera");
  const cameraWrapper = document.querySelector(".camera-wrapper");
  const overlay = $("camera-overlay");
  const overlayText = $("overlay-text");
  const placeholder = $("camera-placeholder");
  const startBtn = $("start-btn");
  const stopBtn = $("stop-btn");
  const zoomSelect = $("zoom-select");
  const camFps = $("cam-fps-select"); // camera fps asked for: 15 (like upstream) or 30
  const camPick = $("cam-pick-select"); // facingMode "environment" (like upstream) or probe every camera
  const downloadBtn = $("download-btn");
  const resetBtn = $("reset-btn");
  const retryBtn = $("retry-btn");
  const statusIdle = $("status-idle");
  const statusActive = $("status-active");
  const statusComplete = $("status-complete");
  const statusError = $("status-error");
  const recvFilename = $("recv-filename");
  const recvProgressText = $("recv-progress-text");
  const recvProgressFill = $("recv-progress-fill");
  const recvStatusMsg = $("recv-status-msg");
  const completeFilename = $("complete-filename");
  const completeTime = $("complete-time");
  const completeSpeed = $("complete-speed");
  const completeSha = $("complete-sha");
  const errorMessage = $("error-message");
  const diagLive = $("diag-live");
  const diagSummary = $("diag-summary");
  const copyStatsBtn = $("copy-stats-btn");

  const useWorkers =
    typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function";
  const POOL_SIZE = 2; // one ZXing decode returns every QR in the frame, so 2 is plenty
  const MAX_FRAME_DIM = 1600; // cap the long edge to keep decode fast (as in the old receiver)

  let stream = null;
  let rvfcHandle = null;
  let animFrame = null;
  let pool = [];
  let jobId = 0;
  let liveTimer = null;

  // Transfer state
  let meter = null;
  let sessionId = null;
  let manifest = null;
  let decoder = null;
  let completedBlob = null;
  let finalizing = false;
  let diag = null;

  function newDiag() {
    return { qrs: 0, qrsMax: 0, invalid: 0, beforeSetup: 0, decodeMs: 0, thorough: 0 };
  }

  function showSection(section) {
    [statusIdle, statusActive, statusComplete, statusError].forEach((el) => el.classList.add("hidden"));
    section.classList.remove("hidden");
  }

  function resetState() {
    meter = Meter.create({ method: "A" });
    sessionId = null;
    manifest = null;
    decoder = null;
    completedBlob = null;
    finalizing = false;
    diag = newDiag();
    diagLive.textContent = "";
    diagSummary.textContent = "";
    recvFilename.textContent = "—";
    recvProgressFill.style.width = "0%";
    recvProgressText.textContent = "—";
    showSection(statusIdle);
  }

  // Reuses the <dt>/<dd> nodes when the row count is unchanged (from the old receiver).
  function renderPairs(dl, pairs) {
    if (dl.children.length !== pairs.length * 2) {
      dl.textContent = "";
      for (let i = 0; i < pairs.length; i++) {
        dl.appendChild(document.createElement("dt"));
        dl.appendChild(document.createElement("dd"));
      }
    }
    pairs.forEach(([label, value], i) => {
      dl.children[i * 2].textContent = label;
      dl.children[i * 2 + 1].textContent = value;
    });
  }

  function updateExtras() {
    const frames = meter.state.decoded || 1;
    meter.extra("QRs per frame", (diag.qrs / frames).toFixed(1) + " avg · " + diag.qrsMax + " max");
    meter.extra("Decode time", (diag.decodeMs / frames).toFixed(1) + " ms avg · thorough pass " + diag.thorough);
    meter.extra("Invalid QRs", String(diag.invalid));
    meter.extra("Symbols before setup", String(diag.beforeSetup));
    meter.extra("Decoder", POOL_SIZE + " ZXing workers · protocol v3");
    if (manifest) meter.extra("Grid", manifest.grid_dim ? manifest.grid_dim + "×" + manifest.grid_dim : "?");
  }

  function renderLive() {
    updateExtras();
    renderPairs(diagLive, meter.live());
  }

  // ---- Worker pool ----

  function initPool() {
    if (pool.length) return;
    for (let i = 0; i < POOL_SIZE; i++) {
      const w = new Worker("/static/js/qr/qr-worker.js");
      const entry = { worker: w, busy: false };
      w.onmessage = (e) => {
        entry.busy = false;
        const d = e.data || {};
        handleResults(d.list || [], d.masks || [], d.ms || 0, !!d.thorough);
      };
      w.onerror = () => {
        entry.busy = false;
      };
      pool.push(entry);
    }
  }

  function freeWorker() {
    for (const e of pool) if (!e.busy) return e;
    return null;
  }

  async function dispatch() {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;
    const entry = freeWorker();
    if (!entry) return; // all workers busy: skip this camera frame
    entry.busy = true;
    const scale = Math.min(1, MAX_FRAME_DIM / Math.max(vw, vh));
    try {
      const bitmap = await createImageBitmap(video, 0, 0, vw, vh, {
        resizeWidth: Math.max(1, Math.round(vw * scale)),
        resizeHeight: Math.max(1, Math.round(vh * scale)),
        resizeQuality: "medium",
      });
      entry.worker.postMessage({ id: jobId++, bitmap }, [bitmap]);
    } catch (e) {
      entry.busy = false;
    }
  }

  // ---- Frame scheduling ----

  const supportsRVFC = typeof video.requestVideoFrameCallback === "function";

  function tick() {
    if (!stream) return;
    meter.cameraFrame();
    try {
      if (video.readyState === video.HAVE_ENOUGH_DATA) dispatch();
    } catch (e) {
      /* never let the loop die */
    }
    schedule();
  }

  function schedule() {
    if (!stream) return;
    if (supportsRVFC) rvfcHandle = video.requestVideoFrameCallback(tick);
    else animFrame = requestAnimationFrame(tick);
  }

  // ---- Decode results ----

  // All QRs from one camera frame: count them, feed the decoder, tell the meter once.
  function handleResults(list, masks, ms, thorough) {
    if (finalizing || !meter) return;
    diag.qrs += list.length;
    diag.decodeMs += ms;
    if (thorough) diag.thorough++;
    if (list.length > diag.qrsMax) diag.qrsMax = list.length;
    let units = 0;
    let useful = 0;
    let bytes = 0;
    const invalidBefore = diag.invalid;
    for (let i = 0; i < list.length; i++) {
      const r = handleQR(list[i], masks[i]);
      if (r) {
        units++;
        bytes += r.bytes;
        if (r.useful) useful++;
      }
    }
    // scan-mode border: data QRs read / QRs seen but not valid / no QR at all
    // (a frame with only the setup QR says nothing)
    if (units > 0) meter.look("data");
    else if (diag.invalid > invalidBefore) meter.look("found");
    else if (list.length === 0) meter.look("none");
    meter.frame({ units, useful, bytes });
    if (decoder) meter.progress(decoder.solvedCount / decoder.k);
    if (decoder && decoder.done) finalizeTransfer();
  }

  // One QR. Returns { useful, bytes } for a valid data symbol, else null.
  function handleQR(bytes, mask) {
    const decoded = QRProtocol.decodeFrame(bytes, mask);
    if (!decoded || (sessionId !== null && decoded.sessionId !== sessionId)) {
      diag.invalid++;
      return null;
    }
    if (decoded.type === QRProtocol.TYPE_MANIFEST) {
      if (!manifest) onSetup(decoded);
      return null;
    }
    if (!decoder) {
      diag.beforeSetup++; // data before the setup QR does not count
      return null;
    }
    const isNew = !decoder.seen.has(decoded.seed);
    decoder.addSymbol(decoded.seed, decoded.payload);
    return { useful: isNew, bytes: decoded.payload.length };
  }

  function onSetup(decoded) {
    try {
      manifest = QRProtocol.parseManifest(decoded.manifestJson);
    } catch (e) {
      manifest = null;
      return;
    }
    sessionId = decoded.sessionId;
    decoder = new Fountain.Decoder(manifest.num_blocks, manifest.block_size);
    const known = TestFiles.find(manifest.filename);
    meter.setup({
      run: manifest.run || null,
      filename: manifest.filename,
      fileSize: manifest.original_size,
      wireSize: manifest.data_size,
      unitsNeeded: manifest.num_blocks,
      unitName: "symbols",
      // Known test file: check against its fixed hash. Otherwise the manifest hash
      // (which is of the sent data, so only valid when it was not gzipped).
      expectedSha: known ? known.sha256 : manifest.file_sha256 || (manifest.compressed ? null : manifest.sha256),
    });
    recvFilename.textContent = manifest.filename + (manifest.run ? " · run " + manifest.run : "");
    recvStatusMsg.textContent = "Setup read ✓ Now press Start on the sender.";
    overlayText.textContent = "Setup read ✓ press Start on the sender";
    recvProgressText.textContent = "0 / " + manifest.num_blocks + " blocks";
  }

  function updateProgress() {
    if (!decoder) return;
    const pct = (decoder.solvedCount / decoder.k) * 100;
    recvProgressFill.style.width = pct.toFixed(1) + "%";
    recvProgressText.textContent = decoder.solvedCount + " / " + decoder.k + " blocks";
    if (decoder.solvedCount > 0 && meter.state.t0) {
      recvStatusMsg.textContent = "Receiving… any frames help.";
      overlayText.textContent = "Receiving…";
    }
  }

  async function finalizeTransfer() {
    if (finalizing) return;
    finalizing = true;
    updateProgress();
    recvStatusMsg.textContent = "Checking file…";
    try {
      let blob = decoder.result();
      if (manifest.data_size && blob.length > manifest.data_size) blob = blob.subarray(0, manifest.data_size);
      const fileBytes = await QRProtocol.decompressIfNeeded(blob, manifest);
      const ok = await meter.finish(fileBytes); // clock stops here
      stopCamera();
      completedBlob = new Blob([fileBytes], { type: manifest.mime_type });
      const r = meter.result();
      completeFilename.textContent = manifest.filename + " (" + Meter.formatSize(fileBytes.length) + ")";
      completeTime.textContent = r.seconds.toFixed(2) + " s";
      completeSpeed.textContent = r.kbps.toFixed(2) + " KB/s";
      completeSha.textContent = ok === true ? "PASS" : ok === false ? "FAIL" : "no known hash";
      completeSha.className = "meta-value " + (ok === false ? "bad" : "highlight");
      updateExtras();
      renderPairs(diagSummary, meter.summary());
      showSection(statusComplete);
      await meter.report(); // post ours, fetch the sender's fps
      renderPairs(diagSummary, meter.summary());
    } catch (err) {
      errorMessage.textContent = err.message || "Failed to rebuild the file";
      showSection(statusError);
      finalizing = false;
    }
  }

  async function copyStats() {
    const text = meter.text();
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand("copy");
      } catch (e2) {
        ok = false;
      }
      ta.remove();
    }
    copyStatsBtn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => (copyStatsBtn.textContent = "Copy stats"), 1500);
  }

  // ---- Camera lifecycle ----

  async function startCamera() {
    try {
      resetState();
      if (!useWorkers) throw new Error("This browser lacks Web Workers / OffscreenCanvas.");
      initPool();
      const cam = await Camera.open({ zoom: parseFloat(zoomSelect.value), fps: parseInt(camFps.value, 10), pick: camPick.value });
      stream = cam.stream;
      video.srcObject = stream;
      const applyAspect = () => {
        if (video.videoWidth && video.videoHeight) {
          cameraWrapper.style.aspectRatio = video.videoWidth + " / " + video.videoHeight;
        }
      };
      video.addEventListener("loadedmetadata", applyAspect);
      applyAspect();
      meter.scanStarted(cam.info);
      recvStatusMsg.textContent = "Point the camera at the setup QR on the sender.";
      overlayText.textContent = "Aim at the setup QR";
      placeholder.classList.add("hidden");
      overlay.classList.remove("hidden");
      startBtn.classList.add("hidden");
      stopBtn.classList.remove("hidden");
      zoomSelect.disabled = camFps.disabled = camPick.disabled = true;
      showSection(statusActive);
      liveTimer = setInterval(() => {
        renderLive();
        updateProgress();
      }, 500);
      schedule();
    } catch (err) {
      errorMessage.textContent = "Could not start the camera: " + (err.message || "permission denied");
      showSection(statusError);
    }
  }

  function stopCamera() {
    if (rvfcHandle != null && typeof video.cancelVideoFrameCallback === "function") {
      video.cancelVideoFrameCallback(rvfcHandle);
      rvfcHandle = null;
    }
    if (animFrame) {
      cancelAnimationFrame(animFrame);
      animFrame = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    clearInterval(liveTimer);
    video.srcObject = null;
    placeholder.classList.remove("hidden");
    overlay.classList.add("hidden");
    startBtn.classList.remove("hidden");
    stopBtn.classList.add("hidden");
    zoomSelect.disabled = camFps.disabled = camPick.disabled = false;
  }

  startBtn.addEventListener("click", startCamera);
  stopBtn.addEventListener("click", () => {
    stopCamera();
    resetState();
  });
  downloadBtn.addEventListener("click", () => {
    if (!completedBlob || !manifest) return;
    const url = URL.createObjectURL(completedBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = manifest.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  resetBtn.addEventListener("click", startCamera);
  retryBtn.addEventListener("click", startCamera);
  copyStatsBtn.addEventListener("click", copyStats);

  resetState();
})();
