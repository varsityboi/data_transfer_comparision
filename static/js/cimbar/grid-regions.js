/**
 * Method C: where each code should be in the camera picture, and the guide boxes for the preview.
 *
 * The camera frame is cut into fixed regions (no search): 1x2 = two halves, split "lr" (left/right)
 * or "tb" (top/bottom); with no split given, along the long side of the frame. 2x2 = quarters.
 * Code 1 is left (or top).
 * 1x2: the dividing line can follow the codes (findCut): each camera frame, a tiny grey copy is
 * searched for the white gap between the two dark cimbar codes, and the frame is cut there.
 * Used by /receive/c and the lab receiver.
 */
const GridRegions = (() => {
  const LAYOUTS = { "1x1": [1, 1], "1x2": [2, 1], "2x2": [2, 2] }; // [cols, rows]

  // Regions in camera pixels, even numbers (NV12 frames need that).
  // cut (1x2 only): where the dividing line is, as a share of the split side (0.5 = middle).
  function make(layout, w, h, split, cut) {
    let [cols, rows] = LAYOUTS[layout] || [1, 1];
    if (layout === "1x2" && (split || longSide(w, h)) === "tb") [cols, rows] = [1, 2];
    const even = (v) => v - (v % 2);
    if (layout === "1x2" && cut && cut !== 0.5) {
      if (cols === 2) {
        const x = even(Math.round(w * cut));
        return [{ x: 0, y: 0, width: x, height: even(h) }, { x, y: 0, width: even(w) - x, height: even(h) }];
      }
      const y = even(Math.round(h * cut));
      return [{ x: 0, y: 0, width: even(w), height: y }, { x: 0, y, width: even(w), height: even(h) - y }];
    }
    const out = [];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const x = even(Math.round((c * w) / cols)), y = even(Math.round((r * h) / rows));
        out.push({ x, y, width: even(Math.round(((c + 1) * w) / cols)) - x, height: even(Math.round(((r + 1) * h) / rows)) - y });
      }
    return out;
  }

  // Draw one box per region on a canvas laid over the video; live[i] = true paints box i green.
  function draw(canvas, video, regions, live) {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const g = canvas.getContext("2d");
    g.clearRect(0, 0, w, h);
    const lw = Math.max(4, w / 200);
    g.lineWidth = lw;
    g.font = Math.round(w / 30) + "px sans-serif";
    regions.forEach((r, i) => {
      g.strokeStyle = g.fillStyle = live && live[i] ? "rgba(34,197,94,0.95)" : "rgba(255,255,255,0.8)";
      g.strokeRect(r.x + lw / 2, r.y + lw / 2, r.width - lw, r.height - lw);
      g.fillText("code " + (i + 1), r.x + w / 60, r.y + w / 20);
    });
  }

  // Find the white gap between the two codes: returns { cut, score } with cut as a share of the
  // split side (searched between 25% and 75%), or null if there is no clear gap (score = how
  // white the gap is, 0..1). Works on a 160 px grey copy of the frame: about 1 ms.
  const small = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(160, 160) : null;
  const sctx = small ? small.getContext("2d", { willReadFrequently: true }) : null;
  function findCut(video, split) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!sctx || !vw) return null;
    const k = 160 / Math.max(vw, vh);
    const W = Math.max(8, Math.round(vw * k)), H = Math.max(8, Math.round(vh * k));
    small.width = W;
    small.height = H;
    sctx.drawImage(video, 0, 0, W, H);
    const d = sctx.getImageData(0, 0, W, H).data;
    const grey = new Float32Array(W * H);
    let max = 0;
    for (let i = 0; i < grey.length; i++) {
      grey[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
      if (grey[i] > max) max = grey[i];
    }
    const light = max * 0.75;
    // score per line across the split side: share of its pixels that are light
    const lr = split === "lr";
    const n = lr ? W : H, len = lr ? H : W;
    const score = new Float32Array(n);
    for (let a = 0; a < n; a++) {
      let c = 0;
      for (let b = 0; b < len; b++) if (grey[lr ? b * W + a : a * W + b] >= light) c++;
      score[a] = c / len;
    }
    // best line between 25% and 75%; the cut is the middle of the run of lines nearly as white
    const lo = Math.floor(n * 0.25), hi = Math.ceil(n * 0.75);
    let best = lo, sum = 0;
    for (let a = lo; a < hi; a++) {
      sum += score[a];
      if (score[a] > score[best]) best = a;
    }
    // a clear gap: whiter than 30%, and well above the average line (cimbar codes are dark)
    if (score[best] < 0.3 || score[best] - sum / (hi - lo) < 0.15) return null;
    let a0 = best, a1 = best;
    while (a0 > lo && score[a0 - 1] >= score[best] * 0.9) a0--;
    while (a1 < hi - 1 && score[a1 + 1] >= score[best] * 0.9) a1++;
    // a gap has a code on both sides: white reaching the edge of the search area is not one
    // (e.g. the white page around the setup QR before Start)
    if (a0 === lo || a1 === hi - 1) return null;
    return { cut: (a0 + a1 + 1) / 2 / n, score: score[best] };
  }

  // The split along the long side of the frame: a portrait frame -> top / bottom.
  function longSide(w, h) {
    return h > w ? "tb" : "lr";
  }

  function clear(canvas) {
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }

  return { LAYOUTS, make, draw, clear, longSide, findCut };
})();
