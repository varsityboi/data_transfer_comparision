/* This code is subject to the terms of the Mozilla Public License, v.2.0. http://mozilla.org/MPL/2.0/. */
/*
 * MODIFIED copy of libcimbar web/send-worker.js (v0.6.9, https://github.com/sz3/libcimbar).
 * Method C runs one of these per code, so each code has its own WASM encoder and its own part.
 * Changes from upstream:
 *  - loads our vendored release files and cimbar-send.js (Module.locateFile + importScripts)
 *  - draws on its own OffscreenCanvas and sends each finished frame back as an ImageBitmap,
 *    so the page can paint all codes in the same screen refresh
 *  - small message protocol (prepare, build) instead of calling Send functions by name;
 *    no frame loop and no UI reports here
 * The window/document stand-ins for emscripten's GLFW are unchanged.
 *
 * page -> worker: { type: "prepare", job, modeVal, name, bytes, encodeId }, { type: "build", job }
 * worker -> page: { type: "ready" }, { type: "prepared", job, width, height },
 *                 { type: "frame", job, bitmap, ms }, { type: "error", job, message }
 */
"use strict";

// the official v0.6.9 WASM, or our build with ?wasm=ours on this worker's URL (builds.js)
importScripts("/static/js/cimbar/builds.js");
const CIMBAR_DIR = CimbarBuilds.build.dir;
const CIMBAR_JS = CimbarBuilds.build.js;

// polyfill
if (typeof window === 'undefined') {
  self.window = self;
}

// stubbing extra things out for emscripten's GLFW
if (typeof window.matchMedia === 'undefined') {
  window.matchMedia = function () {
    return {
      matches: false,
      addEventListener: function () { },
      removeEventListener: function () { },
      addListener: function () { },        // legacy Emscripten / Safari compat
      removeListener: function () { },
    };
  };
}
if (typeof document === 'undefined') {
  self.document = {
    fullscreenElement: null,
    mozFullScreenElement: null,
    webkitFullscreenElement: null,
    msFullscreenElement: null,
    getElementById: function () { return null; },
    addEventListener: function () { },
    removeEventListener: function () { },
    visibilityState: 'visible',
    hidden: false,
  };
}

var Module = {
  canvas: new OffscreenCanvas(16, 16), // the WASM sets the real size
  locateFile: function (path) {
    return CIMBAR_DIR + path;
  },
  onRuntimeInitialized: function () {
    if (CimbarSend.init_window() < 0) self.postMessage({ type: "error", message: "WebGL window failed" });
    else self.postMessage({ type: "ready" });
  }
};

importScripts("/static/js/cimbar/cimbar-send.js");
importScripts(CIMBAR_DIR + CIMBAR_JS);

self.onmessage = (event) => {
  const d = event.data;
  try {
    if (d.type === "prepare") {
      CimbarSend.setMode(d.modeVal);
      const res = CimbarSend.importBytes(d.name, d.bytes, d.encodeId);
      if (res !== 0) throw new Error("cimbar encode failed (" + res + ")");
      self.postMessage({ type: "prepared", job: d.job, width: Module.canvas.width, height: Module.canvas.height });
    } else if (d.type === "build") {
      const t0 = performance.now();
      CimbarSend.nextFrame(false); // upstream default: color balance off
      CimbarSend.render();
      const bitmap = Module.canvas.transferToImageBitmap();
      self.postMessage({ type: "frame", job: d.job, bitmap, ms: performance.now() - t0 }, [bitmap]);
    }
  } catch (ex) {
    self.postMessage({ type: "error", job: d.job, message: String((ex && ex.message) || ex) });
  }
};
