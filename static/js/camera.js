/**
 * Shared camera setup: every method asks for the SAME camera (decision 5).
 *
 * The request follows upstream libcimbar's web receiver (recv.js): 1920x1080 ideal (720 min),
 * aspect ratio matching the screen orientation, focus and exposure "continuous", 15 fps ideal.
 * Settings per run: fps (15 or 30) and how the camera is picked:
 *   "environment"  plain facingMode "environment", like upstream (default)
 *   "best"         probe every camera and take the best rear one (from the old receiver, receive.js)
 * The phone may give something else; what it really gave (track.getSettings()) goes into the stats.
 */
const Camera = (() => {
  const REQUEST = { width: 1920, height: 1080, fps: 15 };
  const REAR_LABEL_HINTS = ["back", "rear", "environment", "rück", "arrière", "后置", "外置"];
  const FRONT_LABEL_HINTS = ["front", "user", "face", "selfie", "facetime", "前置"];

  function labelScore(label) {
    const l = (label || "").toLowerCase();
    let s = 0;
    if (REAR_LABEL_HINTS.some((h) => l.includes(h))) s += 1;
    if (FRONT_LABEL_HINTS.some((h) => l.includes(h))) s -= 1;
    return s;
  }

  async function probeCamera(device) {
    let s = null;
    try {
      s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { deviceId: { exact: device.deviceId } },
      });
      const track = s.getVideoTracks()[0];
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      const set = track.getSettings ? track.getSettings() : {};
      const maxW = (caps.width && caps.width.max) || set.width || 0;
      const maxH = (caps.height && caps.height.max) || set.height || 0;
      const facing = [].concat(caps.facingMode || set.facingMode || []);
      let fs = labelScore(device.label || track.label);
      if (facing.indexOf("environment") >= 0) fs += 1;
      if (facing.indexOf("user") >= 0) fs -= 1;
      return { deviceId: device.deviceId, label: device.label, pixels: maxW * maxH, facingScore: fs, hasZoom: !!caps.zoom };
    } catch (e) {
      return null;
    } finally {
      if (s) s.getTracks().forEach((t) => t.stop());
    }
  }

  async function pickBestCamera() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === "videoinput");
    if (!cams.length) return null;
    if (cams.length === 1) return (await probeCamera(cams[0])) || { deviceId: cams[0].deviceId };
    const probed = [];
    for (const c of cams) {
      const info = await probeCamera(c);
      if (info) probed.push(info);
    }
    if (!probed.length) return { deviceId: cams[0].deviceId };
    probed.sort((a, b) => {
      if (b.facingScore !== a.facingScore) return b.facingScore - a.facingScore;
      if (b.pixels !== a.pixels) return b.pixels - a.pixels;
      return Number(b.hasZoom) - Number(a.hasZoom);
    });
    return probed[0];
  }

  async function applyZoom(track, want) {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (!caps.zoom || !want || want === 1) return 1;
    try {
      const zoom = Math.min(caps.zoom.max, Math.max(caps.zoom.min, want));
      await track.applyConstraints({ advanced: [{ zoom }] });
      const set = track.getSettings ? track.getSettings() : {};
      return set.zoom || zoom;
    } catch (e) {
      return 1;
    }
  }

  // Upstream puts focusMode / exposureMode in the getUserMedia request. Some browsers only act
  // on them through applyConstraints, so ask again there when the camera says it can.
  async function applyContinuous(track) {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    for (const key of ["focusMode", "exposureMode"]) {
      const can = [].concat(caps[key] || []);
      const set = track.getSettings ? track.getSettings() : {};
      if (can.indexOf("continuous") >= 0 && set[key] !== "continuous") {
        try {
          await track.applyConstraints({ advanced: [{ [key]: "continuous" }] });
        } catch (e) {
          /* keep what the camera chose */
        }
      }
    }
  }

  /**
   * Open the camera. opts: { zoom, fps (15 | 30), pick ("environment" | "best") }.
   * Returns { stream, info: { requested, pick, width, height, fps, zoom, label, focusMode,
   *   exposureMode, aspect } }.
   */
  async function open(opts = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("No camera API here. The page must be opened over HTTPS.");
    }
    const fps = opts.fps === 30 ? 30 : 15;
    const pick = opts.pick === "best" ? "best" : "environment";
    const landscape = matchMedia("all and (orientation: landscape)").matches;

    let where = { facingMode: "environment" };
    let best = null;
    if (pick === "best") {
      // Ask once so device labels become visible, then probe every camera for the best rear one.
      let boot = null;
      try {
        boot = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      } catch (e) {
        boot = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      boot.getTracks().forEach((t) => t.stop());
      best = await pickBestCamera();
      if (best && best.deviceId) where = { deviceId: { exact: best.deviceId } };
    }
    const video = Object.assign({}, where, {
      width: { min: 720, ideal: REQUEST.width },
      height: { min: 720, ideal: REQUEST.height },
      aspectRatio: landscape ? 16 / 9 : 9 / 16,
      exposureMode: "continuous",
      focusMode: "continuous",
      frameRate: { ideal: fps },
    });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    } catch (e) {
      // a camera below 720 px: drop the minimums rather than fail
      if (e.name !== "OverconstrainedError") throw e;
      video.width = { ideal: REQUEST.width };
      video.height = { ideal: REQUEST.height };
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    }
    const track = stream.getVideoTracks()[0];
    await applyContinuous(track);
    const zoom = await applyZoom(track, opts.zoom || 1);
    const set = track.getSettings ? track.getSettings() : {};
    return {
      stream,
      info: {
        requested: REQUEST.width + "x" + REQUEST.height + " (" + (landscape ? "16:9" : "9:16") + ") @ " + fps + " fps",
        pick,
        width: set.width || 0,
        height: set.height || 0,
        fps: set.frameRate || 0,
        zoom,
        label: track.label || (best && best.label) || "",
        focusMode: set.focusMode || "not reported",
        exposureMode: set.exposureMode || "not reported",
        aspect: set.aspectRatio ? Number(set.aspectRatio).toFixed(3) : null,
      },
    };
  }

  return { open, REQUEST };
})();
