/**
 * Sender-side meter: counts the frames the sender really put on screen.
 *
 * frameShown(ts) is called with the requestAnimationFrame timestamp each time a NEW
 * frame is painted on the canvas. "Frames shown / s" = frame gaps / time spent in
 * those gaps, so a pause (Stop, then Start again) does not count.
 * Every 2 s while running (and on stop) the numbers are posted under the run code,
 * so the receiver can show them next to its own.
 */
const SendMeter = (() => {
  function create({ run, method, settings }) {
    let shown = 0;
    let gaps = 0; // frame-to-frame gaps while running
    let activeMs = 0; // total time of those gaps
    let lastTs = 0; // 0 = no previous frame in this running stretch
    let late = 0;
    let buildMs = 0;
    let builds = 0;
    let minGap = Infinity;
    let maxGap = 0;
    // 1-second window for the live number
    let winTs = 0;
    let winCount = 0;
    let liveFps = 0;
    let timer = null;

    function frameShown(ts) {
      if (lastTs) {
        const gap = ts - lastTs;
        gaps++;
        activeMs += gap;
        if (gap < minGap) minGap = gap;
        if (gap > maxGap) maxGap = gap;
      }
      lastTs = ts;
      shown++;
      if (!winTs) winTs = ts;
      winCount++;
      if (ts - winTs >= 1000) {
        liveFps = (winCount * 1000) / (ts - winTs);
        winTs = ts;
        winCount = 0;
      }
    }

    function built(ms) {
      buildMs += ms;
      builds++;
    }

    function stats() {
      const seconds = activeMs / 1000;
      return {
        method,
        settings,
        frames_shown: shown,
        seconds: round(seconds, 2),
        fps_shown: seconds > 0 ? round(gaps / seconds, 2) : 0,
        fps_target: settings.fps,
        late_ticks: late, // ticks where the next frame was not ready yet
        build_ms_avg: builds ? round(buildMs / builds, 1) : 0,
        gap_ms_min: gaps ? round(minGap, 1) : 0,
        gap_ms_max: round(maxGap, 1),
        screen: {
          window: window.innerWidth + "x" + window.innerHeight,
          dpr: window.devicePixelRatio,
          canvas: settings.canvas || "",
        },
        user_agent: navigator.userAgent,
        updated: new Date().toISOString(),
      };
    }

    function post() {
      return RunCode.post(run, "sender", stats());
    }

    return {
      frameShown,
      built,
      lateTick: () => late++,
      liveFps: () => liveFps,
      shown: () => shown,
      stats,
      start() {
        if (!timer) timer = setInterval(post, 2000);
      },
      stop() {
        if (timer) clearInterval(timer);
        timer = null;
        liveFps = 0;
        lastTs = 0;
        winTs = 0;
        winCount = 0;
        post();
      },
    };
  }

  function round(v, d) {
    const p = Math.pow(10, d);
    return Math.round(v * p) / p;
  }

  return { create };
})();
