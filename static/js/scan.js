/**
 * Scan mode on the receiver pages (/receive/a, b, c, d).
 *
 * Pressing "Start camera" switches to a full-screen camera view: only the camera picture (with
 * the guide boxes and the page's overlay message), no header, settings or stats. On top: one thin
 * line with progress %, KB/s and time; a small X button leaves scan mode. While scanning, the
 * screen is kept awake (Screen Wake Lock API, where the browser has it).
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
