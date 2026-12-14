#!/bin/bash
# Build libcimbar's browser files (cimbar_js.js + cimbar_js.wasm) the way upstream's
# package-wasm.sh and release workflow do (emsdk 5.0.0, OpenCV 4.12.0), but light and resumable:
#   - JOBS parallel compiles (default 2) at the lowest priority (nice 19)
#   - everything big stays in the mounted libcimbar folder on D: (OpenCV source, build folders,
#     emscripten's cache and temp files), nothing in the container itself
#   - rerun after a stop: finished steps are skipped and make reuses what is already compiled
#
# Run from PowerShell (one line):
#   docker run --rm --cpus=2 -v D:\libcimbar:/usr/src/app -v D:\cimbar\tools\wasm:/tools:ro emscripten/emsdk:5.0.0 bash /tools/build_wasm.sh
# Output: D:\libcimbar\web\cimbar_js.js + cimbar_js.wasm (git-ignored there). Log: D:\libcimbar\build-em\build.log
set -euo pipefail

APP=/usr/src/app
JOBS=${JOBS:-2}
mkdir -p "$APP/build-em/cache" "$APP/build-em/tmp"
exec > >(tee -a "$APP/build-em/build.log") 2>&1
echo "=== build started $(date -u '+%Y-%m-%d %H:%M:%S') UTC, $JOBS jobs"

# Same timestamps on every run (the release build is "reproducible, hopefully").
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$APP" log -1 --format=%ct)}
# emscripten's cache and temp files on D: (the cache is copied once from the image).
export EM_CACHE="$APP/build-em/cache"
export TMPDIR="$APP/build-em/tmp"
if [ ! -e "$EM_CACHE/sysroot_install.stamp" ]; then
  echo "=== copying emscripten's cache to D: (once)"
  cp -a /emsdk/upstream/emscripten/cache/. "$EM_CACHE/"
fi

# 1. OpenCV 4.12.0 source, as the upstream release workflow clones it (cloned here, in Linux,
#    so its scripts keep Linux line endings).
if [ ! -d "$APP/opencv4/.git" ]; then
  echo "=== cloning OpenCV 4.12.0"
  rm -rf "$APP/opencv4"
  git clone --recurse-submodules --depth 1 --branch 4.12.0 https://github.com/opencv/opencv.git "$APP/opencv4"
fi

# 2. opencv.js. Upstream runs build_js.py, which configures and then builds with one job per CPU;
#    we let it only configure, and build the same target ourselves with $JOBS jobs.
OCV_BUILD="$APP/opencv4/opencv-build-wasm/build_wasm"
if [ ! -f "$OCV_BUILD/CMakeCache.txt" ]; then
  echo "=== configuring opencv.js"
  grep -q -- "--config_only" "$APP/opencv4/platforms/js/build_js.py" || { echo "build_js.py has no --config_only"; exit 1; }
  mkdir -p "$APP/opencv4/opencv-build-wasm"
  cd "$APP/opencv4/opencv-build-wasm"
  nice -n 19 python3 ../platforms/js/build_js.py build_wasm --emscripten_dir=/emsdk/upstream/emscripten --config_only
fi
echo "=== building opencv.js"
# With emsdk 5.0.0, the very last part of opencv.js (its JS bindings, bindings.cpp) fails:
# "embind requires -std=c++17", OpenCV 4.12 compiles it as C++11. Upstream's package-wasm.sh has
# no "stop on error", so it goes on the same way: libcimbar only links OpenCV's static libraries,
# which are all built before that step. So: carry on if the libraries libcimbar needs are there.
if ! nice -n 19 make -C "$OCV_BUILD" -j"$JOBS" opencv.js; then
  for lib in core imgproc calib3d photo; do
    [ -f "$OCV_BUILD/lib/libopencv_$lib.a" ] || { echo "=== opencv.js failed and libopencv_$lib.a is missing"; exit 1; }
  done
  echo "=== opencv.js JS bindings failed (as in upstream's build), the OpenCV libraries libcimbar needs are built: going on"
fi

# 3. libcimbar's wasm build (USE_WASM=1), as package-wasm.sh; "install" copies the files to web/.
mkdir -p "$APP/build-wasm"
cd "$APP/build-wasm"
if [ ! -f CMakeCache.txt ]; then
  echo "=== configuring libcimbar"
  nice -n 19 emcmake cmake .. -DUSE_WASM=1 -DOPENCV_DIR="$APP/opencv4"
fi
echo "=== building libcimbar"
nice -n 19 make -j"$JOBS" install

ls -l "$APP/web/cimbar_js.js" "$APP/web/cimbar_js.wasm"
echo "=== build done $(date -u '+%Y-%m-%d %H:%M:%S') UTC"
