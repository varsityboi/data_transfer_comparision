/**
 * Camera preview on the receiver pages (/receive/a, /receive/b, /receive/c).
 *
 * - The preview box is as big as the screen allows: full width, and as tall as the camera
 *   picture needs, but never taller than the space left on screen. The picture keeps its aspect
 *   ratio (object-fit: contain), with black bars where it does not fill the box.
 * - It is sized again when the camera picture changes shape (phone turned) or the window changes.
 * - The guide boxes canvas (#guides, method C) is placed exactly over the visible picture.
 * - A "Fullscreen" button hides the header and gives the preview the whole screen
 *   (and asks the browser for real fullscreen where it can).
 *
 * Loaded from base.html on every receiver page, before the page's own script.
 */
(function () {
  const wrapper = document.querySelector(".camera-wrapper");
  const video = document.getElementById("camera");
  const controls = document.querySelector(".camera-controls");
  if (!wrapper || !video || !controls) return;
  const guides = document.getElementById("guides");

  const fullBtn = document.createElement("button");
  fullBtn.type = "button";
  fullBtn.id = "preview-full-btn";
  fullBtn.className = "btn btn-secondary";
  fullBtn.textContent = "Fullscreen";
  controls.appendChild(fullBtn);

  const isFull = () => document.body.classList.contains("recv-full");

  function size() {
    const vw = video.videoWidth || 4, vh = video.videoHeight || 3; // 4:3 until the camera is on
    if (isFull()) {
      // CSS pins the preview to all four edges of the screen
      wrapper.style.width = wrapper.style.height = "";
    } else {
      const w = wrapper.parentElement.clientWidth;
      // space on screen below the top of the preview, keeping the buttons under it visible
      const top = wrapper.getBoundingClientRect().top + window.scrollY;
      const free = window.innerHeight - top - controls.offsetHeight - 8;
      // width AND height are set, so any aspect-ratio set elsewhere has no effect
      wrapper.style.width = w + "px";
      wrapper.style.height = Math.round(Math.max(160, Math.min((w * vh) / vw, free))) + "px";
    }
    placeGuides();
  }

  // object-fit: contain leaves black bars; put the guides canvas over the picture only.
  function placeGuides() {
    if (!guides || !video.videoWidth) return;
    const W = video.clientWidth, H = video.clientHeight;
    const s = Math.min(W / video.videoWidth, H / video.videoHeight);
    const w = video.videoWidth * s, h = video.videoHeight * s;
    guides.style.left = video.offsetLeft + (W - w) / 2 + "px";
    guides.style.top = video.offsetTop + (H - h) / 2 + "px";
    guides.style.width = w + "px";
    guides.style.height = h + "px";
  }

  function setFull(on) {
    document.body.classList.toggle("recv-full", on);
    fullBtn.textContent = on ? "Exit fullscreen" : "Fullscreen";
    size();
  }

  fullBtn.addEventListener("click", () => {
    const on = !isFull();
    setFull(on);
    const el = document.documentElement;
    if (on && el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  });
  // leaving the browser's fullscreen (Back button, Esc) also leaves ours
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && isFull()) setFull(false);
  });

  // scan.js (scan mode) uses the same full-screen preview
  window.Preview = { setFull, isFull };

  video.addEventListener("loadedmetadata", size);
  video.addEventListener("resize", size); // the camera picture changed shape (phone turned)
  window.addEventListener("resize", size);
  window.addEventListener("orientationchange", size);
  new ResizeObserver(size).observe(wrapper.parentElement);
  size();
})();
