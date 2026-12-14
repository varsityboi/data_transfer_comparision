/**
 * Scan mode on the receiver pages (/receive/a, b, c, d).
 *
 * Pressing "Start camera" switches to a full-screen camera view: only the camera picture (with
 * the guide boxes and the page's overlay message), no header, settings or stats. On top: one thin
 * line with progress %, KB/s and time; a small X button leaves scan mode. While scanning, the
 * screen is kept awake (Screen Wake Lock API, where the browser has it).
 *
 * Once the setup is read, a thick border round the screen says how the decoder is doing, from
 * what the page reported to the meter (m.look) in the last 0.5 s, updated 4 times a second:
 *   green  "Reading"                    data decoded
 *   yellow "Hold still / move closer"   code found, but no data (or errors)
 *   red    "Code not found"             no code in the picture
 * (The current colour is also in document.body.dataset.scanBorder, for the tests.)
 *
 * Tap on the picture to focus there, where the camera supports it (Chrome on Android: the
 * track's pointsOfInterest, with focusMode continuous or single-shot). A ring shows where;
 * if the camera cannot, a short note says so. The stats get a "Tap focus" line.
 *
 * Scan mode ends by itself when the run ends (complete or error), so the full stats show again.
 * It only changes what is shown: frames are captured and decoded exactly as before.
 *
 * Loaded from base.html on every receiver page, after preview.js (it uses Preview.setFull) and
 * before the page's own script.
 */
