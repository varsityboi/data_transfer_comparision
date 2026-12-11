/**
 * Copied from the old project (D:\qr_sharing\qr_data_transfer\static\js\fountain.js).
 * Added in this project: makeBlocks() and encodeSymbol(), the encoder half, so the
 * sender can run in the browser. tests/check_vectors.js proves they match fountain.py.
 *
 * Browser LT fountain decoder. MUST mirror fountain.py exactly: the PRNG,
 * seed-mixing, robust soliton CDF and index selection have to produce the same
 * block indices for a given (seed, K) as the Python encoder.
 */
const Fountain = (() => {
  const MASK32 = 0xffffffff;

  function mixSeed(seed) {
    let x = (seed + 0x9e3779b9) >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x85ebca6b) >>> 0;
    x ^= x >>> 13;
    x = Math.imul(x, 0xc2b2ae35) >>> 0;
    x ^= x >>> 16;
    x = x >>> 0;
    return x === 0 ? 1 : x;
  }

  class PRNG {
    constructor(seed) {
      this.state = mixSeed(seed >>> 0);
    }
    nextU32() {
      let x = this.state;
      x = (x ^ ((x << 13) >>> 0)) >>> 0;
      x = (x ^ (x >>> 17)) >>> 0;
      x = (x ^ ((x << 5) >>> 0)) >>> 0;
      this.state = x >>> 0;
      return this.state;
    }
  }

  function solitonCdf(k, c = 0.03, delta = 0.05) {
    if (k <= 1) return [0, MASK32];

    const rho = new Array(k + 1).fill(0);
    rho[1] = 1.0 / k;
    for (let d = 2; d <= k; d++) rho[d] = 1.0 / (d * (d - 1));

    const tau = new Array(k + 1).fill(0);
    const r = c * Math.log(k / delta) * Math.sqrt(k);
    let pivot = r > 0 ? Math.floor(k / r) : 0;
    if (pivot > k) pivot = k;
    for (let d = 1; d < pivot; d++) tau[d] = r / (d * k);
    if (pivot >= 1 && pivot <= k) tau[pivot] = (r * Math.log(r / delta)) / k;

    let beta = 0;
    for (let d = 1; d <= k; d++) beta += rho[d] + tau[d];

    const cdf = new Array(k + 1).fill(0);
    let cum = 0;
    for (let d = 1; d <= k; d++) {
      cum += (rho[d] + tau[d]) / beta;
      let scaled = Math.floor(cum * 4294967296.0);
      cdf[d] = scaled < MASK32 ? scaled : MASK32;
    }
    cdf[k] = MASK32;
    return cdf;
  }

  function sampleDegree(prng, k, cdf) {
    if (k <= 1) return 1;
    const u = prng.nextU32();
    let lo = 1;
    let hi = k;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (u < cdf[mid]) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  function symbolIndices(seed, k, cdf) {
    // Systematic: seeds 0..k-1 each carry exactly one source block (degree 1);
    // seeds >= k are LT repair symbols. Must match fountain.py exactly.
    if (seed < k) return new Set([seed]);
    const prng = new PRNG(seed);
    let d = sampleDegree(prng, k, cdf);
    if (d > k) d = k;
    const chosen = new Set();
    while (chosen.size < d) {
      chosen.add(prng.nextU32() % k);
    }
    return chosen;
  }

  function xorInto(dst, src) {
    for (let i = 0; i < dst.length; i++) dst[i] ^= src[i];
  }

  // ---- Encoder half (mirrors fountain.py make_blocks / encode_symbol) ----

  // Split data into blockSize blocks; the last one is zero-padded.
  function makeBlocks(data, blockSize) {
    const k = Math.max(1, Math.ceil(data.length / blockSize));
    const blocks = [];
    for (let i = 0; i < k; i++) {
      const block = new Uint8Array(blockSize);
      block.set(data.subarray(i * blockSize, Math.min(data.length, (i + 1) * blockSize)));
      blocks.push(block);
    }
    return blocks;
  }

  // XOR the seed-selected blocks into one symbol payload.
  function encodeSymbol(seed, blocks, cdf) {
    const out = new Uint8Array(blocks[0].length);
    for (const i of symbolIndices(seed, blocks.length, cdf)) xorInto(out, blocks[i]);
    return out;
  }

  /** Incremental peeling decoder. */
  class Decoder {
    constructor(k, blockSize) {
      this.k = k;
      this.blockSize = blockSize;
      this.cdf = solitonCdf(k);
      this.solved = new Array(k).fill(null);
      this.solvedCount = 0;
      this.byBlock = Array.from({ length: k }, () => []); // block -> symbols
      this.seen = new Set();
    }

    get done() {
      return this.solvedCount === this.k;
    }

    addSymbol(seed, payload) {
      if (this.seen.has(seed)) return;
      this.seen.add(seed);

      const indices = symbolIndices(seed, this.k, this.cdf);
      const data = Uint8Array.from(payload);

      // Reduce by already-solved blocks.
      for (const i of Array.from(indices)) {
        if (this.solved[i]) {
          xorInto(data, this.solved[i]);
          indices.delete(i);
        }
      }

      if (indices.size === 0) return; // redundant
      if (indices.size === 1) {
        const i = indices.values().next().value;
        this._solve(i, data);
        return;
      }

      const sym = { indices, data };
      for (const i of indices) this.byBlock[i].push(sym);
    }

    _solve(index, data) {
      if (this.solved[index]) return;
      this.solved[index] = data;
      this.solvedCount++;

      // Ripple: reduce every symbol that references this block.
      const stack = [index];
      while (stack.length) {
        const bi = stack.pop();
        const value = this.solved[bi];
        const dependents = this.byBlock[bi];
        this.byBlock[bi] = [];
        for (const sym of dependents) {
          if (!sym.indices.has(bi)) continue;
          xorInto(sym.data, value);
          sym.indices.delete(bi);
          if (sym.indices.size === 1) {
            const j = sym.indices.values().next().value;
            sym.indices.clear();
            if (!this.solved[j]) {
              this.solved[j] = sym.data;
              this.solvedCount++;
              stack.push(j);
            }
          }
        }
      }
    }

    result() {
      if (!this.done) return null;
      const out = new Uint8Array(this.k * this.blockSize);
      for (let i = 0; i < this.k; i++) out.set(this.solved[i], i * this.blockSize);
      return out;
    }
  }

  return { mixSeed, PRNG, solitonCdf, symbolIndices, makeBlocks, encodeSymbol, Decoder };
})();

if (typeof module !== "undefined") module.exports = Fountain;
