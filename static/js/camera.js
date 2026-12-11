/**
 * Shared camera setup: every method asks for the SAME camera (decision 5).
 *
 * Camera picking (best rear camera) comes from the old receiver (receive.js).
 * The request is fixed: 1920x1080 at 30 fps, as "ideal" values. The phone may give
 * something else; what it really gave is returned and goes into the stats.
 */
const Camera = (() => {
  const REQUEST = { width: 1920, height: 1080, fps: 30 };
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

  /**
   * Open the camera. opts: { zoom }.
   * Returns { stream, info: { requested, width, height, fps, zoom, label } }.
   */
  async function open(opts = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("No camera API here. The page must be opened over HTTPS.");
    }
    // Ask once so device labels become visible, then pick the best rear camera.
    let boot = null;
    try {
      boot = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    } catch (e) {
      boot = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    boot.getTracks().forEach((t) => t.stop());

    const best = await pickBestCamera();
    const where = best && best.deviceId ? { deviceId: { exact: best.deviceId } } : { facingMode: { ideal: "environment" } };
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: Object.assign({}, where, {
        width: { ideal: REQUEST.width },
        height: { ideal: REQUEST.height },
        frameRate: { ideal: REQUEST.fps },
      }),
    });
    const track = stream.getVideoTracks()[0];
    const zoom = await applyZoom(track, opts.zoom || 1);
    const set = track.getSettings ? track.getSettings() : {};
    return {
      stream,
      info: {
        requested: REQUEST.width + "x" + REQUEST.height + " @ " + REQUEST.fps + " fps",
        width: set.width || 0,
        height: set.height || 0,
        fps: set.frameRate || 0,
        zoom,
        label: track.label || (best && best.label) || "",
      },
    };
  }

  return { open, REQUEST };
})();
