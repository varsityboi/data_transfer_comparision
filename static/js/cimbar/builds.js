/**
 * Which cimbar WASM build a page (or worker) uses:
 *   default      -> the official v0.6.9 release (static/vendor/cimbar/v0.6.9/)
 *   ?wasm=ours   -> our own Docker build (static/vendor/cimbar/ourbuild-v0.6.9/)
 * Pages and workers read it from their own URL; pages pass it on to their workers with worker().
 * Loaded by the cimbar send / receive pages and imported by both cimbar workers.
 */
var CimbarBuilds = (function () {
  const BUILDS = {
    "v0.6.9": { dir: "/static/vendor/cimbar/v0.6.9/", js: "cimbar_js.2026-11-18T0531.js", name: "official v0.6.9" },
    ours: { dir: "/static/vendor/cimbar/ourbuild-v0.6.9/", js: "cimbar_js.js", name: "our build of v0.6.9" },
  };
  const m = /[?&]wasm=([^&]+)/.exec(self.location.search || "");
  const key = m && BUILDS[decodeURIComponent(m[1])] ? decodeURIComponent(m[1]) : "v0.6.9";
  const build = BUILDS[key];

  return {
    key,
    build,
    // a worker script URL that carries the same build choice
    worker: (url) => url + "?wasm=" + encodeURIComponent(key),
    // pages: load the build's main-thread script (window.Module must be set before)
    load: function () {
      const s = document.createElement("script");
      s.src = build.dir + build.js;
      document.body.appendChild(s);
    },
  };
})();
