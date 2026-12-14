/* This code is subject to the terms of the Mozilla Public License, v.2.0. http://mozilla.org/MPL/2.0/. */
/*
 * MODIFIED parts of libcimbar web/recv.js and web/zstd.js (v0.6.9, https://github.com/sz3/libcimbar).
 *
 * CimbarSink   = upstream Sink: fountain decode on the main thread, progress report,
 *                reassemble. Changed: returns results to our page instead of updating the
 *                upstream UI, and the finished file is read into memory (for the SHA-256
 *                check) instead of being downloaded.
 * CimbarFrames = upstream Recv.on_frame_vf / on_frame capture + worker pool:
 *                VideoFrame.copyTo in NV12/I420 (else RGBA), createImageBitmap fallback,
 *                round-robin workers, stall when > 30 frames are in flight, worker count
 *                clamp(hardwareConcurrency/2 + 1, 3, 6). Changed: no UI, mode comes from our
 *                setup QR (no autodetect), and a callback per worker reply.
 *                Added for method C: on_frame(now, crop, tag) can send just one region of the
 *                camera frame (VideoFrame visibleRect / createImageBitmap rectangle), and the
 *                tag comes back with the worker's reply. Crops are always copied as RGBA.
 *                Workers are started with the page's WASM build choice (builds.js, ?wasm=ours).
 *                tap(fn): fn sees each worker message before it is sent (framesave.js copies
 *                some frames for offline tests); a non-zero id it returns goes into the tag.
 * WASM calls and buffer handling are unchanged.
 */
var CimbarSink = function () {

  var _fountainBuff = undefined;
  var _errBuff = undefined;
  var _errBuffSize = 1024;
  var _decompBuff = undefined;

  function fountain_buff() {
    if (_fountainBuff.buffer !== Module.HEAPU8.buffer) {
      _fountainBuff = new Uint8Array(Module.HEAPU8.buffer, _fountainBuff.byteOffset, _fountainBuff.byteLength);
    }
    return _fountainBuff;
  }

  return {
    // upstream: Recv.setMode(modeVal) main-thread part + Sink.allocate()
    configure: function (modeVal) {
      Module._cimbard_configure_decode(modeVal);
      CimbarSink.allocate();
    },

    allocate: function () {
      const size = Module._cimbard_get_bufsize();
      if (_fountainBuff && size > _fountainBuff.length) {
        Module._free(_fountainBuff.byteOffset);
        _fountainBuff = undefined;
      }
      if (_fountainBuff === undefined) {
        const dataPtr = Module._malloc(size);
        _fountainBuff = new Uint8Array(Module.HEAPU8.buffer, dataPtr, size);
      }
    },

    bufsize: function () {
      return Module._cimbard_get_bufsize();
    },

    // upstream: Sink.on_decode. Returns { res, report, id }; id > 0 when the file is complete.
    on_decode: function (buff) {
      if (buff.length == 0) {
        return { res: 0, report: null, id: 0 };
      }
      const fountBuff = fountain_buff();
      fountBuff.set(buff);
      var res = Module._cimbard_fountain_decode(fountBuff.byteOffset, buff.length);
      const report = CimbarSink.get_report();
      let id = 0;
      if (res > 0) {
        // truncate BigInt res (int64_t) to a uint32_t
        id = (typeof res === 'bigint') ? Number(res & BigInt(0xFFFFFFFF)) : (res >>> 0);
      }
      return { res: res, report: report, id: id };
    },

    get_report: function () {
      if (_errBuff === undefined) {
        _errBuff = Module._malloc(_errBuffSize);
      }
      const errlen = Module._cimbard_get_report(_errBuff, _errBuffSize);
      if (errlen > 0) {
        const errview = new Uint8Array(Module.HEAPU8.buffer, _errBuff, errlen);
        const text = new TextDecoder().decode(errview);
        try {
          return JSON.parse(text);
        } catch (error) {
          return text;
        }
      }
      return null;
    },

    // compressed (zstd) size of the finished file = bytes that went over the screen
    filesize: function (id) {
      return Module._cimbard_get_filesize(id);
    },

    // upstream: Sink.reassemble_file name lookup
    filename: function (id) {
      const fnsize = Module._cimbard_get_filename(id, _errBuff, _errBuffSize);
      if (fnsize > 0) {
        return new TextDecoder("utf-8").decode(new Uint8Array(Module.HEAPU8.buffer, _errBuff, fnsize));
      }
      return fnsize < 0 ? null : "";
    },

    // upstream: Zstd.decompress, but collected into one Uint8Array instead of a download
    decompress: function (id) {
      const bufferSize = Module._cimbard_get_decompress_bufsize();
      if (_decompBuff === undefined)
        _decompBuff = Module._malloc(bufferSize);
      const chunks = [];
      let total = 0;
      for (;;) {
        const bytesRead = Module._cimbard_decompress_read(id, _decompBuff, bufferSize);
        if (bytesRead <= 0) break;
        chunks.push(new Uint8Array(Module.HEAPU8.buffer, _decompBuff, bytesRead).slice());
        total += bytesRead;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.length;
      }
      return out;
    }
  };
}();


