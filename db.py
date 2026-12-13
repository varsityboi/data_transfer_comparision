"""Where the speed results are kept.

- DATABASE_URL set (in .env on the laptop, or in Render's settings): Neon Postgres.
- DATABASE_URL not set: a plain dict in memory (lost on restart). Used by local runs and the tests.

One row per run code. A few plain columns to sort and filter by, plus the full
sender and receiver stats as JSON, so nothing the meters report is lost.
"""

import os
import time
from datetime import datetime, timezone

from dotenv import load_dotenv

load_dotenv()  # reads .env if there is one; never fails if there isn't

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
ROLES = ("sender", "receiver")

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    run        text PRIMARY KEY,
    method     text,
    file       text,
    file_size  bigint,
    kbps       double precision,
    sha_ok     boolean,
    test       boolean NOT NULL DEFAULT false,
    sender     jsonb,
    receiver   jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
)
"""


def _columns(role, data):
    """The plain columns taken from one post. Speed and the SHA check only come from the receiver."""
    rec = role == "receiver"
    return {
        "method": data.get("method"),
        "file": data.get("file") if rec else None,
        "file_size": data.get("file_size") if rec else None,
        "kbps": data.get("kbps") if rec else None,
        "sha_ok": data.get("sha_ok") if rec else None,
    }


# ---------------------------------------------------------------- in memory

_mem = {}  # run -> row dict, same keys as the table
MAX_MEM_RUNS = 500


def _mem_save(run, role, data, test):
    if run not in _mem and len(_mem) >= MAX_MEM_RUNS:
        del _mem[min(_mem, key=lambda r: _mem[r]["updated_at"])]
    row = _mem.setdefault(run, {"run": run, "test": False, "sender": None, "receiver": None,
                                "created_at": time.time()})
    for key, value in _columns(role, data).items():
        if value is not None:
            row[key] = value
    row[role] = data
    row["test"] = row["test"] or test
    row["updated_at"] = time.time()


# ---------------------------------------------------------------- Neon

_schema_ready = False


def _connect():
    """One short connection per call: simple, and fine for a few posts a second."""
    global _schema_ready
    import psycopg  # only needed when DATABASE_URL is set

    conn = psycopg.connect(DATABASE_URL, autocommit=True)
    if not _schema_ready:
        conn.execute(SCHEMA)
        _schema_ready = True
    return conn


def _pg_save(run, role, data, test):
    from psycopg.types.json import Jsonb

    cols = _columns(role, data)
    # role is "sender" or "receiver" (checked in save), so it is safe to put in the SQL text.
    sql = f"""
        INSERT INTO runs (run, method, file, file_size, kbps, sha_ok, test, {role})
        VALUES (%(run)s, %(method)s, %(file)s, %(file_size)s, %(kbps)s, %(sha_ok)s, %(test)s, %(data)s)
        ON CONFLICT (run) DO UPDATE SET
            method     = COALESCE(EXCLUDED.method, runs.method),
            file       = COALESCE(EXCLUDED.file, runs.file),
            file_size  = COALESCE(EXCLUDED.file_size, runs.file_size),
            kbps       = COALESCE(EXCLUDED.kbps, runs.kbps),
            sha_ok     = COALESCE(EXCLUDED.sha_ok, runs.sha_ok),
            test       = runs.test OR EXCLUDED.test,
            {role}     = EXCLUDED.{role},
            updated_at = now()
    """
    with _connect() as conn:
        conn.execute(sql, {**cols, "run": run, "test": test, "data": Jsonb(data)})


LIST_COLUMNS = ("run", "method", "file", "file_size", "kbps", "sha_ok", "test",
                "sender", "receiver", "created_at", "updated_at")


def _iso(t):
    """Unix time (memory) or datetime (Postgres) -> ISO text, so both look the same in JSON."""
    if isinstance(t, (int, float)):
        t = datetime.fromtimestamp(t, timezone.utc)
    return t.isoformat()


def _pg_list(limit, include_test):
    sql = f"SELECT {', '.join(LIST_COLUMNS)} FROM runs"
    if not include_test:
        sql += " WHERE NOT test"
    sql += " ORDER BY created_at DESC LIMIT %s"
    with _connect() as conn:
        return [dict(zip(LIST_COLUMNS, row)) for row in conn.execute(sql, (limit,))]


def _pg_get(run):
    with _connect() as conn:
        row = conn.execute("SELECT sender, receiver FROM runs WHERE run = %s", (run,)).fetchone()
    return None if row is None else {"sender": row[0], "receiver": row[1]}


# ---------------------------------------------------------------- what app.py uses

def using_neon():
    return bool(DATABASE_URL)


def save(run, role, data, test=False):
    """Store one side's stats under the run code (a later post from the same side replaces it)."""
    if role not in ROLES:
        raise ValueError("role must be sender or receiver")
    if using_neon():
        _pg_save(run, role, data, bool(test))
    else:
        _mem_save(run, role, data, bool(test))


def get(run):
    """{"sender": {...} or None, "receiver": {...} or None}, or None if the run is unknown."""
    if using_neon():
        return _pg_get(run)
    row = _mem.get(run)
    return None if row is None else {"sender": row["sender"], "receiver": row["receiver"]}


def list_runs(limit=1000, include_test=False):
    """Newest runs first, each a dict with LIST_COLUMNS. Test runs are left out unless asked for."""
    if using_neon():
        rows = _pg_list(limit, include_test)
    else:
        rows = sorted(_mem.values(), key=lambda r: r["created_at"], reverse=True)
        rows = [{k: r.get(k) for k in LIST_COLUMNS} for r in rows if include_test or not r["test"]][:limit]
    for r in rows:
        r["created_at"] = _iso(r["created_at"])
        r["updated_at"] = _iso(r["updated_at"])
    return rows
