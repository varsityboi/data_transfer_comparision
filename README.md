# Screen → camera transfer speed comparison

A website that sends the same file from a laptop screen to a phone camera in 4 ways,
and measures the speed of each the same way. See [PLAN.md](PLAN.md) for the plan and decisions.

| Method | Status |
|---|---|
| A. QR grid + fountain code (protocol v3) | ✅ step 2 |
| B. normal cimbar | step 3 |
| C. cimbar grid (2 or 4 codes) | step 4 |
| D. cimbar with more colours / shapes | step 5 |

All frames are drawn and read in the browser. Flask only serves pages and keeps results.

## Setup (Windows PowerShell)

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python app.py              # http://127.0.0.1:5000
```

## Testing with the phone (cloudflared quick tunnel)

The phone camera needs HTTPS. A quick tunnel gives the laptop's Flask a temporary HTTPS address.

```powershell
winget install --id Cloudflare.cloudflared    # once; then open a new PowerShell window
cloudflared tunnel --url http://127.0.0.1:5000
```

It prints an address like `https://something-random.trycloudflare.com` (new each time).

- Laptop: open `http://127.0.0.1:5000/send/a` (or the tunnel address).
- Phone: open `https://<tunnel address>/receive/a`.

Use `127.0.0.1`, not `localhost`: Flask listens on IPv4 only. Keep `FLASK_DEBUG` off while
the tunnel is running, because the tunnel makes the site public.

## How a test run works

1. Laptop: pick a test file, grid and fps, press **Show setup QR**. The page shows a run code.
2. Phone: press **Start camera** and aim at the setup QR until it says "Setup read ✓".
3. Laptop: press **Start**. The clock starts at the first data frame the phone reads.
4. Phone: when the file is rebuilt and the SHA-256 check passes, the clock stops and the stats appear.
   Both sides post their numbers under the run code, so the phone also shows the fps the laptop really showed.

## Checks

```powershell
node tests\check_vectors.js            # JS sender == old Python sender, byte for byte
node tests\e2e.js a rand-64k.bin 15 3  # needs app.py running and Google Chrome
node tests\e2e.js b rand-256k.bin 15    # method B (normal cimbar)
node tests\e2e.js c rand-256k.bin 15    # method C (2 cimbar codes side by side)
node tests\faithful_b.js rand-64k.bin   # method B vs the official libcimbar web app (needs ..\libcimbar)
```

The end-to-end test uses a fake camera (headless Chrome), so it checks that everything works,
not real speed. To check that the old QR receiver still reads method A, run the old project's app on
port 5001 and set `$env:RECEIVER_URL = "http://127.0.0.1:5001/receive"` before `node tests\e2e.js a`.

To remake the vectors (uses the old project read-only, with its venv):

```powershell
D:\qr_sharing\qr_data_transfer\.venv\Scripts\python.exe -B tools\make_vectors.py
```

## Licences

- QR generator: Nayuki QR Code generator (MIT), `static/vendor/qrcodegen.js`.
- ZXing-C++ WASM reader (Apache-2.0), fflate (MIT), from the old project.
- libcimbar by sz3 (MPL-2.0, https://github.com/sz3/libcimbar), licence text in
  `static/vendor/cimbar/LICENSE`:
  - `static/vendor/cimbar/v0.6.9/`: the official v0.6.9 release WASM, **unchanged**
    (where it came from and its SHA-256 are in `SOURCE.md` there).
  - **Modified** copies of libcimbar web code. Each keeps the MPL header and lists what we changed:
    - `static/js/cimbar/cimbar-send.js` (from `web/send.js`)
    - `static/js/cimbar/cimbar-recv.js` (from `web/recv.js` and `web/zstd.js`)
    - `static/js/cimbar/cimbar-recv-worker.js` (from `web/recv-worker.js`)
  - These files stay under MPL-2.0 and open source. Any libcimbar C++ we change later
    (method D) will be too.
  - `cimbar-send-page.js` and `cimbar-recv-page.js` are our own code that calls them.
- Decimen (AGPL) was used for ideas only. None of its code is in this repo.
