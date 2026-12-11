/**
 * Proves the browser (JS) sender for method A gives byte-for-byte the same output
 * as the old Python sender. Vectors come from tools/make_vectors.py.
 *
 * Run:  node tests\check_vectors.js
 * Needs only Node (18+). No npm install.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const JS = (p) => path.join(ROOT, "static", p);

// Load the same files the browser loads.
global.Fountain = require(JS("js/qr/fountain.js"));
global.QRProtocol = require(JS("js/qr/protocol.js"));
global.TestFiles = require(JS("js/testfiles.js"));
vm.runInThisContext(fs.readFileSync(JS("vendor/qrcodegen.js"), "utf8")); // defines global qrcodegen
const fflate = require(JS("vendor/fflate.min.js"));
const QREncode = require(JS("js/qr/qr-encode.js"));
const crypto = require("crypto");

const sha256Hex = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hex = (b) => Buffer.from(b).toString("hex");

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, "vectors.json"), "utf8"));
let checks = 0;
let failures = 0;

function check(ok, what) {
  checks++;
  if (!ok) {
    failures++;
    console.log("  FAIL: " + what);
  }
}

function rows(mod) {
  const out = [];
  for (let y = 0; y < mod.size; y++) {
    let r = "";
    for (let x = 0; x < mod.size; x++) r += mod.dark[y * mod.size + x] ? "1" : "0";
    out.push(r);
  }
  return out;
}

// Build a QR the way segno does, from raw data codewords.
// segno quirk: after the terminator it adds 8 - (len % 8) zero bits, so when the
// data already ends on a byte boundary it adds one whole 0x00 byte before the
// standard 0xEC/0x11 filler. The bytes a reader gets are the same; only unused
// filler differs. Frames that fill the QR completely (all symbol frames) have no
// filler, so they match exactly.
function dataCodewords(bytes, version, ecl, segnoQuirk) {
  const QR = qrcodegen.QrCode;
  const cap = QR.getNumDataCodewords(version, ecl) * 8;
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(0b0100, 4); // byte mode
  put(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const dataEnd = bits.length;
  put(0, Math.min(4, cap - bits.length)); // terminator
  const padBits = segnoQuirk ? 8 - (bits.length % 8) : (8 - (bits.length % 8)) % 8;
  put(0, padBits);
  for (let i = 0; bits.length < cap; i++) put(i % 2 ? 0x11 : 0xec, 8);
  bits.length = cap;
  const cw = [];
  for (let i = 0; i < cap; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  return { cw, dataEnd };
}

function sameRows(mod, want, what) {
  const got = rows(mod);
  check(got.length === want.rows.length, what + ": QR size " + got.length + " vs " + want.rows.length);
  check(got.join("\n") === want.rows.join("\n"), what + ": QR modules differ");
  check(mod.mask === want.mask, what + ": mask " + mod.mask + " vs " + want.mask);
}

(async () => {
  check(QRProtocol.BLOCK_SIZE === vectors.block_size, "block size");

  for (const f of vectors.files) {
    console.log(f.name);
    const bytes = TestFiles.generate(f.name);
    check(bytes.length === f.size, "file size");
    check(sha256Hex(bytes) === f.file_sha256, "test file bytes (SHA-256) match Python generator");
    check(TestFiles.find(f.name).sha256 === f.file_sha256, "hard-coded SHA-256 in testfiles.js");

    const t = await QREncode.prepareTransfer(bytes, {
      filename: f.name,
      mimeType: "application/octet-stream",
      sessionId: vectors.session_id,
      gridDim: vectors.grid_dim,
      gzip: (b) => fflate.gzipSync(b, { level: 6 }),
      sha256Hex: async (b) => sha256Hex(b),
    });
    check(t.manifest.compressed === f.compressed, "compressed flag");
    check(t.manifest.data_size === f.data_size, "data size");
    check(t.k === f.num_blocks, "K (number of blocks): " + t.k + " vs " + f.num_blocks);

    const mjson = new TextDecoder().decode(QRProtocol.manifestJson(t.manifest, null));
    check(mjson === f.manifest_json, "manifest JSON");
    const mframe = QREncode.manifestFrame(t, false);
    check(hex(mframe) === f.manifest_frame_hex, "manifest frame bytes");

    let symOk = 0;
    for (const s of f.symbols) {
      const frame = QREncode.symbolFrame(t, s.seed);
      const ok = sha256Hex(frame) === s.sha256 && (!s.hex || hex(frame) === s.hex);
      check(ok, "symbol frame seed " + s.seed);
      if (ok) symOk++;
    }
    console.log("  symbol frames equal: " + symOk + " / " + f.symbols.length);

    const seeds = QREncode.frameSeeds(t, 1);
    check(seeds.join(",") === [...Array(t.cells).keys()].join(","), "data frame 1 carries seeds 0..cells-1");

    // QR module grids against segno (the old QR library).
    const symMask = QRProtocol.frameMask(QRProtocol.TYPE_SYMBOL);
    const manMask = QRProtocol.frameMask(QRProtocol.TYPE_MANIFEST);
    // Manifest QR has spare room, so it has filler: compare with segno's filler rule.
    const ours = QREncode.qrModules(mframe, manMask);
    const ecl = qrcodegen.QrCode.Ecc.LOW;
    const segnoCw = dataCodewords(mframe, ours.version, ecl, true);
    const oursCw = dataCodewords(mframe, ours.version, ecl, false);
    const segnoStyle = new qrcodegen.QrCode(ours.version, ecl, segnoCw.cw, manMask);
    const asMod = { size: segnoStyle.size, mask: segnoStyle.mask, dark: new Uint8Array(segnoStyle.size ** 2) };
    for (let y = 0; y < asMod.size; y++)
      for (let x = 0; x < asMod.size; x++) asMod.dark[y * asMod.size + x] = segnoStyle.getModule(x, y) ? 1 : 0;
    sameRows(asMod, f.qr.manifest, "manifest QR rebuilt with segno's filler rule");
    const sameData = (a, b, nbits) => {
      for (let i = 0; i < nbits; i++) if (((a[i >> 3] >> (7 - (i & 7))) & 1) !== ((b[i >> 3] >> (7 - (i & 7))) & 1)) return false;
      return true;
    };
    check(sameData(segnoCw.cw, oursCw.cw, segnoCw.dataEnd), "manifest QR: payload bits identical (only filler differs)");
    const plainOurs = new qrcodegen.QrCode(ours.version, ecl, oursCw.cw, manMask);
    let same = true;
    for (let y = 0; y < ours.size && same; y++)
      for (let x = 0; x < ours.size; x++) if (plainOurs.getModule(x, y) !== !!ours.dark[y * ours.size + x]) { same = false; break; }
    check(same, "manifest QR: our encoder = standard filler");
    sameRows(QREncode.qrModules(QREncode.symbolFrame(t, 0), symMask), f.qr.symbol_seed0, "symbol seed 0 QR");
    sameRows(QREncode.qrModules(QREncode.symbolFrame(t, t.k), symMask), f.qr.symbol_seedK, "symbol seed K QR");

    // The setup QR (manifest + run/method/grid extras) must still decode with the old protocol.js.
    const setup = QREncode.manifestFrame(
      Object.assign({}, t, { extras: { run: "TEST", method: "A", grid_dim: t.gridDim } })
    );
    const dec = QRProtocol.decodeFrame(setup, manMask);
    check(dec && dec.type === QRProtocol.TYPE_MANIFEST, "setup QR decodes as a v3 manifest");
    const parsed = dec && QRProtocol.parseManifest(dec.manifestJson);
    check(parsed && parsed.run === "TEST" && parsed.num_blocks === t.k, "setup QR keeps run code + K");
    const sv = QREncode.qrModules(setup, manMask);
    console.log("  setup QR: version " + sv.version + " (" + setup.length + " bytes)");

    // Round trip: the old JS decoder rebuilds the file from JS-made symbols.
    const decd = new Fountain.Decoder(t.k, t.manifest.block_size);
    for (let seed = t.k; !decd.done && seed < t.k * 4; seed++) {
      const d = QRProtocol.decodeFrame(QREncode.symbolFrame(t, seed), symMask);
      decd.addSymbol(d.seed, d.payload);
    }
    const rebuilt = decd.done ? decd.result().subarray(0, t.manifest.data_size) : null;
    check(rebuilt && sha256Hex(rebuilt) === f.file_sha256, "round trip with repair symbols only");
  }

  console.log("\n" + (checks - failures) + " / " + checks + " checks passed");
  process.exit(failures ? 1 : 0);
})();
