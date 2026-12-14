/* This code is subject to the terms of the Mozilla Public License, v.2.0. http://mozilla.org/MPL/2.0/. */
/*
 * MODIFIED copy of libcimbar web/recv-worker.js (v0.6.9, https://github.com/sz3/libcimbar).
 * Changes from upstream:
 *  - Module.locateFile + importScripts point at our vendored files (official release, or our build
 *    with ?wasm=ours on this worker's URL, see builds.js)
 *  - every reply also carries `ms` (time spent in this frame) for the speed meter
 *  - every reply echoes the `tag` it was sent with (method C: which camera region)
 *  - every reply carries `wait`: how long the frame queued before this worker took it
 * Decoding (format handling, _cimbard_configure_decode, _cimbard_scan_extract_decode,
 * buffers, result codes) is unchanged.
 */
importScripts("/static/js/cimbar/builds.js");
const CIMBAR_DIR = CimbarBuilds.build.dir;
const CIMBAR_JS = CimbarBuilds.build.js;

let _wasmInitialized = false;
let _buffs = {};

// only if no VideoFrame support...
let _offscreen = undefined;
let _offscreenCtx = undefined;

var Module = {
  preRun: [],
  locateFile: function (path) {
    return CIMBAR_DIR + path;
  },
  onRuntimeInitialized: function load_done_callback() {
    _wasmInitialized = true;
    self.postMessage({ type: 'startWasm', ready: "ready!" });
  }
};

var RecvWorker = function () {

  // public interface
  return {
    on_frame: function (data) {
      const pixels = data.pixels;
      const format = data.format;
      const width = data.width;
      const height = data.height;
      const mode = data.mode;
      if (mode) {
        Module._cimbard_configure_decode(mode);
      }

      try {
        // malloc iff necessary
        RecvWorker.mallocAll(pixels.length);
        const imgBuff = RecvWorker.imgBuff();
        imgBuff.set(pixels, 0); // copy
      } catch (e) {
        console.log(e);
      }

      var type = 4;
      if (format == "NV12") {
        type = 12;
      }
      else if (format == "I420") {
        type = 420;
      }

      // then decode in wasm
      const fountainBuff = RecvWorker.fountainBuff();
      var len = Module._cimbard_scan_extract_decode(RecvWorker.imgBuff().byteOffset, width, height, type, fountainBuff.byteOffset, fountainBuff.length);
      if (len <= 0) {
        var errmsg = RecvWorker.get_error();
        errmsg = len + " " + errmsg;
        let msg = { res: errmsg };
        if (len == 0)
          msg.nodata = true;
        else if (len == -3)
          msg.failed_extract = true;
        else
          msg.error = true;
        return msg;
      }
      const msgbuf = new Uint8Array(Module.HEAPU8.buffer, fountainBuff.byteOffset, len).slice();
      return { mode: mode, buff: msgbuf };
    },

    convert_bitmap: function (data) {
      const bitmap = data.bitmap;
      const width = data.width;
      const height = data.height;

      try {
        if (!_offscreen) {
          _offscreen = new OffscreenCanvas(width, height);
          _offscreenCtx = _offscreen.getContext('2d', { willReadFrequently: true });
        }
        else if (_offscreen.width !== width || _offscreen.height !== height) {
          _offscreen.width = width;
          _offscreen.height = height;
        }
        _offscreenCtx.drawImage(bitmap, 0, 0);
        const imageData = _offscreenCtx.getImageData(0, 0, width, height);
        data.pixels = imageData.data;
        delete data.bitmap;
        return data;
      } finally {
        bitmap.close();
      }
    },

    get_error: function () {
      const errbuff = RecvWorker.mallocPlease("error", 256);
      const errlen = Module._cimbard_get_report(errbuff.byteOffset, errbuff.length);
      if (errlen > 0) {
        const errview = new Uint8Array(Module.HEAPU8.buffer, errbuff.byteOffset, errlen);
        const decoder = new TextDecoder();
        return decoder.decode(errview);
      }
      return "";
    },

    mallocPlease: function (name, size) {
      if (_buffs[name] === undefined || size > _buffs[name].length) {
        try {
          if (size > _buffs[name].length) {
            Module._free(_buffs[name].byteOffset);
          }
        } catch (e) { }
        const dataPtr = Module._malloc(size);
        _buffs[name] = new Uint8Array(Module.HEAPU8.buffer, dataPtr, size);
      }
      return _buffs[name];
    },

    mallocAll: function (imgsize) {
      RecvWorker.mallocPlease("img", imgsize);

      const bufsize = Module._cimbard_get_bufsize();
      RecvWorker.mallocPlease("fountain", bufsize);
    },

    imgBuff: function () {
      let buff = _buffs['img'];
      if (buff.buffer !== Module.HEAPU8.buffer) {
        _buffs['img'] = new Uint8Array(Module.HEAPU8.buffer, buff.byteOffset, buff.byteLength);
        buff = _buffs['img'];
      }
      return buff;
    },

    fountainBuff: function () {
      let buff = _buffs['fountain'];
      if (buff.buffer !== Module.HEAPU8.buffer) {
        _buffs['fountain'] = new Uint8Array(Module.HEAPU8.buffer, buff.byteOffset, buff.byteLength);
        buff = _buffs['fountain'];
      }
      return buff;
    }
  };
}();

importScripts(CIMBAR_DIR + CIMBAR_JS);

self.onmessage = async (event) => {
  const t0 = performance.now();
  // how long this frame sat in the queue (page and worker share the clock: timeOrigin + now)
  const wait = event.data.sentAt ? performance.timeOrigin + t0 - event.data.sentAt : undefined;
  if (!_wasmInitialized) {
    self.postMessage({ error: "no wasm", ms: 0 });
    return;
  }

  let msg;
  try {
    let data = event.data;
    if (!data.pixels && data.bitmap) {
      data = RecvWorker.convert_bitmap(data);
    }
    msg = RecvWorker.on_frame(data);
  } catch (ex) {
    msg = { error: true, res: String(ex) };
  }
  msg.ms = performance.now() - t0;
  msg.wait = wait;
  msg.tag = event.data.tag; // method C: which region this was
  if (msg.buff) self.postMessage(msg, [msg.buff.buffer]);
  else self.postMessage(msg);
};
