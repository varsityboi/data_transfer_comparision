/**
 * Lab sender for the method C feasibility test.
 *
 * One libcimbar WASM instance draws one code at a time on a hidden WebGL canvas.
 * Each tick we draw N codes in a row (render, copy into its place in the grid, next frame),
 * so the codes show consecutive frames of one stream of the same file.
 * Settings come from the URL (?layout=1x2&mode=B&size=fit&file=...&fps=10).
 */
const LabGridSend = (() => {
  const MODES = { B: 68, Bm: 67, Bu: 66 };
  const LAYOUTS = { "1x1": [1, 1], "1x2": [2, 1], "2x2": [2, 2] }; // [cols, rows]
  const GAP = 32; // white px between codes (each code also has its own 8 px white border)

  const q = new URLSearchParams(location.search);
  const cfg = {
    layout: LAYOUTS[q.get("layout")] ? q.get("layout") : "1x2",
    mode: MODES[q.get("mode")] ? q.get("mode") : "B",
    size: q.get("size") === "sharp" ? "sharp" : "fit",
    file: q.get("file") || "rand-1m.bin",
    fps: Math.max(1, Math.min(30, parseFloat(q.get("fps")) || 10)),
  };

  const $ = (id) => document.getElementById(id);
  const gl = $("canvas");
  const grid = $("grid-canvas");
  const ctx = grid.getContext("2d");
  let wasmReady = false, prepared = false, running = false;
  let raf = 0, nextDue = 0, ticks = 0, t0 = 0;

  // fill the form with the current settings
  const fileSel = $("file");
  for (const f of TestFiles.FILES) fileSel.add(new Option(f.name + " (" + f.size / 1024 + " KB)", f.name));
  fileSel.value = cfg.file;
  $("layout").value = cfg.layout;
  $("mode").value = cfg.mode;
  $("size").value = cfg.size;
  $("fps").value = cfg.fps;

  function slots() {
    const [cols, rows] = LAYOUTS[cfg.layout];
    const out = [];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) out.push({ x: c * (gl.width + GAP), y: r * (gl.height + GAP) });
    return out;
  }

  // Size the grid canvas on screen; returns a text about how it is shown.
  function layoutOnScreen() {
    const dpr = window.devicePixelRatio || 1;
    const bar = document.querySelector("#send-stage .send-bar");
    const availW = window.innerWidth - 8, availH = window.innerHeight - bar.offsetHeight - 8;
    let cssW, cssH;
    if (cfg.size === "sharp") {
      cssW = grid.width / dpr; cssH = grid.height / dpr;
    } else {
      const s = Math.min(availW / grid.width, availH / grid.height);
      cssW = grid.width * s; cssH = grid.height * s;
    }
    grid.style.width = cssW + "px";
    grid.style.height = cssH + "px";
    grid.style.imageRendering = cfg.size === "sharp" ? "pixelated" : "auto";
    const shownW = Math.round(cssW * dpr), shownH = Math.round(cssH * dpr);
    const fits = cssW <= availW + 0.5 && cssH <= availH + 0.5;
    const scale = Math.round((shownW / grid.width) * 100);
    return (
      cfg.layout + " " + cfg.mode + " " + cfg.size + " · grid " + grid.width + "x" + grid.height + " px → shown " +
      shownW + "x" + shownH + " screen px (" + scale + "%)" + (fits ? "" : " · DOES NOT FIT, try Fullscreen") +
      " · screen " + Math.round(screen.width * dpr) + "x" + Math.round(screen.height * dpr) + " @ " + dpr + "x"
    );
  }

  function prepare() {
    try {
      if (CimbarSend.init_window() < 0) throw new Error("WebGL window failed");
      CimbarSend.setMode(MODES[cfg.mode]);
      const bytes = TestFiles.generate(cfg.file);
      const res = CimbarSend.importBytes(cfg.file, bytes);
      if (res !== 0) throw new Error("encode returned " + res);
      CimbarSend.nextFrame(); // prepare the first frame
      const [cols, rows] = LAYOUTS[cfg.layout];
      grid.width = cols * gl.width + (cols - 1) * GAP;
      grid.height = rows * gl.height + (rows - 1) * GAP;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, grid.width, grid.height);
      prepared = true;
      $("send-settings").classList.add("hidden");
      $("send-stage").classList.remove("hidden");
      document.body.classList.add("stage-on");
      $("send-info").textContent = layoutOnScreen();
    } catch (e) {
      $("prepare-msg").textContent = "Error: " + e.message;
    }
  }

  function drawTick() {
    for (const s of slots()) {
      CimbarSend.render();
      ctx.drawImage(gl, s.x, s.y); // copy now, while the WebGL buffer is still valid
      CimbarSend.nextFrame();
    }
    ticks++;
    if (LabGridSend.afterTick) LabGridSend.afterTick(grid);
  }

  function loop(ts) {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    const interval = 1000 / cfg.fps;
    if (!nextDue) { nextDue = ts; t0 = ts; }
    if (ts < nextDue - 2) return;
    nextDue = Math.max(nextDue + interval, ts - interval);
    drawTick();
    if (ticks % 10 === 0) {
      const fps = ((ticks - 1) * 1000) / Math.max(1, ts - t0);
      $("send-live").textContent = ticks + " ticks · " + fps.toFixed(1) + " fps · " + ticks * slots().length + " codes drawn";
    }
  }

  function start() {
    if (!prepared || running) return;
    running = true; ticks = 0; nextDue = 0;
    $("start-btn").classList.add("hidden");
    $("stop-btn").classList.remove("hidden");
    raf = requestAnimationFrame(loop);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
    $("start-btn").classList.remove("hidden");
    $("stop-btn").classList.add("hidden");
  }

  $("start-btn").onclick = start;
  $("stop-btn").onclick = stop;
  $("back-btn").onclick = () => location.reload();
  $("fullscreen-btn").onclick = () => {
    const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    Promise.resolve(p).catch(() => {});
  };
  window.addEventListener("resize", () => { if (prepared) $("send-info").textContent = layoutOnScreen(); });

  return {
    cfg,
    afterTick: null, // tests hook in here
    ready() {
      wasmReady = true;
      if (q.has("layout")) prepare(); // the form was sent: go to the stage
    },
    start,
    stop,
  };
})();
