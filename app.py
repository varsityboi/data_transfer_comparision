"""Flask app for the screen-to-camera speed comparison.

Flask only serves pages and static files, and keeps the speed results.
It never draws or reads frames: that all happens in the browser.

Run:  python app.py            -> http://127.0.0.1:5000
Debug (auto reload, local only): $env:FLASK_DEBUG = "1"; python app.py
"""

import mimetypes
import os
import re
import time

from flask import Flask, abort, jsonify, render_template, request
from jinja2 import TemplateNotFound

# .wasm must be served as application/wasm for streaming compile.
mimetypes.add_type("application/wasm", ".wasm")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024  # results are small JSON

METHODS = {
    "a": "QR grid + fountain code",
    "b": "normal cimbar (mode B)",
    "c": "cimbar grid (2 codes at once)",
}

RUN_RE = re.compile(r"^[A-Z0-9]{4,8}$")
ROLES = ("sender", "receiver")

# Step 2: results live in memory (lost on restart). Step 6 moves them to Neon.
# run code -> {"sender": {...}, "receiver": {...}, "updated": unix time}
_results = {}
MAX_RUNS = 500


@app.route("/")
def index():
    return render_template("index.html", methods=METHODS)


def _method_page(kind, method):
    """Render send_<m>.html / receive_<m>.html; 404 if the method or page doesn't exist yet."""
    if method not in METHODS:
        abort(404)
    try:
        return render_template(f"{kind}_{method}.html", method=method, method_name=METHODS[method])
    except TemplateNotFound:
        abort(404)


@app.route("/send/<method>")
def send(method):
    return _method_page("send", method)


@app.route("/receive/<method>")
def receive(method):
    return _method_page("receive", method)


@app.route("/lab/<name>")
def lab(name):
    """Test pages that are not one of the 4 methods (e.g. the method C feasibility test)."""
    if not re.match(r"^[a-z0-9-]+$", name):
        abort(404)
    try:
        return render_template(f"lab_{name.replace('-', '_')}.html")
    except TemplateNotFound:
        abort(404)


@app.route("/api/results", methods=["POST"])
def post_result():
    body = request.get_json(silent=True) or {}
    run = str(body.get("run", ""))
    role = body.get("role")
    data = body.get("data")
    if not RUN_RE.match(run) or role not in ROLES or not isinstance(data, dict):
        return jsonify({"error": "need run (4-8 A-Z/0-9), role (sender|receiver) and data {}"}), 400
    if run not in _results and len(_results) >= MAX_RUNS:
        oldest = min(_results, key=lambda r: _results[r]["updated"])
        del _results[oldest]
    entry = _results.setdefault(run, {})
    entry[role] = data
    entry["updated"] = time.time()
    return jsonify({"ok": True})


@app.route("/api/results/<run>")
def get_result(run):
    entry = _results.get(run)
    if not entry:
        return jsonify({"error": "unknown run"}), 404
    return jsonify({"run": run, "sender": entry.get("sender"), "receiver": entry.get("receiver")})


if __name__ == "__main__":
    # 127.0.0.1 only: the phone reaches it through the cloudflared tunnel.
    # Debug stays off by default, because the tunnel makes the page public.
    app.run(host="127.0.0.1", port=5000, debug=os.environ.get("FLASK_DEBUG") == "1")
