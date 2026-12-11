"""Seeded random test files. MUST match static/js/testfiles.js byte for byte.

Each file is made by a xorshift32 generator. Every step gives one 32-bit number,
written as 4 bytes, little-endian. Same name -> same bytes, every time, on any machine.

Run it to print each file's SHA-256:
    python tools/testfiles.py
"""

import hashlib

MASK32 = 0xFFFFFFFF

FILES = [
    {"name": "rand-64k.bin", "size": 64 * 1024, "seed": 64},
    {"name": "rand-256k.bin", "size": 256 * 1024, "seed": 256},
    {"name": "rand-1m.bin", "size": 1024 * 1024, "seed": 1024},
]


def find(name):
    for f in FILES:
        if f["name"] == name:
            return f
    return None


def generate(name):
    f = find(name)
    if f is None:
        raise KeyError(name)
    x = (f["seed"] ^ 0x9E3779B9) & MASK32 or 1
    out = bytearray(f["size"])
    for i in range(0, f["size"], 4):
        x ^= (x << 13) & MASK32
        x ^= x >> 17
        x ^= (x << 5) & MASK32
        out[i : i + 4] = x.to_bytes(4, "little")
    return bytes(out)


if __name__ == "__main__":
    for f in FILES:
        print(f["name"], f["size"], hashlib.sha256(generate(f["name"])).hexdigest())
