# cimbar.org's own pages (libcimbar v0.6.9), copied as they are

These files are libcimbar's `web/` folder at commit 0eee892 (= release v0.6.9), the code that runs on
https://cimbar.org. Source: https://github.com/sz3/libcimbar. Licence: MPL-2.0 (see LICENSE).

- `/official/send` opens `index.html`: the cimbar.org sender.
- `/official/recv` opens `recv.html`: cimbar's own browser receiver.

The WASM is the official release build (`cimbar.wasm.tar.gz` from the v0.6.9 release), the same two
files as in `../vendor/cimbar/v0.6.9/`. They are copied into this folder because the receiver's
workers look for the `.wasm` next to themselves.

## The one change

`index.html`, `recv.html`, `send-worker.js` and `recv-worker.js` load `cimbar_js.js`. The release
names that file `cimbar_js.2026-11-18T0531.js`, so those four lines point at the dated name.
upstream's own `web/wasmgz.sh` does the same renaming when it builds cimbar.org. Nothing else is
changed.

Not copied: `sw.js` and `recv-sw.js` (offline caching for cimbar.org). The pages try to register
them and log an error when they're missing; that doesn't affect sending or receiving.
