/**
 * Lab receiver for the method C feasibility test.
 *
 * Cuts every camera frame into 1, 2 or 4 fixed regions (the longer side is split for 1x2),
 * sends each region to the cimbar decode workers, and counts per region how often a code
 * was read. All decoded frames go into one fountain sink (the lab sender shows one stream),
 * so we also get the time to rebuild the file and the SHA-256 check.
 * Settings come from the URL (?layout=1x2&mode=B).
 */
const LabGridRecv = (() => {
  const MODES = { B: 68, Bm: 67, Bu: 66 };
  const LAYOUTS = { "1x1": [1, 1], "1x2": [2, 1], "2x2": [2, 2] }; // [cols, rows] (1x2: along the long side)

  const q = new URLSearchParams(location.search);
  const cfg = {
    layout: LAYOUTS[q.get("layout")] ? q.get("layout") : "1x2",
    mode: MODES[q.get("mode")] ? q.get("mode") : "B",
  };
  const $ = (id) => document.getElementById(id);
  $("layout").value = cfg.layout;
  $("mode").value = cfg.mode;

  const video = $("camera");
  const guides = $("guides");
  let stream = null, wasmOk = false, workersReady = 0, camInfo = null;
  let regions = [], st = null, seen = new Set();
  let firstDecode = 0, done = null, lastRender = 0;

  function newStats() {
    return {
      t0: performance.now(), cameraFrames: 0,
      per: regions.map(() => ({ sent: 0, ok: 0, extractFail: 0, noData: 0, error: 0, ms: 0, lastOk: 0 })),
      decoded: 0, unique: 0, progress: 0,
    };
  }

  // Fixed regions in camera pixels. Even numbers, as NV12 frames need.
  function makeRegions(w, h) {
    let [cols, rows] = LAYOUTS[cfg.layout];
    if (cfg.layout === "1x2" && h > w) [cols, rows] = [1, 2]; // phone held upright: split top / bottom
    const even = (v) => v - (v % 2);
    const out = [];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const x = even(Math.round((c * w) / cols)), y = even(Math.round((r * h) / rows));
        out.push({ x, y, width: even(Math.round(((c + 1) * w) / cols)) - x, height: even(Math.round(((r + 1) * h) / rows)) - y });
      }
    return out;
  }

  function drawGuides() {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w) return;
    if (guides.width !== w) { guides.width = w; guides.height = h; }
    const g = guides.getContext("2d");
    g.clearRect(0, 0, w, h);
    const now = performance.now();
    regions.forEach((r, i) => {
      const live = st && now - st.per[i].lastOk < 1000;
      g.lineWidth = Math.max(4, w / 200);
      g.strokeStyle = live ? "rgba(34,197,94,0.95)" : "rgba(255,255,255,0.8)";
      g.strokeRect(r.x + g.lineWidth / 2, r.y + g.lineWidth / 2, r.width - g.lineWidth, r.height - g.lineWidth);
      g.fillStyle = g.strokeStyle;
      g.font = Math.round(w / 30) + "px sans-serif";
      g.fillText("code " + (i + 1), r.x + w / 60, r.y + w / 20);
    });
  }

  function fnv(b) {
    let h = 0x811c9dc5;
    for (let i = 0; i < b.length; i += 7) h = Math.imul(h ^ b[i], 16777619);
    return (h >>> 0) + ":" + b.length;
  }

  function onResult(wid, data) {
    if (!st) return;
    const p = st.per[data.tag];
    if (!p) return;
    p.ms += data.ms || 0;
    if (data.buff) {
      p.ok++;
      p.lastOk = performance.now();
      st.decoded++;
      if (!firstDecode) firstDecode = performance.now();
      const h = fnv(data.buff);
      if (!seen.has(h)) { seen.add(h); st.unique++; }
      if (!done) {
        const r = CimbarSink.on_decode(data.buff);
        if (Array.isArray(r.report)) st.progress = Math.max(st.progress, ...r.report.map(Number).filter((x) => !isNaN(x)));
        if (r.id > 0) finish(r.id);
      }
    } else if (data.failed_extract) p.extractFail++;
    else if (data.nodata) p.noData++;
    else p.error++;
  }

  async function finish(id) {
    const t = performance.now();
    done = { seconds: (t - firstDecode) / 1000, sha: "…" };
    try {
      const name = CimbarSink.filename(id);
      const bytes = CimbarSink.decompress(id);
      const h = await crypto.subtle.digest("SHA-256", bytes);
      const hex = Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
      const known = TestFiles.find(name);
      done.name = name;
      done.size = bytes.length;
      done.sha = known ? (known.sha256 === hex ? "PASS" : "FAIL") : "unknown file";
      done.kbps = bytes.length / 1024 / done.seconds;
    } catch (e) {
      done.sha = "error: " + e.message;
    }
    render();
  }

  function pairs() {
    if (!st) return [];
    const secs = (performance.now() - st.t0) / 1000;
    const out = [
      ["Layout / mode", cfg.layout + " / " + cfg.mode + " (" + MODES[cfg.mode] + ")"],
      ["Camera", camInfo ? camInfo.width + "x" + camInfo.height + " @ " + Math.round(camInfo.fps) + " fps (" + camInfo.label + ")" : "-"],
      ["Video now", video.videoWidth + "x" + video.videoHeight],
      ["Camera frames", st.cameraFrames + " (" + (st.cameraFrames / secs).toFixed(1) + "/s)"],
      ["Bytes per frame", wasmOk ? String(CimbarSink.bufsize()) : "-"],
    ];
    st.per.forEach((p, i) => {
      const r = regions[i];
      const finished = p.ok + p.extractFail + p.noData + p.error; // the rest are still in the workers
      const rate = finished ? Math.round((100 * p.ok) / finished) : 0;
      out.push([
        "Code " + (i + 1) + " (" + r.width + "x" + r.height + ")",
        p.ok + "/" + finished + " read (" + rate + "%), extract fail " + p.extractFail + ", no data " + p.noData +
          (p.error ? ", error " + p.error : "") + ", " + (finished ? (p.ms / finished).toFixed(0) : 0) + " ms each",
      ]);
    });
    out.push(["Frames read (all codes)", st.decoded + " (" + st.unique + " different), " + (st.decoded / secs).toFixed(1) + "/s"]);
    out.push(["File progress", Math.round(st.progress * 100) + "%"]);
    const stats = CimbarFrames.stats();
    out.push(["Workers", stats.workers + ", in flight " + stats.inFlight + ", stalled " + stats.stalled + (stats.videoFrame ? ", VideoFrame" : ", bitmap")]);
    if (done) {
      out.push(["File done", (done.name || "?") + " in " + done.seconds.toFixed(2) + " s (first read → done)"]);
      out.push(["Speed", done.kbps ? done.kbps.toFixed(1) + " KB/s" : "-"]);
      out.push(["SHA-256", done.sha]);
    }
    return out;
  }

  function render() {
    const dl = $("lab-stats");
    dl.innerHTML = "";
    for (const [k, v] of pairs()) {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.textContent = v;
      dl.append(dt, dd);
    }
  }

  function tick(now) {
    if (!stream) return;
    if (video.readyState >= video.HAVE_CURRENT_DATA && workersReady) {
      if (!regions.length || regions.cameraW !== video.videoWidth || regions.cameraH !== video.videoHeight) {
        regions = makeRegions(video.videoWidth, video.videoHeight);
        regions.cameraW = video.videoWidth; regions.cameraH = video.videoHeight;
        st = newStats();
      }
      st.cameraFrames++;
      regions.forEach((r, i) => {
        CimbarFrames.on_frame(now, r, i).then((sent) => { if (sent) st.per[i].sent++; }).catch(() => {});
      });
    }
    drawGuides();
    if (now - lastRender > 500) { lastRender = now; render(); }
    schedule();
  }

  function schedule() {
    if (!stream) return;
    if (typeof video.requestVideoFrameCallback === "function") video.requestVideoFrameCallback(tick);
    else requestAnimationFrame(tick);
  }

  async function startCamera() {
    if (!wasmOk) { $("lab-state").textContent = "WASM still loading, try again in a second."; return; }
    try {
      CimbarSink.configure(MODES[cfg.mode]);
      CimbarFrames.init(video, onResult, (n) => (workersReady = n));
      CimbarFrames.setMode(MODES[cfg.mode]);
      const cam = await Camera.open({});
      stream = cam.stream;
      camInfo = cam.info;
      video.srcObject = stream;
      video.addEventListener("loadedmetadata", () => {
        $("camera-wrapper").style.aspectRatio = video.videoWidth + " / " + video.videoHeight;
      });
      $("camera-placeholder").classList.add("hidden");
      $("start-btn").classList.add("hidden");
      $("stop-btn").classList.remove("hidden");
      $("lab-state").textContent = "Reading. Aim so each code is inside its box.";
      schedule();
    } catch (e) {
      $("lab-state").textContent = "Camera error: " + (e.message || e);
    }
  }

  function stopCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    CimbarFrames.terminate();
    workersReady = 0;
    $("start-btn").classList.remove("hidden");
    $("stop-btn").classList.add("hidden");
    $("lab-state").textContent = "Stopped.";
    render();
  }

  function text() {
    return ["Lab grid test (" + new Date().toISOString() + ")", ...pairs().map(([k, v]) => k + ": " + v)].join("\n");
  }

  $("start-btn").onclick = startCamera;
  $("stop-btn").onclick = stopCamera;
  $("reset-btn").onclick = () => { if (regions.length) st = newStats(); seen = new Set(); render(); };
  $("copy-btn").onclick = async () => {
    try { await navigator.clipboard.writeText(text()); $("lab-state").textContent = "Results copied."; }
    catch (e) { $("lab-state").textContent = "Copy failed: select the stats by hand."; }
  };

  return {
    cfg,
    wasmReady() { wasmOk = true; },
    pairs,
    text,
    isDone: () => !!done && done.sha !== "…",
  };
})();
