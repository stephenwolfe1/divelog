#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["requests>=2.31,<3"]
# ///
"""Push dives from the local database to the Cloudflare D1 database behind the website.

Run after `build_db.py`. It sends only what changed:
  - dives: every row is upserted (57 rows is cheap); `seq` is never sent, because hidden
    dives live in D1's `enrichment` table, so numbering is redone in D1 afterwards.
  - samples: replaced for dives whose sample count in D1 differs from the local one.
  - geo: looked up (OpenStreetMap, see locate.py) for dives whose coordinates have no
    finished lookup in D1, using a picked location from the site over the watch's GPS.
It never writes `enrichment`, which is what you edit on the site.

Needs CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID and CLOUDFLARE_API_TOKEN (a token with D1 write).

  uv run push_d1.py              # push changes
  uv run push_d1.py --dry-run    # show what would change
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sqlite3
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol

import requests

DEFAULT_DB = Path(__file__).resolve().parent / "data" / "divelog.db"
API = "https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{db}/query"
MAX_SQL_BYTES = 90_000       # D1 caps one statement at 100 KB; stay under it per request
SAMPLE_ROWS_PER_INSERT = 500

RENUMBER_SQL = """
UPDATE dives SET seq = (
  SELECT n FROM (
    SELECT d.id, ROW_NUMBER() OVER (ORDER BY COALESCE(d.start_gmt, d.start_local)) AS n
    FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id
    WHERE COALESCE(e.hidden, 0) = 0
  ) x WHERE x.id = dives.id
)"""

GEO_COLS = ["dive_id", "lat", "lon", "area", "region", "country", "country_code", "display_name",
            "nearby_sites", "dive_centres", "looked_up_at", "error"]


class Database(Protocol):
    def query(self, sql: str, params: list | None = None) -> list[dict]: ...
    def script(self, statements: list[str]) -> None: ...


class D1:
    """Minimal client for the D1 HTTP API."""

    def __init__(self, account: str, database: str, token: str, session: requests.Session | None = None):
        self.url = API.format(account=account, db=database)
        self.session = session or requests.Session()
        self.session.headers["Authorization"] = f"Bearer {token}"

    def _post(self, body: dict) -> list[dict]:
        resp = self.session.post(self.url, json=body, timeout=60)
        data = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {}
        if not resp.ok or not data.get("success"):
            errors = data.get("errors") or resp.text[:300]
            raise RuntimeError(f"D1 query failed ({resp.status_code}): {errors}")
        return data["result"]

    def query(self, sql: str, params: list | None = None) -> list[dict]:
        return self._post({"sql": sql, "params": params or []})[0].get("results") or []

    def script(self, statements: list[str]) -> None:
        for chunk in chunk_statements(statements):
            self._post({"sql": chunk})


def lit(v) -> str:
    """SQL literal for a value from SQLite (None, int, float or str)."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return str(int(v))
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v) if math.isfinite(v) else "NULL"
    if isinstance(v, bytes):
        return "X'" + v.hex() + "'"
    return "'" + str(v).replace("'", "''") + "'"


def chunk_statements(statements: list[str], limit: int = MAX_SQL_BYTES) -> list[str]:
    """Join statements into ';'-separated scripts of at most `limit` bytes each."""
    chunks, current, size = [], [], 0
    for s in statements:
        n = len(s.encode()) + 2
        if current and size + n > limit:
            chunks.append(";\n".join(current))
            current, size = [], 0
        current.append(s)
        size += n
    if current:
        chunks.append(";\n".join(current))
    return chunks


def dive_upserts(rows: list[dict]) -> list[str]:
    out = []
    for r in rows:
        cols = [c for c in r if c != "seq"]
        updates = ", ".join(f"{c} = excluded.{c}" for c in cols if c != "id")
        out.append(f"INSERT INTO dives ({', '.join(cols)}) VALUES ({', '.join(lit(r[c]) for c in cols)}) "
                   f"ON CONFLICT(id) DO UPDATE SET {updates}")
    return out


def sample_statements(dive_id: int, samples: list[tuple]) -> list[str]:
    out = [f"DELETE FROM samples WHERE dive_id = {int(dive_id)}"]
    for i in range(0, len(samples), SAMPLE_ROWS_PER_INSERT):
        values = ", ".join(f"({int(dive_id)}, {', '.join(lit(v) for v in s)})"
                           for s in samples[i:i + SAMPLE_ROWS_PER_INSERT])
        out.append(f"INSERT INTO samples (dive_id, t_s, depth_m, temp_c, hr) VALUES {values}")
    return out


def geo_statement(dive_id: int, row: dict) -> str:
    values = [dive_id] + [row.get(c) for c in GEO_COLS[1:]]
    return f"INSERT OR REPLACE INTO geo ({', '.join(GEO_COLS)}) VALUES ({', '.join(lit(v) for v in values)})"


