# libcimbar v0.6.9 WASM, our own build (unmodified source)

Built from the libcimbar source at tag v0.6.9 (https://github.com/sz3/libcimbar), with no changes,
by `tools/wasm/build_wasm.sh` in Docker: `emscripten/emsdk:5.0.0`, OpenCV 4.12.0, the same steps as
upstream's `package-wasm.sh` / release workflow (`USE_WASM=1`). Built 2026-12-14.

Used only when a page is opened with `?wasm=ours` (see `static/js/cimbar/builds.js`); the default is
the official release in `../v0.6.9/`.

| File | sha256 |
|---|---|
| cimbar_js.js | 1f36bd07872ea51d5e60ae94fdf545c9bf970534f3d8cd022c8de5582ec5d7ff |
| cimbar_js.wasm | 9c17d7f478b22217054ad4eee54cb91d42c9226bdd68330e252612b9e169712d |

Compared with the official release files:
- `cimbar_js.js` is byte-for-byte the same, apart from the `.wasm` file name in it (the release adds a date).
- `cimbar_js.wasm` is 12 bytes bigger. The only text that differs is OpenCV's embedded build information
  (build host, timestamp, "Version control" line).

Licence: MPL-2.0, see ../LICENSE.
