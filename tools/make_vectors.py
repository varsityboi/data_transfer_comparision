"""Make test vectors from the OLD Python sender, for tests/check_vectors.js.

It imports encoder.py, fountain.py and protocol.py from the old project (read only)
and writes tests/vectors.json: for each seeded test file, the manifest, symbol
frames for many seeds, and the QR module grids (from segno).

Run it with the old project's venv (it has segno, numpy, Pillow), and -B so no
.pyc files are written into the old project:

    D:\\qr_sharing\\qr_data_transfer\\.venv\\Scripts\\python.exe -B tools\\make_vectors.py
"""

import hashlib
import json
import os
import sys

OLD = os.environ.get("OLD_QR_PROJECT", r"D:\qr_sharing\qr_data_transfer")
sys.path.insert(0, OLD)
sys.dont_write_bytecode = True

import segno  # noqa: E402

import encoder  # noqa: E402  (old project)
import fountain  # noqa: E402  (old project)
import protocol  # noqa: E402  (old project)

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import testfiles  # noqa: E402

SESSION_ID = 0x12345678
GRID_DIM = 3
OUT = os.path.join(HERE, "..", "tests", "vectors.json")


def matrix_rows(frame_bytes, mask):
    # Same call as the old encoder._qr_image.
    qr = segno.make(frame_bytes, mode="byte", error="l", mask=mask)
    return {
        "version": qr.version,
        "error": qr.error,
        "rows": ["".join("1" if v else "0" for v in row) for row in qr.matrix],
    }


def seeds_for(k):
    s = {0, 1, 2, k - 1, k, k + 1, k + 2, 2 * k, 3 * k + 7}
    s.update(k + i * 37 for i in range(20))
    s.update(range(GRID_DIM * GRID_DIM))  # all of data frame 1
    return sorted(x for x in s if x >= 0)


def main():
    assert protocol.IM_MASK, "old project must be on protocol v3"
    out = {
        "note": "Made by tools/make_vectors.py from the old Python sender. Do not edit.",
        "old_project": OLD,
        "session_id": SESSION_ID,
        "grid_dim": GRID_DIM,
        "block_size": protocol.BLOCK_SIZE,
        "files": [],
    }
    for f in testfiles.FILES:
        raw = testfiles.generate(f["name"])
        t = encoder.prepare_file(f["name"], raw, "application/octet-stream", image_quality=None, grid_dim=GRID_DIM)
        t.session_id = SESSION_ID
        m = t.manifest
        manifest_json = m.to_json()
        manifest_frame = protocol.encode_manifest_frame(SESSION_ID, manifest_json)

        symbols = []
        for seed in seeds_for(t.num_blocks):
            payload = fountain.encode_symbol(seed, t.blocks, t.cdf, t.block_size)
            frame = protocol.encode_symbol_frame(SESSION_ID, seed, t.num_blocks, payload)
            entry = {"seed": seed, "sha256": hashlib.sha256(frame).hexdigest()}
            if seed in (0, t.num_blocks):
                entry["hex"] = frame.hex()
            symbols.append(entry)

        first_symbol = protocol.encode_symbol_frame(
            SESSION_ID, 0, t.num_blocks, fountain.encode_symbol(0, t.blocks, t.cdf, t.block_size)
        )
        repair_symbol = protocol.encode_symbol_frame(
            SESSION_ID, t.num_blocks, t.num_blocks,
            fountain.encode_symbol(t.num_blocks, t.blocks, t.cdf, t.block_size),
        )
        sym_mask = protocol.frame_mask(protocol.TYPE_SYMBOL)
        out["files"].append({
            "name": f["name"],
            "size": len(raw),
            "file_sha256": hashlib.sha256(raw).hexdigest(),
            "compressed": m.compressed,
            "data_size": m.data_size,
            "num_blocks": t.num_blocks,
            "manifest_json": manifest_json.decode("utf-8"),
            "manifest_frame_hex": manifest_frame.hex(),
            "symbols": symbols,
            "qr": {
                "manifest": dict(matrix_rows(manifest_frame, protocol.frame_mask(protocol.TYPE_MANIFEST)), mask=protocol.frame_mask(protocol.TYPE_MANIFEST)),
                "symbol_seed0": dict(matrix_rows(first_symbol, sym_mask), mask=sym_mask),
                "symbol_seedK": dict(matrix_rows(repair_symbol, sym_mask), mask=sym_mask),
            },
        })
        print(f["name"], "K =", t.num_blocks, "compressed =", m.compressed, "symbols =", len(symbols))

    with open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(out, fh, indent=1)
    print("wrote", os.path.normpath(OUT))


if __name__ == "__main__":
    main()