@dataclass
class Report:
    dives_local: int = 0
    dives_new: list[str] = field(default_factory=list)
    samples_dives: int = 0
    samples_rows: int = 0
    looked_up: int = 0
    lookup_failed: int = 0

    def markdown(self, dry_run: bool) -> str:
        lines = [f"## Dive sync{' (dry run)' if dry_run else ''}", "",
                 "| | |", "| --- | --- |",
                 f"| Dives in Garmin export | {self.dives_local} |",
                 f"| New dives | {len(self.dives_new)} |",
                 f"| Profiles sent | {self.samples_dives} dives, {self.samples_rows} samples |",
                 f"| Place lookups | {self.looked_up} done, {self.lookup_failed} failed |"]
        if self.dives_new:
            lines += ["", "New dives:", ""] + [f"- {d}" for d in self.dives_new]
        return "\n".join(lines) + "\n"


def local_rows(con: sqlite3.Connection, sql: str) -> list[dict]:
    con.row_factory = sqlite3.Row
    return [dict(r) for r in con.execute(sql)]


def push(con: sqlite3.Connection, d1: Database, *, dry_run: bool = False, locate_fn=None) -> Report:
    report = Report()
    dives = local_rows(con, "SELECT * FROM dives ORDER BY start_gmt")
    report.dives_local = len(dives)
    remote_ids = {r["id"] for r in d1.query("SELECT id FROM dives")}
    report.dives_new = [f"{d['start_local']}  {d['name'] or ''}".strip() for d in dives if d["id"] not in remote_ids]

    # Profiles: resend a dive's samples when the counts differ (new dive, or re-exported).
    remote_counts = {r["dive_id"]: r["n"] for r in d1.query("SELECT dive_id, COUNT(*) AS n FROM samples GROUP BY dive_id")}
    local_counts = {r["dive_id"]: r["n"] for r in local_rows(con, "SELECT dive_id, COUNT(*) AS n FROM samples GROUP BY dive_id")}
    sample_sql: list[str] = []
    for dive_id, n in local_counts.items():
        if remote_counts.get(dive_id) == n:
            continue
        rows = con.execute("SELECT t_s, depth_m, temp_c, hr FROM samples WHERE dive_id = ? ORDER BY t_s",
                           (dive_id,)).fetchall()
        sample_sql += sample_statements(dive_id, [tuple(r) for r in rows])
        report.samples_dives += 1
        report.samples_rows += n

    if not dry_run:
        d1.script(dive_upserts(dives) + sample_sql + [RENUMBER_SQL])

    # Place lookups for coordinates D1 has no finished lookup for. A pin picked on the site wins.
    coords = d1.query(
        "SELECT * FROM (SELECT d.id, COALESCE(e.lat, d.lat) AS lat, COALESCE(e.lon, d.lon) AS lon "
        "FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id) WHERE lat IS NOT NULL AND lon IS NOT NULL")
    if dry_run:  # new dives aren't in D1 yet; count their watch GPS too
        coords += [{"id": d["id"], "lat": d["lat"], "lon": d["lon"]}
                   for d in dives if d["id"] not in remote_ids and d["lat"] is not None]
    done = {r["dive_id"]: (r["lat"], r["lon"]) for r in d1.query(
        "SELECT dive_id, lat, lon FROM geo WHERE error IS NULL AND nearby_sites IS NOT NULL")}
    todo = [c for c in coords if done.get(c["id"]) != (c["lat"], c["lon"])]
    if dry_run:
        report.looked_up = len(todo)
        return report

    if locate_fn is None:
        import locate
        locate_fn = locate.look_up
    cache: dict[tuple, dict] = {}
    geo_sql = []
    for c in todo:
        key = (round(c["lat"], 3), round(c["lon"], 3))  # ~100 m: reuse results for repeat dives at one spot
        try:
            res = cache.get(key) or locate_fn(c["lat"], c["lon"])
            cache[key] = res
            report.looked_up += 1
        except Exception as exc:  # offline or rate-limited: saved as an error and retried next run
            res = {"error": str(exc)[:300]}
            report.lookup_failed += 1
        row = {**res, "lat": c["lat"], "lon": c["lon"],
               "looked_up_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        for k in ("nearby_sites", "dive_centres"):
            if row.get(k) is not None and not isinstance(row[k], str):
                row[k] = json.dumps(row[k])
        geo_sql.append(geo_statement(c["id"], row))
    if geo_sql:
        d1.script(geo_sql)
    return report


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--db", type=Path, default=DEFAULT_DB, help="local database built by build_db.py")
    p.add_argument("--dry-run", action="store_true", help="report what would change, write nothing")
    args = p.parse_args()

    missing = [v for v in ("CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "CLOUDFLARE_API_TOKEN") if not os.environ.get(v)]
    if missing:
        sys.exit(f"Missing environment variables: {', '.join(missing)}")
    if not args.db.exists():
        sys.exit(f"{args.db} not found. Run `uv run build_db.py` first.")

    d1 = D1(os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["D1_DATABASE_ID"], os.environ["CLOUDFLARE_API_TOKEN"])
    report = push(sqlite3.connect(args.db), d1, dry_run=args.dry_run)
    text = report.markdown(args.dry_run)
    print(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(text)


if __name__ == "__main__":
    main()
