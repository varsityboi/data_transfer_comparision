/**
 * The shared speed meter. Every receiver (methods A, B, C, D) feeds it the same events,
 * so every method is measured the same way (see PLAN.md, "The speed meter").
 *
 *   m.scanStarted(cameraInfo)       camera is running
 *   m.cameraFrame()                 a camera frame was presented (for camera fps)
 *   m.setup({...})                  setup QR read: run code, file, sizes, units needed
 *   m.frame({ units, useful, bytes })  one camera frame was decoded:
 *                                   units  = valid data units in it (QR symbols / cimbar chunks)
 *                                   useful = units not seen before
 *                                   bytes  = payload bytes in those units
 *   m.progress(fraction)            0..1 of the file
 *   m.look(kind)                    what one decode attempt saw, for the scan-mode border:
 *                                   "data" (decoded), "found" (code found, no data) or "none"
 *   m.extra(label, value)           method-specific lines for the stats
 *   m.updateSetup({...})            fill in setup values only known later (wireSize, unitsNeeded)
 *   await m.finish(fileBytes)       file rebuilt: hashes it; clock stops when SHA-256 passes
 *   await m.report()                posts the result under the run code, fetches the sender's numbers
 *
 * Clock: starts at the first DATA frame read after the setup QR, stops when the
 * SHA-256 check passes. Same rule for all methods.
 */
