/**
 * Method B receiver page.
 *
 * Phase 1 (this file so far): camera on, read the setup QR with the ZXing worker
 * (same worker as method A). The setup QR gives the run code, cimbar mode, file and
 * SHA-256; the cimbar mode is taken from it, so there is no mode autodetect.
 * Phase 2 (cimbar decoding) is added next.
 */
var CimbarRecvPage = (function () {
  const $ = (id) => document.getElementById(id);
  const video = $("camera");
  const cameraWrapper = document.querySelector(".camera-wrapper");
  const overlay = $("camera-overlay");
  const overlayText = $("overlay-text");
  const placeholder = $("camera-placeholder");
  const startBtn = $("start-btn");
  const stopBtn = $("stop-btn");
  const zoomSelect = $("zoom-select");
  const retryBtn = $("retry-btn");
  const statusIdle = $("status-idle");
  const statusActive = $("status-active");
  const statusError = $("status-error");
  const recvFilename = $("recv-filename");
  const recvStatusMsg = $("recv-status-msg");
  const errorMessage = $("error-message");
  const diagLive = $("diag-live");

  const MAX_FRAME_DIM = 1600; // as method A, for the setup QR read

  let stream = null;
  let rvfcHandle = null;
  let animFrame = null;
  let liveTimer = null;
  let qrWorker = null;
  let qrBusy = false;

  let meter = null;
  let setup = null;

  function showSection(section) {
    [statusIdle, statusActive, statusError].forEach((el) => el.classList.add("hidden"));
    section.classList.remove("hidden");
  }

  function resetState() {
    meter = Meter.create({ method: "B" });
    setup = null;
    diagLive.textContent = "";
    recvFilename.textContent = "—";
    showSection(statusIdle);
  }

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

  // ---- Setup QR (ZXing worker) ----

  function initQrWorker() {
    if (qrWorker) return;
    qrWorker = new Worker("/static/js/qr/qr-worker.js");
    qrWorker.onmessage = (e) => {
      qrBusy = false;
      const list = (e.data && e.data.list) || [];
      for (const bytes of list) {
        const s = SetupQR.parse(bytes);
        if (s && !setup) onSetup(s);
      }
    };
    qrWorker.onerror = () => (qrBusy = false);
  }

  async function readSetupQR() {
    if (qrBusy) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;
    qrBusy = true;
    const scale = Math.min(1, MAX_FRAME_DIM / Math.max(vw, vh));
    try {
      const bitmap = await createImageBitmap(video, 0, 0, vw, vh, {
        resizeWidth: Math.max(1, Math.round(vw * scale)),
        resizeHeight: Math.max(1, Math.round(vh * scale)),
        resizeQuality: "medium",
      });
      qrWorker.postMessage({ id: 0, bitmap }, [bitmap]);
    } catch (e) {
      qrBusy = false;
    }
  }

  function onSetup(s) {
    if (s.method !== "B") {
      recvStatusMsg.textContent = "This setup QR is for method " + s.method + ", not B. Open /receive/" + String(s.method).toLowerCase() + ".";
      return;
    }
    setup = s;
    const known = TestFiles.find(s.file);
    meter.setup({
      run: s.run,
      filename: s.file,
      fileSize: s.size,
      wireSize: 0, // known after decoding (zstd-compressed size)
      unitsNeeded: 0,
      unitName: "chunks",
      expectedSha: known ? known.sha256 : s.sha256,
    });
    meter.extra("cimbar mode", s.mode + " (" + s.mode_val + ")");
    recvFilename.textContent = s.file + " · run " + s.run;
    recvStatusMsg.textContent = "Setup read ✓ Now press Start on the sender.";
    overlayText.textContent = "Setup read ✓ press Start on the sender";
  }

  // ---- Frame loop ----

  const supportsRVFC = typeof video.requestVideoFrameCallback === "function";

  function tick() {
    if (!stream) return;
    meter.cameraFrame();
    try {
      if (video.readyState === video.HAVE_ENOUGH_DATA && !setup) readSetupQR();
    } catch (e) {
      /* keep going */
    }
    schedule();
  }

  function schedule() {
    if (!stream) return;
    if (supportsRVFC) rvfcHandle = video.requestVideoFrameCallback(tick);
    else animFrame = requestAnimationFrame(tick);
  }

  // ---- Camera ----

  async function startCamera() {
    try {
      resetState();
      if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") {
        throw new Error("This browser lacks Web Workers / OffscreenCanvas.");
      }
      initQrWorker();
      const cam = await Camera.open({ zoom: parseFloat(zoomSelect.value) });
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
      zoomSelect.disabled = true;
      showSection(statusActive);
      liveTimer = setInterval(() => renderPairs(diagLive, meter.live()), 500);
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
    zoomSelect.disabled = false;
  }

  startBtn.addEventListener("click", startCamera);
  stopBtn.addEventListener("click", () => {
    stopCamera();
    resetState();
  });
  retryBtn.addEventListener("click", startCamera);

  resetState();

  return {
    getSetup: () => setup, // used by tests
  };
})();
