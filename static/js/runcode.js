/**
 * Run codes and the small results API, shared by every sender and receiver page.
 * The sender makes a run code and puts it in the setup QR; both sides post their
 * numbers under that code, so Flask can join them.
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

  async function post(run, role, data) {
    try {
      const res = await fetch("/api/results", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run, role, data }),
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

  return { make, post, get };
})();
