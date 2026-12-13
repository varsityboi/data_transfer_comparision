/**
 * Method C: where each code should be in the camera picture, and the guide boxes for the preview.
 *
 * The camera frame is cut into fixed regions (no search): 1x2 = two halves along the long side
 * (so the phone can be held sideways or upright), 2x2 = quarters. Code 1 is left (or top).
 * Used by /receive/c and the lab receiver.
 */
const GridRegions = (() => {
  const LAYOUTS = { "1x1": [1, 1], "1x2": [2, 1], "2x2": [2, 2] }; // [cols, rows]

  // Regions in camera pixels, even numbers (NV12 frames need that).
  function make(layout, w, h) {
    let [cols, rows] = LAYOUTS[layout] || [1, 1];
    if (layout === "1x2" && h > w) [cols, rows] = [1, 2]; // phone held upright: top / bottom
    const even = (v) => v - (v % 2);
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

  function clear(canvas) {
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }

  return { LAYOUTS, make, draw, clear };
})();
