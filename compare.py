"""Numbers for the /compare page, worked out from the saved runs.

Only complete runs count: both sides posted, the SHA-256 check passed, and not a test run.
For each method + file, every number is the median over those runs.
"""

import math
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


# ---------------------------------------------------------------- bar chart (SVG, no library)

METHOD_ORDER = ["A", "B", "C", "D"]  # each method keeps its own colour, whatever is shown


def _nice_max(value):
    """Round the top of the axis up to a tidy number (e.g. 42 -> 50, 274.8 -> 300)."""
    if value <= 0:
        return 1
    power = 10 ** math.floor(math.log10(value))
    for m in (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10):
        if m * power >= value:
            return round(m * power, 10)
    return 10 * power


def _bar_path(x, y, w, h, r=4):
    """A bar with 4px rounded top corners, sitting flat on the baseline."""
    r = min(r, w / 2, h)
    return (f"M{x:.1f},{y + h:.1f} V{y + r:.1f} Q{x:.1f},{y:.1f} {x + r:.1f},{y:.1f} "
            f"H{x + w - r:.1f} Q{x + w:.1f},{y:.1f} {x + w:.1f},{y + r:.1f} V{y + h:.1f} Z")


def chart(rows, width=900, height=300):
    """Median KB/s as grouped bars: one group per file (smallest first), one bar per method."""
    rows = [r for r in rows if r["kbps"] is not None]
    if not rows:
        return None
    files = sorted({(r["file_size"], r["file"]) for r in rows})
    seen = {r["method"] for r in rows}
    methods = [m for m in METHOD_ORDER if m in seen] + sorted(seen - set(METHOD_ORDER))

    left, right, top, bottom = 56, 12, 12, 36
    plot_w, plot_h = width - left - right, height - top - bottom
    y_max = _nice_max(max(r["kbps"] for r in rows))
    group_w = plot_w / len(files)
    bar_w = min(56, group_w * 0.75 / len(methods))
    gap = 2  # surface gap between bars next to each other

    bars = []
    for gi, (_, file) in enumerate(files):
        start = left + gi * group_w + (group_w - len(methods) * bar_w) / 2
        for mi, method in enumerate(methods):
            row = next((r for r in rows if r["file"] == file and r["method"] == method), None)
            if row is None:
                continue
            h = max(plot_h * row["kbps"] / y_max, 1)
            x = start + mi * bar_w + gap / 2
            bars.append({"path": _bar_path(x, top + plot_h - h, bar_w - gap, h), "method": method,
                         "tip": f"Method {method} · {file}: {row['kbps']} KB/s (median of {row['runs']} runs)"})

    ticks = [{"y": top + plot_h - plot_h * i / 4, "label": f"{round(y_max * i / 4, 2):g}"} for i in range(5)]
    labels = [{"x": left + (gi + 0.5) * group_w, "text": file} for gi, (_, file) in enumerate(files)]
    return {"width": width, "height": height, "left": left, "right": width - right,
            "baseline": top + plot_h, "bars": bars, "ticks": ticks, "labels": labels, "methods": methods}
