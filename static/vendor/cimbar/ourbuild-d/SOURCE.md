# libcimbar v0.6.9 WASM with the method D modes, our own build

Built from the libcimbar source at tag v0.6.9 (https://github.com/sz3/libcimbar) with three changes
(branch `method-d` of our public fork: https://github.com/varsityboi/libcimbar/tree/method-d):

1. `src/lib/cimb_translator/Config.h`: a new mode 69 (D1) in `temp_conf()`:

```cpp
case 69: // D1 (our fork): mode B layout, 3 colour bits = 8 colours, modern decode path
	cc = cimbar::Conf8x8();
	cc.color_bits = 3;
	return cc;
```

2. `src/lib/encoder/Encoder.h`, `encode_next()`: a colour value split across two error-correction
   blocks (3 bits do not divide a 1240-bit block) is now finished in the same cell. Before, the encoder
   moved on a cell, so every colour block after the first was shifted by one cell.
3. `src/lib/cimb_translator/CimbReader.cpp`, `init_ccm()`: colour correction finds the fountain headers
   by counting bits, not whole cells (775 bytes = 2066.67 cells of 3 bits). Before, it read past the end
   of the cell list (a crash on clean frames) and misread the known header colours.

With 2 colour bits (modes 66, 67, 68) both fixes change nothing.

D1 is mode B (68) with 3 colour bits instead of 2: 8 colours (libcimbar's existing 8-colour palette),
4 shape bits, 7 bits per tile. Not a legacy mode. Per frame: 10850 bytes, 8750 after error correction
(mode B: 7500), in 14 fountain chunks of 625 bytes.

Built by `tools/wasm/build_wasm.sh` in Docker: `emscripten/emsdk:5.0.0`, OpenCV 4.12.0, the same
steps as upstream's `package-wasm.sh` (`USE_WASM=1`). Built 2026-12-14.

Used by default on /send/d and /receive/d, or on any cimbar page with `?wasm=d`
(see `static/js/cimbar/builds.js`). Modes 66, 67 and 68 work the same as in `../ourbuild-v0.6.9/`.

| File | sha256 |
|---|---|
| cimbar_js.js | 1f36bd07872ea51d5e60ae94fdf545c9bf970534f3d8cd022c8de5582ec5d7ff |
| cimbar_js.wasm | 97fb89dcd7083875366ee797db194152d8f28e21236048ae48a4f0870256e988 |

Licence: MPL-2.0, see ../LICENSE. The modified source files are listed above; the full modified
source is in the fork: https://github.com/varsityboi/libcimbar/tree/method-d