const Meter = (() => {
  let current = null; // the page's meter (one run at a time), read by scan.js for its top line

  function create({ method }) {
    const s = {
      method,
      camera: null,
      setup: null,
      scanStartTs: 0,
      setupTs: 0,
      t0: 0, // first data frame
      t1: 0, // SHA-256 passed (or failed)
      camFrames: 0,
      camFramesInClock: 0,
      decoded: 0, // camera frames decoded, all
      decodedInClock: 0,
      goodFrames: 0, // decoded frames with >= 1 valid data unit
      units: 0,
      useful: 0,
      bytes: 0,
      progress: 0,
      fileSize: 0,
      sha: null,
      shaOk: null,
      extras: [],
      sender: null,
      look: { data: 0, found: 0, none: 0 }, // last time (ms) each kind was seen
    };

    const now = () => performance.now();
    const clockRunning = () => s.t0 && !s.t1;

    function elapsed() {
      if (!s.t0) return 0;
      return ((s.t1 || now()) - s.t0) / 1000;
    }

    const api = {
      state: s,
      elapsed,

      scanStarted(cameraInfo) {
        s.camera = cameraInfo;
        s.scanStartTs = now();
      },

      cameraFrame() {
        s.camFrames++;
        if (clockRunning()) s.camFramesInClock++;
      },

      setup(info) {
        // info: { run, filename, fileSize, wireSize, unitsNeeded, unitName, expectedSha }
        if (s.setup) return;
        s.setup = info;
        s.setupTs = now();
      },

      // Fill in setup values only known later (e.g. cimbar's compressed size, at the end).
      updateSetup(fields) {
        if (s.setup) Object.assign(s.setup, fields);
      },

      frame({ units = 0, useful = 0, bytes = 0 } = {}) {
        if (s.t1) return;
        s.decoded++;
        if (units > 0 && s.setup && !s.t0) s.t0 = now();
        if (!clockRunning()) return;
        s.decodedInClock++;
        if (units > 0) s.goodFrames++;
        s.units += units;
        s.useful += useful;
        s.bytes += bytes;
      },

      look(kind) {
        if (kind in s.look) s.look[kind] = now();
      },

      progress(fraction) {
        s.progress = Math.max(0, Math.min(1, fraction));
      },

      extra(label, value) {
        const i = s.extras.findIndex((e) => e[0] === label);
        if (i >= 0) s.extras[i][1] = value;
        else s.extras.push([label, value]);
      },

      async finish(fileBytes) {
        s.fileSize = fileBytes.length;
        s.sha = await sha256Hex(fileBytes);
        const want = s.setup && s.setup.expectedSha;
        s.shaOk = want ? s.sha === want : null;
        s.t1 = now();
        if (s.shaOk) s.progress = 1;
        return s.shaOk;
      },

      result() {
        const secs = elapsed();
        // a value that is (or contains) the name of a file that isn't one of our test files
        const ownName = (v) => {
          const n = st.filename;
          return !!n && String(v).includes(n) && !(typeof TestFiles !== "undefined" && TestFiles.find(n));
        };
        const st = s.setup || {};
        return {
          method: s.method,
          run: st.run || null,
          // test files by name; anything else is someone's own file: its name stays on the phone
          file: st.filename ? (ownName(st.filename) ? "own file" : st.filename) : null,
          file_size: s.fileSize || st.fileSize || 0,
          wire_size: st.wireSize || 0,
          sha256: s.sha,
          sha_ok: s.shaOk,
          seconds: round(secs, 3),
          seconds_since_scan: s.t1 ? round((s.t1 - s.scanStartTs) / 1000, 3) : null,
          kbps: secs > 0 ? round((s.fileSize || st.fileSize || 0) / 1024 / secs, 2) : 0,
          wire_kbps: secs > 0 ? round((st.wireSize || 0) / 1024 / secs, 2) : 0,
          frames_read: s.decodedInClock,
          frames_read_ps: secs > 0 ? round(s.decodedInClock / secs, 2) : 0,
          good_frames: s.goodFrames,
          good_frames_ps: secs > 0 ? round(s.goodFrames / secs, 2) : 0,
          bytes_per_good_frame: s.goodFrames ? Math.round(s.bytes / s.goodFrames) : 0,
          units_received: s.units,
          units_useful: s.useful,
          units_needed: st.unitsNeeded || 0,
          unit_name: st.unitName || "units",
          duplicates: s.units - s.useful,
          overhead: st.unitsNeeded ? round(s.useful / st.unitsNeeded, 3) : null,
          camera: Object.assign({}, s.camera, {
            measured_fps: secs > 0 ? round(s.camFramesInClock / secs, 2) : null,
          }),
          // the phone shows the real name; the server gets "own file" in its place
          extras: Object.fromEntries(s.extras.map(([k, v]) => [k, typeof v === "string" && ownName(v) ? "own file" : v])),
          user_agent: navigator.userAgent,
          finished: new Date().toISOString(),
        };
      },

      // Pairs for the live panel while receiving.
      live() {
        const secs = elapsed();
        const st = s.setup;
        const rows = [];
        rows.push(["Setup", st ? "✓ run " + st.run + " · " + st.filename : "waiting for setup QR…"]);
        rows.push(["Clock", s.t0 ? secs.toFixed(1) + " s" : st ? "starts at first data frame" : "—"]);
        rows.push(["Progress", (s.progress * 100).toFixed(1) + "%"]);
        rows.push(["Frames read / s", secs > 0 ? (s.decodedInClock / secs).toFixed(1) : "—"]);
        rows.push(["Good frames / s", secs > 0 ? (s.goodFrames / secs).toFixed(1) : "—"]);
        if (st && st.unitsNeeded) {
          rows.push([cap(st.unitName) + " useful / needed", s.useful + " / " + st.unitsNeeded]);
        }
        rows.push(["Camera", cameraText(s.camera, secs > 0 ? s.camFramesInClock / secs : 0)]);
        for (const e of s.extras) rows.push(e);
        return rows;
      },

      // Pairs for the final summary (also the "Copy stats" text).
      summary() {
        const r = api.result();
        const snd = s.sender;
        const rows = [
          ["Method", r.method],
          ["Run code", r.run || "—"],
          ["File", (r.file || "—") + " (" + formatSize(r.file_size) + ")"],
          ["SHA-256 check", r.sha_ok === true ? "PASS" : r.sha_ok === false ? "FAIL" : "no known hash"],
          ["Transfer time", r.seconds.toFixed(2) + " s (first data frame → " + (s.setup && s.setup.expectedSha ? "SHA-256 OK)" : "file rebuilt)")],
          ["Speed", r.kbps.toFixed(2) + " KB/s"],
          ["Wire speed", r.wire_kbps.toFixed(2) + " KB/s (" + formatSize(r.wire_size) + " sent)"],
          ["Frames shown / s (sender)", snd ? snd.fps_shown + " (target " + snd.fps_target + ")" : "not reported"],
          ["Frames read / s", r.frames_read_ps + " (" + r.frames_read + " frames)"],
          ["Good frames / s", r.good_frames_ps + " (" + r.good_frames + " frames)"],
          ["Bytes per good frame", String(r.bytes_per_good_frame)],
          [
            "Overhead",
            r.overhead != null
              ? r.overhead.toFixed(3) + "× (" + r.units_useful + " useful / " + r.units_needed + " needed " + r.unit_name + ")"
              : "—",
          ],
          ["Duplicates", r.duplicates + " " + r.unit_name],
          ["Camera", cameraText(r.camera, r.camera.measured_fps)],
          ["Camera start → done", r.seconds_since_scan != null ? r.seconds_since_scan.toFixed(2) + " s" : "—"],
        ];
        if (snd) {
          rows.push(["Sender", (snd.settings && snd.settings.grid ? snd.settings.grid + " grid · " : "") +
            "late ticks " + snd.late_ticks + " · build " + snd.build_ms_avg + " ms · screen " +
            (snd.screen ? snd.screen.canvas + " px, dpr " + snd.screen.dpr : "")]);
        }
        for (const e of s.extras) rows.push(e);
        return rows;
      },

      text() {
        return (
          "Speed test stats (" + new Date().toISOString() + ")\n" +
          api.summary().map(([k, v]) => k + ": " + v).join("\n")
        );
      },

      // Post our result, then fetch the sender's numbers for the same run code.
      async report() {
        const r = api.result();
        if (!r.run) return null;
        await RunCode.post(r.run, "receiver", r);
        const both = await RunCode.get(r.run);
        s.sender = both && both.sender ? both.sender : null;
        return s.sender;
      },
    };
    return api;
  }

  async function sha256Hex(bytes) {
    const h = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function cameraText(c, measured) {
    if (!c) return "—";
    let t = c.width + "×" + c.height + " @ " + (c.fps ? Math.round(c.fps) : "?") + " fps";
    if (measured) t += " (measured " + Number(measured).toFixed(1) + ")";
    if (c.zoom && c.zoom !== 1) t += " · zoom " + Number(c.zoom).toFixed(1) + "×";
    if (c.focusMode) t += " · focus " + c.focusMode + " · exposure " + c.exposureMode;
    if (c.label) t += " · " + c.label + (c.pick === "best" ? " (best of all)" : " (facingMode)");
    return t;
  }

  function formatSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(2) + " MB";
  }

  function round(v, d) {
    const p = Math.pow(10, d);
    return Math.round(v * p) / p;
  }

  function cap(w) {
    return w ? w[0].toUpperCase() + w.slice(1) : w;
  }

  return {
    create: (opts) => (current = create(opts)),
    sha256Hex,
    formatSize,
    get current() {
      return current;
    },
  };
})();
