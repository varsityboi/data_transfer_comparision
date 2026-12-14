/**
 * Method B, C and D receiver page (/receive/b, /receive/c, /receive/d).
 *
 * 1. Camera on; read the setup QR with the ZXing worker (same worker as method A).
 *    The setup QR gives run code, cimbar mode, file and SHA-256. The cimbar mode is
 *    taken from it, so there is no mode autodetect.
 * 2. After the setup QR: every camera frame goes to the cimbar workers (CimbarFrames,
 *    as upstream). Each decoded frame goes to the fountain sink (CimbarSink) on the
 *    main thread. When the sink returns a file id: read the compressed size, decompress,
 *    SHA-256 check (meter.finish), post results under the run code.
 *
 * Meter units for cimbar = decoded cimbar frames. A frame counts as "useful" if its bytes
 * were not seen before (a camera frame that catches the same screen frame again is a
 * duplicate). Units needed = compressed size / bytes per frame, known at the end.
 *
 * Method C: the setup QR also gives the grid (e.g. 1x2) and the parts (encode id + size).
 * Each camera frame is cut into fixed regions (GridRegions), one per code, and every region
 * goes to the workers on its own. Guide boxes on the preview show where each code should be.
 * Split (1x2): Left/Right or Top/Bottom as chosen, or Auto: the first camera frames are cut both
 * ways in turn, and the first split under which every code has decoded is kept.
 * One sink takes all parts (upstream keeps up to 8 streams apart by encode id). Each part
 * is decompressed as soon as it is complete; when all are in, they are joined in order and
 * the SHA-256 check stops the clock. Meter units = decoded code frames, from all codes.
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
  const camFps = $("cam-fps-select"); // camera fps asked for: 15 (like upstream) or 30
  const camPick = $("cam-pick-select"); // facingMode "environment" (like upstream) or probe every camera
  const retryBtn = $("retry-btn");
  const downloadBtn = $("download-btn");
  const resetBtn = $("reset-btn");
  const saveFrames = $("save-frames");
  const openMode = $("open-mode"); // /receive/b only: no setup QR, any mode B stream (cimbar.org too)
  const OPEN_MODE_VAL = 68; // mode B
  const framesBtn = $("frames-btn");
  const copyStatsBtn = $("copy-stats-btn");
  const statusIdle = $("status-idle");
  const statusActive = $("status-active");
  const statusComplete = $("status-complete");
  const statusError = $("status-error");
  const recvFilename = $("recv-filename");
  const recvProgressFill = $("recv-progress-fill");
  const recvProgressText = $("recv-progress-text");
  const recvStatusMsg = $("recv-status-msg");
  const completeFilename = $("complete-filename");
  const completeTime = $("complete-time");
  const completeSpeed = $("complete-speed");
  const completeSha = $("complete-sha");
  const errorMessage = $("error-message");
  const diagLive = $("diag-live");
  const diagSummary = $("diag-summary");

  const MAX_FRAME_DIM = 1600; // as method A, for the setup QR read
  // B and D (cimbar with more colours / shapes) work the same here; only the mode differs.
  const METHOD = { C: "C", D: "D" }[location.pathname.split("/").pop().toUpperCase()] || "B";
  const guides = $("guides");
  const splitSelect = $("split-select"); // method C only
  const dividerSelect = $("divider-select"); // method C only: "follow" the gap, or "middle"
  const SPLIT_NAMES = { lr: "left / right", tb: "top / bottom" };

  let mainWasmReady = false;
  let workersReady = 0;
  let stream = null;
  let rvfcHandle = null;
  let animFrame = null;
  let liveTimer = null;
  let qrWorker = null;
  let qrBusy = false;

  let meter = null;
  let setup = null;
  let finishing = false;
  let completedBlob = null;
  let seen = null; // hashes of decoded frames (duplicate check)
  let diag = null;
  // method C
  let regionCache = {}; // camera regions per split and frame size
  let split = null; // split in use: "lr" / "tb"; null while Auto is still trying
  let trial = null; // Auto: { lr: Set, tb: Set } of codes decoded under each split, n = frames tried
  let frameSize = ""; // camera frame "w x h", for the stats
  let follow = true; // the dividing line follows the white gap between the codes
  let cuts = null; // per split: { cut: where the line is (0.5 = middle), found, missed, min, max, sum }
  let partBytes = null; // decompressed parts, in setup order
  let partWire = null; // compressed size of each finished part

  function newDiag() {
    return { decoded: 0, failedExtract: 0, noData: 0, errors: 0, ms: 0, frames: 0, maxBytes: 0, perCode: [] };
  }

  function showSection(section) {
    [statusIdle, statusActive, statusComplete, statusError].forEach((el) => el.classList.add("hidden"));
    section.classList.remove("hidden");
  }

  function resetState() {
    meter = Meter.create({ method: METHOD });
    setup = null;
    if (typeof CimbarFrames.resetStats === "function") CimbarFrames.resetStats();
    finishing = false;
    completedBlob = null;
    seen = new Set();
    diag = newDiag();
    regionCache = {};
    split = null;
    trial = { lr: new Set(), tb: new Set(), n: 0 };
    frameSize = "";
    partBytes = null;
    partWire = null;
    GridRegions.clear(guides);
    diagLive.textContent = "";
    diagSummary.textContent = "";
    recvFilename.textContent = "—";
    recvProgressFill.style.width = "0%";
    recvProgressText.textContent = "—";
    CimbarFrames.setMode(0);
    FrameSaver.reset(saveFrames.checked);
    framesBtn.classList.add("hidden");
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

  function updateExtras() {
    dividerStats();
    if (saveFrames.checked) {
      meter.extra("Saved frames", FrameSaver.summary() + " (of " + FrameSaver.QUOTA.data + " / " + FrameSaver.QUOTA.found + " / " + FrameSaver.QUOTA.none + ")");
      const n = FrameSaver.size();
      if (n > 0 && framesBtn.classList.contains("hidden")) framesBtn.classList.remove("hidden");
      if (n > 0 && !framesBtn.disabled && !framesBtn.textContent.startsWith("Downloaded")) framesBtn.textContent = "Download frames (" + n + ")";
    }
    const st = CimbarFrames.stats();
    const n = diag.frames || 1;
    meter.extra("Frame results", diag.decoded + " decoded · " + diag.failedExtract + " not found · " +
      diag.noData + " found, no data · " + diag.errors + " errors");
    meter.extra("Decode time", (diag.ms / n).toFixed(1) + " ms avg per frame (in worker)");
    diag.perCode.forEach((c, i) => {
      meter.extra("Code " + (i + 1), c.ok + " read / " + c.tried + " tried" + (c.tried ? " (" + Math.round((100 * c.ok) / c.tried) + "%)" : ""));
    });
    meter.extra("Decoder", st.workers + " cimbar workers · " + (st.videoFrame ? "VideoFrame" : "ImageBitmap") +
      " · stalled " + st.stalled + (st.vfFails ? " · VideoFrame failed " + st.vfFails + "× (" + st.vfError + ")" : ""));
    if (st.vf.copies) {
      meter.extra("VideoFrame", st.vf.format + " · coded " + st.vf.coded + " · display " + st.vf.display);
      meter.extra("copyTo time", (st.vf.copyMs / st.vf.copies).toFixed(1) + " ms avg · " + st.vf.copyMax.toFixed(1) + " ms max");
    }
    if (st.wait.n) {
      meter.extra("Worker queue wait", (st.wait.ms / st.wait.n).toFixed(1) + " ms avg · " + st.wait.max.toFixed(1) + " ms max");
    }
  }

  function renderLive() {
    updateExtras();
    renderPairs(diagLive, meter.live());
  }

  // FNV-1a over the frame's bytes: same bytes -> same frame -> duplicate.
  function frameHash(b) {
    let h = 0x811c9dc5;
    for (let i = 0; i < b.length; i++) {
      h ^= b[i];
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0) + ":" + b.length;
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

  // Open mode (/receive/b): no setup QR. Decode mode B straight away, from any sender
  // (cimbar.org included). The clock runs from the first decoded frame to the finished file;
  // the file's name and size come from the stream. No SHA-256 to check against, and no run
  // code, so nothing is posted to the server.
  async function startOpen() {
    for (let i = 0; i < 300 && !mainWasmReady; i++) await new Promise((r) => setTimeout(r, 100));
    if (!mainWasmReady) throw new Error("cimbar WASM did not load.");
    setup = { open: true, run: null, method: METHOD, mode: "B", mode_val: OPEN_MODE_VAL, file: "", size: 0, sha256: null };
    CimbarSink.configure(OPEN_MODE_VAL);
    CimbarFrames.setMode(OPEN_MODE_VAL);
    meter.setup({ run: null, filename: "", fileSize: 0, wireSize: 0, unitsNeeded: 0, unitName: "frames", expectedSha: null });
    meter.extra("Open mode", "no setup QR · mode B (" + OPEN_MODE_VAL + ") · no SHA-256 check · not saved to the server");
    meter.extra("cimbar WASM", CimbarBuilds.build.name);
    FrameSaver.setInfo({ run: null, method: METHOD, mode: "B", mode_val: OPEN_MODE_VAL, grid: "1x1", file: "",
      build: CimbarBuilds.build.name, camera: meter.state.camera, user_agent: navigator.userAgent, open_mode: true });
    recvFilename.textContent = "Open mode · any mode B cimbar code";
    recvStatusMsg.textContent = "Open mode: point the camera at a mode B cimbar code (no setup QR needed).";
    overlayText.textContent = "Open mode: aim at the cimbar code";
  }

  function onSetup(s) {
    if (s.method !== METHOD) {
      recvStatusMsg.textContent = "This setup QR is for method " + s.method + ", not " + METHOD + ". Open /receive/" + String(s.method).toLowerCase() + ".";
      return;
    }
    if (METHOD === "C" && (!GridRegions.LAYOUTS[s.grid] || !Array.isArray(s.parts) || !s.parts.length)) {
      recvStatusMsg.textContent = "This setup QR has no grid / parts.";
      return;
    }
    if (!mainWasmReady) {
      recvStatusMsg.textContent = "Still loading cimbar WASM…";
      return; // read it again on a later frame
    }
    setup = s;
    CimbarSink.configure(s.mode_val); // mode from the setup QR: no autodetect
    CimbarFrames.setMode(s.mode_val);
    const known = TestFiles.find(s.file);
    meter.setup({
      run: s.run,
      filename: s.file,
      fileSize: s.size,
      wireSize: 0, // compressed size, known at the end
      unitsNeeded: 0, // known at the end
      unitName: "frames",
      expectedSha: known ? known.sha256 : s.sha256,
    });
    meter.extra("cimbar mode", s.mode + " (" + s.mode_val + ")");
    meter.extra("cimbar WASM", CimbarBuilds.build.name);
    FrameSaver.setInfo({ run: s.run, method: METHOD, mode: s.mode, mode_val: s.mode_val, grid: s.grid || "1x1",
      file: s.file, build: CimbarBuilds.build.name, camera: meter.state.camera, user_agent: navigator.userAgent });
    recvFilename.textContent = s.file + " · run " + s.run;
    recvStatusMsg.textContent = "Setup read ✓ Now press Start on the sender.";
    overlayText.textContent = "Setup read ✓ press Start on the sender";
    if (METHOD === "C") {
      meter.extra("Grid", s.grid + " · " + s.parts.length + " parts");
      partBytes = new Array(s.parts.length).fill(null);
      partWire = new Array(s.parts.length).fill(0);
      diag.perCode = s.parts.map(() => ({ tried: 0, ok: 0, lastOk: 0 }));
      const choice = splitSelect ? splitSelect.value : "auto";
      follow = dividerSelect ? dividerSelect.value === "follow" : true;
      cuts = { lr: newCut(), tb: newCut() };
      meter.extra("Divider", follow ? "follows the codes" : "fixed middle");
      if (s.grid !== "1x2") useSplit("lr", "fixed for " + s.grid);
      else if (choice !== "auto") useSplit(choice, "chosen");
      else meter.extra("Split", "Auto: trying both…");
      recvStatusMsg.textContent = "Setup read ✓ Fit BOTH codes fully inside their boxes, then press Start on the sender.";
      overlayText.textContent = "Setup read ✓ Fit BOTH codes inside their boxes, then press Start";
    }
  }

  // Method C: which part a finished file id is ("rand-256k.bin.2of2" -> index 1).
  function partIndex(name) {
    const m = /\.(\d+)of(\d+)$/.exec(name || "");
    const i = m ? parseInt(m[1], 10) - 1 : -1;
    return i >= 0 && i < setup.parts.length && parseInt(m[2], 10) === setup.parts.length ? i : -1;
  }

  // Method C: progress of the whole file = finished parts + progress of the open ones.
  function gridProgress(report) {
    const done = partBytes.filter(Boolean).length;
    const open = Array.isArray(report) ? report.reduce((a, b) => a + b, 0) : 0;
    return Math.min(1, (done + open) / setup.parts.length);
  }

  // ---- cimbar results ----

  function onWorkerResult(wid, data) {
    FrameSaver.result(data); // "Save frames": keep this frame's copy if its kind is still wanted
    if (finishing || !setup) return;
    diag.frames++;
    diag.ms += data.ms || 0;
    const tag = data.tag || {};
    const code = METHOD === "C" ? diag.perCode[tag.code] : null;
    if (code) code.tried++;
    if (!data.buff) {
      if (data.failed_extract) diag.failedExtract++;
      else if (data.nodata) diag.noData++;
      else diag.errors++;
      meter.look(data.failed_extract ? "none" : "found");
      meter.frame({ units: 0 });
      return;
    }
    const buff = data.buff;
    if (buff.length === 0) {
      diag.noData++;
      meter.look("found");
      meter.frame({ units: 0 });
      return;
    }
    diag.decoded++;
    meter.look("data");
    if (code) {
      code.ok++;
      code.lastOk = performance.now();
      if (!split && trial[tag.split]) {
        trial[tag.split].add(tag.code);
        if (trial[tag.split].size === setup.parts.length) useSplit(tag.split, "Auto, after " + trial.n + " camera frames");
      }
    }
    if (buff.length > diag.maxBytes) diag.maxBytes = buff.length;
    const h = frameHash(buff);
    const isNew = !seen.has(h);
    seen.add(h);
    meter.frame({ units: 1, useful: isNew ? 1 : 0, bytes: buff.length });

    const r = CimbarSink.on_decode(buff); // every decoded frame goes to the sink, as upstream
    if (METHOD === "C") {
      if (r.id > 0) finishPart(r.id);
      meter.progress(gridProgress(r.report));
      if (partBytes.every(Boolean)) finishGrid();
    } else {
      if (Array.isArray(r.report) && r.report.length) meter.progress(Math.max.apply(null, r.report));
      if (r.id > 0) finishTransfer(r.id);
    }
    if (finishing) return;
    if (meter.state.t0) {
      recvStatusMsg.textContent = "Receiving… any frames help.";
      if (METHOD !== "C") overlayText.textContent = "Receiving…"; // method C: readGrid() sets it
    }
  }

  async function finishTransfer(id) {
    if (finishing) return;
    finishing = true;
    recvStatusMsg.textContent = "Checking file…";
    try {
      const wire = CimbarSink.filesize(id);
      const name = CimbarSink.filename(id);
      const fileBytes = CimbarSink.decompress(id);
      const perFrame = CimbarSink.bufsize();
      meter.updateSetup({ wireSize: wire, unitsNeeded: Math.ceil(wire / perFrame) });
      meter.extra("Bytes per full frame", perFrame + " (fountain chunks in one cimbar frame)");
      if (name) meter.extra("Name in stream", name);
      if (setup.open) {
        setup.file = name || "cimbar-file.bin";
        meter.updateSetup({ filename: setup.file, fileSize: fileBytes.length });
      }
      await showResult(fileBytes);
    } catch (err) {
      errorMessage.textContent = "Failed to rebuild the file: " + (err.message || err);
      showSection(statusError);
    }
  }

  // SHA-256 check (stops the clock), stats, post the results. Same for B and C.
  async function showResult(fileBytes) {
    const ok = await meter.finish(fileBytes); // clock stops here
    stopCamera();
    completedBlob = new Blob([fileBytes], { type: "application/octet-stream" });
    const r = meter.result();
    completeFilename.textContent = setup.file + " (" + Meter.formatSize(fileBytes.length) + ")";
    completeTime.textContent = r.seconds.toFixed(2) + " s";
    completeSpeed.textContent = r.kbps.toFixed(2) + " KB/s";
    completeSha.textContent = setup.open ? "not checked (open mode)" : ok === true ? "PASS" : ok === false ? "FAIL" : "no known hash";
    if (setup.open) meter.extra("File SHA-256", meter.state.sha); // to compare with the file on the laptop
    completeSha.className = "meta-value " + (ok === false ? "bad" : "highlight");
    updateExtras();
    renderPairs(diagSummary, meter.summary());
    showSection(statusComplete);
    await meter.report(); // post ours, fetch the sender's fps
    renderPairs(diagSummary, meter.summary());
  }

  // Method C: one part is complete. Decompress it now (the WASM keeps only one at a time).
  function finishPart(id) {
    const name = CimbarSink.filename(id);
    const i = partIndex(name);
    if (i < 0 || partBytes[i]) return;
    const bytes = CimbarSink.decompress(id);
    if (bytes.length !== setup.parts[i].size) {
      errorMessage.textContent = "Part " + name + " has " + bytes.length + " bytes, expected " + setup.parts[i].size + ".";
      finishing = true;
      stopCamera();
      showSection(statusError);
      return;
    }
    partWire[i] = CimbarSink.filesize(id);
    partBytes[i] = bytes;
    meter.extra("Part " + (i + 1), "done at " + ((performance.now() - meter.state.t0) / 1000).toFixed(2) + " s");
  }

  // Method C: all parts are in. Join them in order, then the same finish as method B.
  async function finishGrid() {
    if (finishing) return;
    finishing = true;
    try {
      const fileBytes = new Uint8Array(partBytes.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of partBytes) {
        fileBytes.set(p, at);
        at += p.length;
      }
      const perFrame = CimbarSink.bufsize();
      meter.updateSetup({
        wireSize: partWire.reduce((a, b) => a + b, 0),
        unitsNeeded: partWire.reduce((n, w) => n + Math.ceil(w / perFrame), 0),
      });
      meter.extra("Bytes per full frame", perFrame + " per code (fountain chunks in one cimbar frame)");
      await showResult(fileBytes);
    } catch (err) {
      errorMessage.textContent = "Failed to rebuild the file: " + (err.message || err);
      showSection(statusError);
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

  // ---- Frame loop ----

  const supportsRVFC = typeof video.requestVideoFrameCallback === "function";

  function tick(now) {
    if (!stream) return;
    meter.cameraFrame();
    try {
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        if (!setup) readSetupQR();
        else if (METHOD === "C") readGrid(now);
        else CimbarFrames.on_frame(now).catch(() => {});
      }
    } catch (e) {
      /* keep going */
    }
    schedule();
  }

  // Method C: keep this split from now on, and show it.
  function useSplit(s, how) {
    split = s;
    meter.extra("Split", (setup.grid === "1x2" ? SPLIT_NAMES[s] : setup.grid) + " (" + how + ")");
  }

  function regionsFor(s, w, h) {
    const key = s + " " + w + "x" + h;
    return regionCache[key] || (regionCache[key] = GridRegions.make(setup.grid, w, h, s));
  }

  function newCut() {
    return { cut: 0.5, found: 0, missed: 0, min: 1, max: 0, sum: 0, ms: 0, last: 0 };
  }

  // Method C, divider "follow": move the line to the white gap between the codes. Small moves are
  // smoothed (camera noise); a big jump is taken at once (the hand moved). No clear gap: keep the line.
  // The search reads pixels back from the video (slow on phones), so it runs at most every 250 ms;
  // a hand drifts much slower than that.
  const CUT_EVERY_MS = 250;
  function followCut(s) {
    const c = cuts[s];
    const t0 = performance.now();
    if (t0 - c.last < CUT_EVERY_MS) return c.cut;
    c.last = t0;
    const f = GridRegions.findCut(video, s);
    c.ms += performance.now() - t0;
    if (!f) {
      c.missed++;
      return c.cut;
    }
    c.cut = Math.abs(f.cut - c.cut) > 0.08 ? f.cut : c.cut * 0.6 + f.cut * 0.4;
    c.found++;
    c.sum += c.cut;
    c.min = Math.min(c.min, c.cut);
    c.max = Math.max(c.max, c.cut);
    return c.cut;
  }

  // Regions for split s on this frame: halves, or cut at the gap.
  function regionsNow(s, w, h) {
    if (!follow || setup.grid !== "1x2") return regionsFor(s, w, h);
    return GridRegions.make(setup.grid, w, h, s, followCut(s));
  }

  function dividerStats() {
    if (!follow || !cuts) return;
    const c = cuts[split || "lr"];
    const n = c.found + c.missed;
    meter.extra("Divider", n
      ? "follows the codes · at " + (100 * c.cut).toFixed(1) + "% now, " + (100 * c.min).toFixed(1) + "–" +
        (100 * c.max).toFixed(1) + "% seen · gap found in " + Math.round((100 * c.found) / n) + "% of frames · " +
        (c.ms / n).toFixed(1) + " ms per search"
      : "follows the codes");
  }

  // Method C: each region of the camera frame goes to the workers on its own.
  // Auto, until a split is found: even frames are cut left/right, odd frames top/bottom.
  function readGrid(now) {
    const w = video.videoWidth, h = video.videoHeight;
    if (frameSize !== w + " x " + h) {
      frameSize = w + " x " + h;
      meter.extra("Camera frame", frameSize + " px");
    }
    const s = split || (trial.n++ % 2 ? "tb" : "lr");
    const regs = regionsNow(s, w, h);
    regs.forEach((r, i) => CimbarFrames.on_frame(now, r, { code: i, split: s }).catch(() => {}));
    // Guide boxes: the split in use; while Auto tries, the one with more codes read so far
    // (the long side of the frame if even).
    const shown = split || (trial.tb.size > trial.lr.size ? "tb" : trial.lr.size > trial.tb.size ? "lr" : GridRegions.longSide(w, h));
    const t = performance.now();
    const boxes = shown === s ? regs : follow && setup.grid === "1x2" ? GridRegions.make(setup.grid, w, h, shown, cuts[shown].cut) : regionsFor(shown, w, h);
    GridRegions.draw(guides, video, boxes, diag.perCode.map((c) => t - c.lastOk < 1000));
    if (meter.state.t0 && !finishing) {
      // a code not read for 1.5 s has most likely slipped out of its box: say which one
      const lost = diag.perCode.map((c, i) => (t - Math.max(c.lastOk, meter.state.t0) > 1500 ? i + 1 : 0)).filter(Boolean);
      overlayText.textContent = lost.length
        ? "⚠ Code " + lost.join(" + ") + " not read: fit BOTH codes inside their boxes"
        : "Receiving… · split " + (split ? SPLIT_NAMES[split] : "Auto (trying)");
    }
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
      if (!workersReady) {
        CimbarFrames.init(video, onWorkerResult, (n) => (workersReady = n));
        CimbarFrames.tap((msg) => FrameSaver.tap(msg));
      }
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
      if (openMode && openMode.checked) await startOpen();
      placeholder.classList.add("hidden");
      overlay.classList.remove("hidden");
      startBtn.classList.add("hidden");
      stopBtn.classList.remove("hidden");
      zoomSelect.disabled = camFps.disabled = camPick.disabled = true;
      saveFrames.disabled = true;
      if (openMode) openMode.disabled = true;
      if (splitSelect) splitSelect.disabled = true;
      if (dividerSelect) dividerSelect.disabled = true;
      showSection(statusActive);
      liveTimer = setInterval(() => {
        renderLive();
        const p = meter.state.progress * 100;
        recvProgressFill.style.width = p.toFixed(1) + "%";
        recvProgressText.textContent = setup ? p.toFixed(1) + "%" : "—";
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
    GridRegions.clear(guides);
    video.srcObject = null;
    placeholder.classList.remove("hidden");
    overlay.classList.add("hidden");
    startBtn.classList.remove("hidden");
    stopBtn.classList.add("hidden");
    zoomSelect.disabled = camFps.disabled = camPick.disabled = false;
    saveFrames.disabled = false;
    if (openMode) openMode.disabled = false;
    if (splitSelect) splitSelect.disabled = false;
    if (dividerSelect) dividerSelect.disabled = false;
  }

  // A new transfer needs a fresh fountain sink: reload the page (simplest, no stale WASM state).
  function freshPage() {
    location.reload();
  }

  startBtn.addEventListener("click", startCamera);
  stopBtn.addEventListener("click", () => {
    stopCamera();
    resetState();
  });
  retryBtn.addEventListener("click", freshPage);
  framesBtn.addEventListener("click", async () => {
    const name = "frames-" + (setup ? setup.run : "norun") + "-" + METHOD.toLowerCase() + ".cimbarframes";
    framesBtn.disabled = true;
    try {
      const size = await FrameSaver.download(name);
      framesBtn.textContent = "Downloaded (" + Meter.formatSize(size) + ")";
    } finally {
      framesBtn.disabled = false;
    }
  });
  resetBtn.addEventListener("click", freshPage);
  copyStatsBtn.addEventListener("click", copyStats);
  downloadBtn.addEventListener("click", () => {
    if (!completedBlob || !setup) return;
    const url = URL.createObjectURL(completedBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = setup.file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  resetState();

  return {
    // called from the main-thread Module.onRuntimeInitialized (see receive_b.html)
    wasmReady: () => (mainWasmReady = true),
    getSetup: () => setup, // used by tests
  };
})();