(function () {
  const wrapper = document.querySelector(".camera-wrapper");
  const startBtn = document.getElementById("start-btn");
  if (!wrapper || !startBtn || !window.Preview) return;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "scan-close";
  closeBtn.title = "Leave scan mode";
  closeBtn.textContent = "✕";
  wrapper.appendChild(closeBtn);

  const topLine = document.createElement("div");
  topLine.className = "scan-top";
  wrapper.appendChild(topLine);

  const border = document.createElement("div");
  border.className = "scan-border";
  wrapper.appendChild(border);
  const word = document.createElement("div");
  word.className = "scan-word";
  wrapper.appendChild(word);

  const ring = document.createElement("div");
  ring.className = "scan-ring";
  wrapper.appendChild(ring);
  const video = document.getElementById("camera");
  let taps = 0;
  let ringTimer = null;

  const RECENT_MS = 500;
  const LOOKS = [
    ["data", "green", "Reading"],
    ["found", "yellow", "Hold still / move closer"],
    ["none", "red", "Code not found"],
  ];

  let on = false;
  let wake = null;
  let timer = null;

  async function keepAwake() {
    try {
      if (navigator.wakeLock && !wake) {
        wake = await navigator.wakeLock.request("screen");
        wake.addEventListener("release", () => (wake = null));
      }
    } catch (e) {
      wake = null; // not allowed (battery saver, old browser): the scan still works
    }
  }

  function enter() {
    if (on) return;
    on = true;
    document.body.classList.add("scan-on");
    Preview.setFull(true);
    const el = document.documentElement;
    if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
    keepAwake();
    update();
    timer = setInterval(update, 250);
  }

  function exit(why) {
    if (!on) return;
    window.__scanExit = why; // for the tests
    on = false;
    border.dataset.colour = "";
    word.textContent = "";
    document.body.dataset.scanBorder = why === "status-complete" ? "done" : "";
    document.body.classList.remove("scan-on");
    Preview.setFull(false);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (wake) wake.release().catch(() => {});
    wake = null;
    clearInterval(timer);
  }

  // progress %, KB/s and time, from the page's speed meter
  function update() {
    const m = typeof Meter !== "undefined" ? Meter.current : null; // meter.js: a top-level const, not on window
    const s = m && m.state;
    showBorder(s);
    if (!s || !s.setup) {
      topLine.textContent = "Aim at the setup QR on the laptop";
      return;
    }
    if (!s.t0) {
      topLine.textContent = "Setup ✓ · press Start on the laptop";
      return;
    }
    const secs = m.elapsed();
    const size = s.setup.fileSize || 0;
    const kbps = secs > 0 ? (s.progress * size) / 1024 / secs : 0;
    topLine.textContent = (s.progress * 100).toFixed(0) + "% · " + kbps.toFixed(1) + " KB/s · " + secs.toFixed(1) + " s";
  }

  // The best thing seen in the last 0.5 s; with nothing new (slow decoder), keep the last colour.
  function showBorder(s) {
    let colour = "";
    let text = "";
    if (s && s.setup && s.look) {
      const t = performance.now();
      const hit = LOOKS.find(([kind]) => t - s.look[kind] < RECENT_MS);
      if (hit) [, colour, text] = hit;
      else if (border.dataset.colour) return;
    }
    border.dataset.colour = colour;
    word.dataset.colour = colour;
    word.textContent = text;
    document.body.dataset.scanBorder = colour;
  }

  // Tap -> point in the camera picture (0..1), from where the picture sits on screen
  // (object-fit: contain leaves black bars). Outside the picture: null.
  function pointInPicture(clientX, clientY) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const q = video.getBoundingClientRect();
    const k = Math.min(q.width / vw, q.height / vh);
    const w = vw * k, h = vh * k;
    const x = (clientX - q.left - (q.width - w) / 2) / w;
    const y = (clientY - q.top - (q.height - h) / 2) / h;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
  }

  async function focusAt(p) {
    const track = video.srcObject && video.srcObject.getVideoTracks()[0];
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    const modes = caps.focusMode || [];
    const can = track && navigator.mediaDevices.getSupportedConstraints().pointsOfInterest && modes.length > 0;
    if (!can) return "tap focus not supported on this camera";
    const focusMode = modes.includes("continuous") ? "continuous" : modes.includes("single-shot") ? "single-shot" : modes[0];
    try {
      await track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x: p.x, y: p.y }], focusMode }] });
      return "";
    } catch (e) {
      return "tap focus failed: " + (e.message || e.name);
    }
  }

  function showRing(clientX, clientY, note) {
    const box = wrapper.getBoundingClientRect();
    ring.style.left = clientX - box.left + "px";
    ring.style.top = clientY - box.top + "px";
    ring.textContent = "";
    if (note) {
      const n = document.createElement("span");
      n.className = "scan-ring-note";
      n.textContent = note;
      ring.appendChild(n);
    }
    ring.classList.remove("on");
    void ring.offsetWidth; // restart the fade
    ring.classList.add("on");
    clearTimeout(ringTimer);
    ringTimer = setTimeout(() => ring.classList.remove("on"), note ? 2500 : 900);
  }

  wrapper.addEventListener("click", async (e) => {
    if (!on || e.target === closeBtn) return;
    const p = pointInPicture(e.clientX, e.clientY);
    if (!p) return;
    const note = await focusAt(p);
    taps++;
    const m = typeof Meter !== "undefined" ? Meter.current : null;
    if (m) m.extra("Tap focus", note ? note : taps + " tap" + (taps > 1 ? "s" : "") + ", last at " + p.x.toFixed(2) + ", " + p.y.toFixed(2));
    window.__lastFocus = { x: p.x, y: p.y, note }; // for the tests
    showRing(e.clientX, e.clientY, note);
  });

  // "Start camera" is a tap, so the browser allows fullscreen and the wake lock here
  startBtn.addEventListener("click", enter);
  closeBtn.addEventListener("click", () => exit("x button"));

  // leaving the browser's fullscreen (Back button, Esc) also leaves scan mode
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) exit("left fullscreen");
  });
  // the wake lock is dropped when the tab is hidden: take it again when it comes back
  document.addEventListener("visibilitychange", () => {
    if (on && document.visibilityState === "visible") keepAwake();
  });

  // run ended (file done, or an error): leave scan mode so the full stats show
  for (const id of ["status-complete", "status-error"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    new MutationObserver(() => {
      if (!el.classList.contains("hidden")) exit(id);
    }).observe(el, { attributes: true, attributeFilter: ["class"] });
  }
})();
