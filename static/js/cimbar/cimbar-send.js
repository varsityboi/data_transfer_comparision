/* This code is subject to the terms of the Mozilla Public License, v.2.0. http://mozilla.org/MPL/2.0/. */
/*
 * MODIFIED copy of libcimbar web/send.js (v0.6.9, https://github.com/sz3/libcimbar).
 * Changes from upstream:
 *  - no Report/Main UI glue (status, title, wake lock, pause-on-touch)
 *  - importBytes(name, bytes) takes a Uint8Array instead of reading a File with FileReader;
 *    it makes the same _cimbare_encode calls in the same chunk size, then the same flush call
 *  - the frame loop (nextFrame) moved to our page script, so all methods share one pacing
 *    and one sender meter; render()/nextFrame() below are the same two WASM calls upstream makes
 *  - importBytes can take an encode_id (method C: each part needs its own). Without one it is
 *    -1, as upstream: the WASM picks the next id itself
 * The WASM calls and their order are unchanged.
 */
var CimbarSend = function () {
  var _compressBuff = undefined;

  function compress_buff(chunkSize) {
    if (_compressBuff === undefined) {
      const dataPtr = Module._malloc(chunkSize);
      _compressBuff = new Uint8Array(Module.HEAPU8.buffer, dataPtr, chunkSize);
    }
    else if (_compressBuff.buffer !== Module.HEAPU8.buffer) {
      _compressBuff = new Uint8Array(Module.HEAPU8.buffer, _compressBuff.byteOffset, _compressBuff.byteLength);
    }
    return _compressBuff;
  }

  function copyToWasmHeap(abuff) {
    const dataPtr = Module._malloc(abuff.length);
    const wasmData = new Uint8Array(Module.HEAPU8.buffer, dataPtr, abuff.length);
    wasmData.set(abuff);
    return wasmData;
  }

  function encode_init(filename, encodeId) {
    const wasmFn = copyToWasmHeap(new TextEncoder("utf-8").encode(filename));
    try {
      return Module._cimbare_init_encode(wasmFn.byteOffset, wasmFn.length, encodeId);
    } finally {
      Module._free(wasmFn.byteOffset);
    }
  }

  // public interface
  return {
    init_window: function () {
      return Module._cimbare_init_window(0, 0);
    },

    rotate_window: function (needRotate) {
      return Module._cimbare_rotate_window(needRotate);
    },

    // returns the aspect ratio for this mode (upstream: Send.setMode + Report.setAspectRatio)
    setMode: function (mode_val) {
      Module._cimbare_configure(mode_val, -1);
      return Module._cimbare_get_aspect_ratio();
    },

    // upstream: importFile(file). Same chunk size, same calls, same final flush.
    importBytes: function (filename, bytes, encodeId = -1) {
      const chunkSize = Module._cimbare_encode_bufsize() * 16;
      let res = encode_init(filename, encodeId);
      if (res < 0) return res;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        const compBuff = compress_buff(chunkSize);
        compBuff.set(slice);
        const buffView = new Uint8Array(Module.HEAPU8.buffer, compBuff.byteOffset, slice.length);
        res = Module._cimbare_encode(buffView.byteOffset, buffView.length);
      }
      // "this null call is functionally a flush()" (upstream comment)
      const compBuff = compress_buff(chunkSize);
      const nullRes = Module._cimbare_encode(compBuff.byteOffset, 0);
      return res === 0 ? res : nullRes; // 0 = encoder ready
    },

    // draws the frame prepared by nextFrame() (upstream: inside Send.nextFrame)
    render: function () {
      return Module._cimbare_render();
    },

    // encodes the next frame, to be drawn by the next render()
    nextFrame: function (colorBalance) {
      return Module._cimbare_next_frame(!!colorBalance);
    }
  };
}();
