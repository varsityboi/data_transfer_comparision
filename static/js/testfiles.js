/**
 * Seeded random test files. MUST match tools/testfiles.py byte for byte.
 *
 * xorshift32: each step gives one 32-bit number, written as 4 bytes little-endian.
 * The SHA-256 values below come from tools/testfiles.py; tests/check_vectors.js
 * checks that this generator gives the same bytes. The receiver uses these hashes
 * as the "known good" answer for the SHA-256 check.
 */
const TestFiles = (() => {
  const FILES = [
    {
      name: "rand-64k.bin",
      size: 64 * 1024,
      seed: 64,
      sha256: "722b9efb3ed7d7d788e36930f0ad924d2ab4f8fd815945c836c6531407a31ed8",
    },
    {
      name: "rand-256k.bin",
      size: 256 * 1024,
      seed: 256,
      sha256: "fe4bc5acce35b271d43dcf678b0b8e15ab20def3a19cedab00d8ac176c79772d",
    },
    {
      name: "rand-1m.bin",
      size: 1024 * 1024,
      seed: 1024,
      sha256: "ff3550f727b39eefb4373ed2e82923b989601355a5f272cff9406ede7f481bbd",
    },
  ];

  function find(name) {
    return FILES.find((f) => f.name === name) || null;
  }

  function generate(name) {
    const f = find(name);
    if (!f) throw new Error("Unknown test file: " + name);
    let x = (f.seed ^ 0x9e3779b9) >>> 0 || 1;
    const out = new Uint8Array(f.size);
    for (let i = 0; i < f.size; i += 4) {
      x = (x ^ (x << 13)) >>> 0;
      x = (x ^ (x >>> 17)) >>> 0;
      x = (x ^ (x << 5)) >>> 0;
      out[i] = x & 255;
      out[i + 1] = (x >>> 8) & 255;
      out[i + 2] = (x >>> 16) & 255;
      out[i + 3] = (x >>> 24) & 255;
    }
    return out;
  }

  return { FILES, find, generate };
})();

if (typeof module !== "undefined") module.exports = TestFiles;
