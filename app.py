"""Flask app for the screen-to-camera speed comparison.

Flask only serves pages and static files, and keeps the speed results.
It never draws or reads frames: that all happens in the browser.

Run:  python app.py            -> http://127.0.0.1:5000
Debug (auto reload, local only): $env:FLASK_DEBUG = "1"; python app.py
"""

import hmac
import mimetypes
import os
import re

import compare
import db  # also loads .env, so WRITE_KEY below can come from there
from flask import Flask, abort, jsonify, redirect, render_template, request
from jinja2 import TemplateNotFound

# .wasm must be served as application/wasm for streaming compile.
mimetypes.add_type("application/wasm", ".wasm")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024  # results are small JSON

METHODS = {
    "a": "QR grid + fountain code",
    "b": "normal cimbar (mode B)",
    "c": "cimbar grid (2 codes at once)",
    "d": "cimbar with more colours / shapes",
}

RUN_RE = re.compile(r"^[A-Z0-9]{4,8}$")

# Saving results needs this key (sent as the X-Write-Key header) when it is set.
# Not set (local runs, tests): anyone may save. Reading results is always open.
WRITE_KEY = os.environ.get("WRITE_KEY", "").strip()


def _key_ok():
    if not WRITE_KEY:
        return True
    given = request.headers.get("X-Write-Key", "")
    return hmac.compare_digest(given.encode(), WRITE_KEY.encode())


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


@app.route("/compare")
def compare_page():
    """Median numbers per method and file, plus the latest runs. ?test=1 includes the test runs."""
    include_test = request.args.get("test") == "1"
    runs = db.list_runs(include_test=include_test)
    recent = [dict(r, status=compare.status(r)) for r in runs[:50]]
    rows = compare.summarise(runs)
    return render_template("compare.html", rows=rows, chart=compare.chart(rows), recent=recent,
                           include_test=include_test, using_neon=db.using_neon())


@app.route("/official/send")
def official_send():
    """cimbar.org's own sender page (libcimbar web/, v0.6.9), served unchanged from static/official/."""
    return redirect("/static/official/index.html")


@app.route("/official/recv")
def official_recv():
    """cimbar.org's own browser receiver page (libcimbar web/recv.html, v0.6.9), unchanged."""
    return redirect("/static/official/recv.html")


@app.route("/lab/<name>")
def lab(name):
    """Test pages that are not one of the 4 methods (e.g. the method C feasibility test)."""
    if not re.match(r"^[a-z0-9-]+$", name):
        abort(404)
    try:
        return render_template(f"lab_{name.replace('-', '_')}.html")
    except TemplateNotFound:
        abort(404)


@app.route("/api/key")
def check_key():
    """Lets a page ask, at load time, whether it needs a key and whether the one it has works."""
    return jsonify({"needed": bool(WRITE_KEY), "ok": _key_ok()})


@app.route("/api/results", methods=["POST"])
def post_result():
    if not _key_ok():
        return jsonify({"error": "wrong or missing write key"}), 401
    body = request.get_json(silent=True) or {}
    run = str(body.get("run", ""))
    role = body.get("role")
    data = body.get("data")
    if not RUN_RE.match(run) or role not in db.ROLES or not isinstance(data, dict):
        return jsonify({"error": "need run (4-8 A-Z/0-9), role (sender|receiver) and data {}"}), 400
    db.save(run, role, data, test=body.get("test") is True)
    return jsonify({"ok": True})


@app.route("/api/results/<run>")
def get_result(run):
    if not RUN_RE.match(run):
        abort(404)
    entry = db.get(run)
    if not entry:
        return jsonify({"error": "unknown run"}), 404
    return jsonify({"run": run, "sender": entry["sender"], "receiver": entry["receiver"]})


@app.route("/api/runs")
def list_runs():
    """All saved runs, newest first. ?test=1 also includes the fake-camera test runs."""
    return jsonify({"runs": db.list_runs(include_test=request.args.get("test") == "1")})


if __name__ == "__main__":
    # 127.0.0.1 only: the phone reaches it through the cloudflared tunnel.
    # Debug stays off by default, because the tunnel makes the page public.
    app.run(host="127.0.0.1", port=5000, debug=os.environ.get("FLASK_DEBUG") == "1")
