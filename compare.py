"""Numbers for the /compare page, worked out from the saved runs.

Only complete runs count: both sides posted, the SHA-256 check passed, and not a test run.
For each method + file, every number is the median over those runs.
"""

from statistics import median


def is_complete(run):
    return bool(run["sender"]) and bool(run["receiver"]) and run["sha_ok"] is True


def _median(values):
    values = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return round(median(values), 2) if values else None


def summarise(runs):
    """runs from db.list_runs() -> one row per (method, file), sorted by method then file size."""
    groups = {}
    for r in runs:
        if is_complete(r):
            groups.setdefault((r["method"] or "?", r["file"] or "?"), []).append(r)

    rows = []
    for (method, file), group in groups.items():
        rec = [g["receiver"] for g in group]
        snd = [g["sender"] for g in group]
        rows.append({
            "method": method,
            "file": file,
            "file_size": group[0]["file_size"] or 0,
            "runs": len(group),
            "kbps": _median(r.get("kbps") for r in rec),
            "wire_kbps": _median(r.get("wire_kbps") for r in rec),
            "seconds": _median(r.get("seconds") for r in rec),
            "fps_shown": _median(s.get("fps_shown") for s in snd),
            "frames_read_ps": _median(r.get("frames_read_ps") for r in rec),
            "bytes_per_frame": _median(r.get("bytes_per_good_frame") for r in rec),
            "overhead": _median(r.get("overhead") for r in rec),
        })
    rows.sort(key=lambda row: (row["method"], row["file_size"], row["file"]))
    return rows


def status(run):
    """A short word for the recent-runs list."""
    if not run["receiver"]:
        return "sender only" if run["sender"] else "empty"
    if not run["sender"]:
        return "receiver only"
    if run["sha_ok"] is True:
        return "complete"
    return "SHA failed" if run["sha_ok"] is False else "no hash"