var CimbarFrames = function () {
  var _video = undefined;
  var _workers = [];
  var _nextWorker = 0;
  var _framesInFlight = 0;
  var _useVideoFrame = true;
  var _supportedFormats = ["NV12", "I420"];
  var _mode = 0;
  var _onResult = undefined;
  var _onReady = undefined;
  var _ready = 0;
  var _stalled = 0;
  var _tap = undefined;

  function on_frame_vf(now, crop) {
    let vf = undefined;
    try {
      const init = { timestamp: now };
      if (crop) init.visibleRect = crop; // only this region (method C)
      vf = new VideoFrame(_video, init);
    } catch (e) {
      return Promise.resolve(undefined);
    }
    return (async function () {
      try {
        const width = vf.displayWidth;
        const height = vf.displayHeight;
        // try to use the default format, but only if we can decode it...
        let vfparams = {};
        // a cropped NV12/I420 copy does not decode (tested), so crops are always copied as RGBA
        if (crop || !_supportedFormats.includes(vf.format)) {
          vfparams.format = "RGBA";
        }
        const size = vf.allocationSize(vfparams);
        const buff = new Uint8Array(size);
        await vf.copyTo(buff, vfparams);

        let format = vfparams.format || vf.format;
        if (format == "RGBA" && size != width * height * 4) {
          format = vf.format; //fallback
        }
        return { type: 'proc', pixels: buff, format: format, width: width, height: height };
      } catch (e) {
        return { type: 'fail' };
      } finally {
        vf.close();
      }
    })();
  }

  return {
    init: function (video, onResult, onReady, num_workers) {
      _video = video;
      _onResult = onResult;
      _onReady = onReady;
      if (!num_workers) {
        const hcon = (typeof navigator.hardwareConcurrency === 'number') ? navigator.hardwareConcurrency : 0;
        num_workers = Math.max(3, Math.min((hcon / 2) + 1, 6)); // clamp[3,6], as upstream
      }
      num_workers = Math.floor(num_workers);
      CimbarFrames.terminate();
      for (let i = 0; i < num_workers; i++) {
        const w = new Worker(CimbarBuilds.worker('/static/js/cimbar/cimbar-recv-worker.js')); // same WASM build as the page
        w.onmessage = (event) => {
          const data = event.data;
          if (data.type == 'startWasm') {
            _ready++;
            if (_ready === num_workers && _onReady) _onReady(num_workers);
            return;
          }
          _framesInFlight -= 1;
          _onResult(i, data);
        };
        w.onerror = (error) => console.error('Worker' + i + ' error:', error);
        _workers.push(w);
      }
      return num_workers;
    },

    terminate: function () {
      for (const w of _workers) {
        try { w.terminate(); } catch (e) { }
      }
      _workers = [];
      _ready = 0;
      _framesInFlight = 0;
    },

    setMode: function (modeVal) {
      _mode = modeVal;
    },

    tap: function (fn) {
      _tap = fn;
    },

    stats: function () {
      return { workers: _workers.length, inFlight: _framesInFlight, stalled: _stalled, videoFrame: _useVideoFrame };
    },

    // upstream: Recv.on_frame (without its UI); called once per camera frame
    // crop (optional): {x, y, width, height} in camera pixels; tag (optional) comes back in the reply
    on_frame: async function (now, crop, tag) {
      if (_workers.length == 0 || !_mode) return false;
      if (_nextWorker >= _workers.length) _nextWorker = 0;
      if (_framesInFlight > 30) {
        _stalled++; // "stalling, worker queues are full"
        return false;
      }

      let bitmap = undefined;
      let workerMsg = undefined;
      if (_useVideoFrame) {
        workerMsg = await on_frame_vf(now, crop);
        if (!workerMsg) {
          _useVideoFrame = false;
        }
        else if (workerMsg.type == "fail") {
          workerMsg = undefined;
        }
      }
      if (!_useVideoFrame) {
        if (crop) {
          bitmap = await createImageBitmap(_video, crop.x, crop.y, crop.width, crop.height);
          workerMsg = { type: 'proc', bitmap: bitmap, format: "RGBA", width: crop.width, height: crop.height };
        } else {
          bitmap = await createImageBitmap(_video);
          workerMsg = { type: 'proc', bitmap: bitmap, format: "RGBA", width: _video.videoWidth, height: _video.videoHeight };
        }
      }
      if (!workerMsg) return false;
      workerMsg.mode = _mode;
      workerMsg.tag = tag;
      if (_tap) {
        const saveId = _tap(workerMsg);
        if (saveId) workerMsg.tag = Object.assign({}, tag, { saveId: saveId });
      }

      _framesInFlight += 1;
      try {
        if (workerMsg.pixels) _workers[_nextWorker].postMessage(workerMsg, [workerMsg.pixels.buffer]);
        else _workers[_nextWorker].postMessage(workerMsg, [bitmap]);
        _nextWorker += 1;
      } catch (e) {
        _framesInFlight -= 1;
        if (bitmap) bitmap.close();
        throw e;
      }
      return true;
    }
  };
}();
