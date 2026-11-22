#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fitdecode>=0.10"]
# ///
"""Build data/divelog.db from the dives saved by garmin_export.py.

Safe to re-run any time. The `dives` and `samples` tables are rebuilt from the
Garmin files on every run. Your own edits live in the `enrichment` table,
which this script never touches.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

DEFAULT_DATA_DIR = Path(__file__).resolve().parent / "data"

SCHEMA = """
CREATE TABLE IF NOT EXISTS enrichment (
    dive_id     INTEGER PRIMARY KEY,
    site        TEXT,
    location    TEXT,
    country     TEXT,
    buddy       TEXT,
    operator    TEXT,
    suit        TEXT,
    weight      TEXT,
    tank        TEXT,
    visibility  TEXT,
    rating      INTEGER,
    tags        TEXT,
    notes       TEXT,
    hidden      INTEGER NOT NULL DEFAULT 0,   -- 1 = not my dive / don't count it
    lat         REAL,                         -- location you picked on the map
    lon         REAL,
    updated_at  TEXT
);

DROP TABLE IF EXISTS samples;
DROP TABLE IF EXISTS dives;

CREATE TABLE dives (
    id                   INTEGER PRIMARY KEY,
    seq                  INTEGER,          -- chronological dive number in this log
    garmin_dive_number   INTEGER,          -- dive counter stored on the watch, if any
    start_local          TEXT,
    start_gmt            TEXT,
    name                 TEXT,
    source               TEXT,             -- 'watch' or 'manual'
    garmin_location      TEXT,
    lat                  REAL,
    lon                  REAL,
    max_depth_m          REAL,
    avg_depth_m          REAL,
    duration_min         REAL,
    bottom_time_min      REAL,
    surface_interval_min REAL,
    min_temp_c           REAL,
    max_temp_c           REAL,
    o2_pct               INTEGER,
    he_pct               INTEGER,
    gf_low               INTEGER,
    gf_high              INTEGER,
    avg_hr               INTEGER,
    max_hr               INTEGER,
    start_cns            INTEGER,
    end_cns              INTEGER,
    start_n2             INTEGER,
    end_n2               INTEGER,
    avg_ascent_rate      REAL,
    calories             INTEGER,
    water_type           INTEGER,
    device               TEXT,             -- watch that recorded it, from the FIT file
    has_profile          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE samples (
    dive_id  INTEGER NOT NULL,
    t_s      INTEGER NOT NULL,    -- seconds from dive start
    depth_m  REAL,
    temp_c   REAL,
    hr       INTEGER,
    PRIMARY KEY (dive_id, t_s)
) WITHOUT ROWID;
"""


def num(v, div=1.0, nd=1):
    try:
        return round(float(v) / div, nd)
    except (TypeError, ValueError):
        return None


def first(*vals):
    for v in vals:
        if v not in (None, ""):
            return v
    return None


def read_fit(path: Path) -> tuple[dict, list[tuple], str | None]:
    """Return (dive_summary fields, [(t_s, depth_m, temp_c, hr), ...], device name)."""
    try:
        import fitdecode
    except ImportError:
        return {}, [], None
    summary: dict = {}
    device = None
    samples: list[tuple] = []
    t0 = None
    try:
        with fitdecode.FitReader(str(path)) as fit:
            for frame in fit:
                if not isinstance(frame, fitdecode.FitDataMessage):
                    continue
                if frame.name == "file_id" and device is None:
                    product = frame.get_value("garmin_product", fallback=None) or frame.get_value("product", fallback=None)
                    if product and product != "connect":
                        device = " ".join(w[:1].upper() + w[1:] for w in str(product).split("_"))
                elif frame.name == "dive_summary" and frame.get_value("reference_mesg", fallback=None) == "session":
                    summary = {f.name: f.value for f in frame.fields if f.value is not None}
                elif frame.name == "record":
                    ts = frame.get_value("timestamp", fallback=None)
                    depth = frame.get_value("depth", fallback=None)
                    if ts is None or depth is None:
                        continue
                    t0 = t0 or ts
                    samples.append((
                        int((ts - t0).total_seconds()),
                        round(float(depth), 2),
                        frame.get_value("temperature", fallback=None),
                        frame.get_value("heart_rate", fallback=None),
                    ))
    except Exception as exc:
        print(f"  could not read {path.name}: {exc}", file=sys.stderr)
    # Collapse duplicate timestamps (keep the last sample per second).
    dedup = {s[0]: s for s in samples}
    return summary, [dedup[k] for k in sorted(dedup)], device


def migrate(con: sqlite3.Connection) -> None:
    """Add columns introduced after a database was first created."""
    cols = {r[1] for r in con.execute("PRAGMA table_info(enrichment)")}
    if cols and "hidden" not in cols:
        con.execute("ALTER TABLE enrichment ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0")
    for col in ("lat", "lon"):
        if cols and col not in cols:
            con.execute(f"ALTER TABLE enrichment ADD COLUMN {col} REAL")


def renumber(con: sqlite3.Connection) -> int:
    """Number counted dives 1..N by start time. Hidden dives get no number."""
    ids = [r[0] for r in con.execute(
        "SELECT d.id FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id "
        "WHERE COALESCE(e.hidden, 0) = 0 ORDER BY COALESCE(d.start_gmt, d.start_local)")]
    con.execute("UPDATE dives SET seq = NULL")
    con.executemany("UPDATE dives SET seq = ? WHERE id = ?", [(i, d) for i, d in enumerate(ids, 1)])
    return len(ids)


def build(data_dir: Path) -> Path:
    dives_dir = data_dir / "dives"
    if not dives_dir.is_dir():
        sys.exit(f"No dives at {dives_dir}. Run `uv run garmin_export.py sync` first.")
    db_path = data_dir / "divelog.db"
    con = sqlite3.connect(db_path)
    migrate(con)
    con.executescript(SCHEMA)

    rows, n_samples = [], 0
    for folder in sorted(dives_dir.iterdir()):
        sp = folder / "summary.json"
        if not sp.is_file():
            continue
        s = json.loads(sp.read_text())
        d = json.loads((folder / "details.json").read_text()) if (folder / "details.json").is_file() else {}
        sd = d.get("summaryDTO") or {}
        di = d.get("diveInfo") or {}
        gases = di.get("diveGases") or (s.get("summarizedDiveInfo") or {}).get("summarizedDiveGases") or []
        gas = gases[0] if gases and isinstance(gases[0], dict) else {}
        settings = di.get("diveSettings") or {}
        manual = bool(s.get("manualActivity") or s.get("isManualActivity"))

        fit_summary, samples, device = {}, [], None
        if not manual:
            for fit in folder.glob("*.fit"):
                fit_summary, samples, device = read_fit(fit)
                if samples:
                    break
        aid = int(s["activityId"])
        con.executemany(
            "INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?)",
            [(aid, *smp) for smp in samples],
        )
        n_samples += len(samples)

        rows.append(dict(
            id=aid,
            garmin_dive_number=fit_summary.get("dive_number"),
            start_local=s.get("startTimeLocal"),
            start_gmt=s.get("startTimeGMT"),
            name=s.get("activityName"),
            source="manual" if manual else "watch",
            garmin_location=first(s.get("locationName"), sd.get("locationName")),
            lat=first(s.get("startLatitude"), s.get("endLatitude")),
            lon=first(s.get("startLongitude"), s.get("endLongitude")),
            # Garmin's JSON gives depth in cm, times in s, and surface interval in ms.
            # The FIT dive_summary (meters, seconds) confirms this and is preferred when present.
            max_depth_m=num(first(fit_summary.get("max_depth"), num(s.get("maxDepth"), 100, 3)), 1, 1),
            avg_depth_m=num(first(fit_summary.get("avg_depth"), num(s.get("avgDepth"), 100, 3)), 1, 1),
            duration_min=num(s.get("duration"), 60),
            bottom_time_min=num(first(fit_summary.get("bottom_time"), s.get("bottomTime")), 60),
            surface_interval_min=num(first(fit_summary.get("surface_interval"), num(s.get("surfaceInterval"), 1000, 0)), 60),
            min_temp_c=num(s.get("minTemperature"), 1, 1),
            max_temp_c=num(s.get("maxTemperature"), 1, 1),
            o2_pct=gas.get("oxygenContent"),
            he_pct=gas.get("heliumContent"),
            gf_low=None if manual else settings.get("gfLow"),
            gf_high=None if manual else settings.get("gfHigh"),
            avg_hr=s.get("averageHR"),
            max_hr=s.get("maxHR"),
            start_cns=first(fit_summary.get("start_cns"), sd.get("startCns")),
            end_cns=first(fit_summary.get("end_cns"), sd.get("endCns")),
            start_n2=first(fit_summary.get("start_n2"), sd.get("startN2")),
            end_n2=first(fit_summary.get("end_n2"), sd.get("endN2")),
            avg_ascent_rate=fit_summary.get("avg_ascent_rate"),
            calories=s.get("calories"),
            water_type=(s.get("summarizedDiveInfo") or {}).get("waterType"),
            device=device,
            has_profile=1 if samples else 0,
        ))

    for r in rows:
        r["seq"] = None
    if rows:
        cols = list(rows[0])
        con.executemany(
            f"INSERT INTO dives ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
            [tuple(r[c] for c in cols) for r in rows],
        )
    counted = renumber(con)
    con.commit()
    con.close()
    watch = sum(r["source"] == "watch" for r in rows)
    print(f"Built {db_path}: {len(rows)} dives ({watch} watch, {len(rows) - watch} manual), "
          f"{counted} counted, {len(rows) - counted} hidden, {n_samples} profile samples")
    return db_path


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    build(p.parse_args().data_dir)


if __name__ == "__main__":
    main()
