/**
 * Method C feasibility test with a fake camera (no phone).
 *
 * For each variant (layout, mode, fit/sharp):
 *  1. The lab sender (/lab/grid-send) draws its grid of codes. We paint each grid frame onto a
 *     1920x1080 "screen" the way the laptop would show it (fullscreen, minus the bottom bar):
 *     fit = shrunk to fit, sharp = 1:1 pixels. That screen image becomes one fake-camera frame.
 *  2. The lab receiver (/lab/grid-recv) reads that fake camera, cuts it into fixed regions and
 *     counts how many codes it reads per region, and how long the file takes.
 *
 * A fake camera sees the screen pixels perfectly (no blur, glare, angle). So a FAIL here means the
 * code is too small at 1080p even in the best case; a PASS still has to be confirmed on the phone.
 *
 * Needs: Flask on 127.0.0.1:5000, Google Chrome, Node 22+.
 * Run:   node tests\lab_grid.js                 (all variants)
 *        node tests\lab_grid.js 1x2-B-fit       (one variant)
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { sleep, launch, waitFor, fetchArray, dataUrlsToMjpeg, fakeCameraArgs } = require("./chrome");

const BASE = "http://127.0.0.1:5000";
const FILE = process.env.FILE || "rand-256k.bin";
const FILE_SIZE = { "rand-64k.bin": 65536, "rand-256k.bin": 262144, "rand-1m.bin": 1048576 }[FILE];
const SCREEN = { w: 1920, h: 1080, availW: 1912, availH: 1012 }; // fullscreen 1080p minus our bar
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lab-grid-"));

const VARIANTS = [
  "1x1-B-fit", // baseline: like method B
  "1x2-B-fit",
  "1x2-Bm-fit",
  "1x2-Bu-sharp",
  "2x2-B-fit",
  "2x2-Bu-fit",
];

async function recordSender(layout, mode, size) {
  const s = await launch(9340, TMP);
  try {
    await s.cdp.goto(BASE + `/lab/grid-send?layout=${layout}&mode=${mode}&size=${size}&file=${FILE}&fps=10`);
    await waitFor(s.cdp, `!document.getElementById("send-stage").classList.contains("hidden")`, 30000, "lab sender");
    const info = await s.cdp.evaluate(`(() => {
      const g = document.getElementById("grid-canvas"), c = document.getElementById("canvas");
      Module._cimbard_configure_decode(${JSON.stringify({ B: 68, Bm: 67, Bu: 66 }[mode])});
      return { gridW: g.width, gridH: g.height, codeW: c.width, codeH: c.height, bpf: Module._cimbard_get_bufsize() };
    })()`);
    const slots = layout === "1x1" ? 1 : layout === "1x2" ? 2 : 4;
    const ticks = Math.ceil(((FILE_SIZE / info.bpf) * 1.6) / slots) + 12;
    const scale = size === "sharp" ? 1 : Math.min(SCREEN.availW / info.gridW, SCREEN.availH / info.gridH);
    info.scale = scale;
    info.fits = info.gridW * scale <= SCREEN.availW + 0.5 && info.gridH * scale <= SCREEN.availH + 0.5;
    info.ticks = ticks;
    await s.cdp.evaluate(`(() => {
      window.__frames = [];
      const scr = document.createElement("canvas"); scr.width = ${SCREEN.w}; scr.height = ${SCREEN.h};
      const c = scr.getContext("2d");
      LabGridSend.afterTick = (grid) => {
        if (window.__frames.length >= ${ticks}) return;
        const w = grid.width * ${scale}, h = grid.height * ${scale};
        c.fillStyle = "#fff"; c.fillRect(0, 0, scr.width, scr.height);
        c.imageSmoothingQuality = "high";
        c.drawImage(grid, (${SCREEN.w} - w) / 2, (${SCREEN.h} - h) / 2, w, h); // phone aimed at the middle of the grid
        window.__frames.push(scr.toDataURL("image/jpeg", 0.92));
      };
      LabGridSend.start();
    })()`);
    await waitFor(s.cdp, `window.__frames.length >= ${ticks}`, 180000, ticks + " grid frames");
    await s.cdp.evaluate(`LabGridSend.stop()`);
    return { info, frames: await fetchArray(s.cdp, "window.__frames") };
  } finally {
    s.cdp.close(); s.proc.kill();
  }
}

async function runReceiver(layout, mode, frames) {
  const mjpeg = path.join(TMP, `${layout}-${mode}.mjpeg`);
  fs.writeFileSync(mjpeg, dataUrlsToMjpeg(frames));
  const r = await launch(9341, TMP, fakeCameraArgs(mjpeg));
  try {
    await r.cdp.goto(BASE + `/lab/grid-recv?layout=${layout}&mode=${mode}`);
    await sleep(1500);
    await r.cdp.evaluate(`document.getElementById("start-btn").click()`);
    let done = false;
    try {
      await waitFor(r.cdp, `LabGridRecv.isDone()`, 60000, "file");
      done = true;
    } catch (e) {}
    return { done, pairs: await r.cdp.evaluate(`LabGridRecv.pairs()`) };
  } finally {
    r.cdp.close(); r.proc.kill();
  }
}

(async () => {
  const only = process.argv[2];
  const list = only ? [only] : VARIANTS;
  console.log("Method C feasibility, fake camera 1920x1080, file " + FILE + "\n");
  const summary = [];
  for (const v of list) {
    const [layout, mode, size] = v.split("-");
    const snd = await recordSender(layout, mode, size);
    const i = snd.info;
    const codePx = Math.round(i.codeW * i.scale) + "x" + Math.round(i.codeH * i.scale);
    console.log(`== ${v}: grid ${i.gridW}x${i.gridH} → ${Math.round(i.scale * 100)}% on screen, each code ${codePx} screen px, ` +
      `${i.bpf} bytes/code-frame${i.fits ? "" : "  (DOES NOT FIT the screen)"}`);
    if (!i.fits) { summary.push([v, "does not fit"]); continue; }
    const rcv = await runReceiver(layout, mode, snd.frames);
    for (const [k, val] of rcv.pairs) if (/^Code|Frames read|File|Speed|SHA|Camera frames/.test(k)) console.log("   " + k + ": " + val);
    const reads = rcv.pairs.filter(([k]) => k.startsWith("Code ")).map(([, val]) => /\((\d+)%\)/.exec(val)[1] + "%").join(" / ");
    summary.push([v, (rcv.done ? "file OK" : "file NOT done") + ", read rate per code " + reads + ", " + codePx + " px per code, " + i.bpf * (layout === "1x1" ? 1 : layout === "1x2" ? 2 : 4) + " bytes per screen frame"]);
  }
  console.log("\nSummary:");
  for (const [v, s] of summary) console.log("  " + v.padEnd(14) + s);
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
