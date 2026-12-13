/**
 * Run codes and the small results API, shared by every sender and receiver page.
 * The sender makes a run code and puts it in the setup QR; both sides post their
 * numbers under that code, so Flask can join them.
 *
 * Write key: when the server has one, saving needs it. Each page asks for it once, when the
 * page loads (never during a transfer), and the browser remembers it (localStorage).
 * Test flag: a page opened with ?test=1 (the fake-camera tests) marks its results as a test run.
 */
const RunCode = (() => {
  // No 0/O or 1/I, so the code is easy to read off a screen.
  const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

  function make(length = 5) {
    const r = new Uint32Array(length);
    crypto.getRandomValues(r);
    let s = "";
    for (let i = 0; i < length; i++) s += ALPHABET[r[i] % ALPHABET.length];
    return s;
  }

  const KEY_STORE = "writeKey";
  const IS_TEST = new URLSearchParams(location.search).get("test") === "1";

  function savedKey() {
    return localStorage.getItem(KEY_STORE) || "";
  }

  // At page load: if the server wants a key and ours is missing or wrong, ask until it works or the user cancels.
  async function checkKey() {
    try {
      for (;;) {
        const res = await fetch("/api/key", { headers: { "X-Write-Key": savedKey() } });
        const k = await res.json();
        if (!k.needed || k.ok) return true;
        const typed = prompt(savedKey() ? "That write key didn't work. Try again:" : "Write key (needed to save results on this site):");
        if (typed === null) {
          console.warn("No write key: results from this page will not be saved.");
          return false;
        }
        localStorage.setItem(KEY_STORE, typed.trim());
      }
    } catch (e) {
      return false; // offline: posting will just fail later
    }
  }

  async function post(run, role, data) {
    try {
      const body = { run, role, data };
      if (IS_TEST) body.test = true;
      const res = await fetch("/api/results", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Write-Key": savedKey() },
        body: JSON.stringify(body),
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  async function get(run) {
    try {
      const res = await fetch("/api/results/" + encodeURIComponent(run));
      return res.ok ? await res.json() : null;
    } catch (e) {
      return null;
    }
  }

  checkKey();

  return { make, post, get };
})();
