#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Fill in dive locations from a UDDF export (for example Oceanic+ on Apple Watch).

Each UDDF dive is matched to a Garmin dive by local start time (within 5
minutes), with max depth as a sanity check. For matched dives that have no
location yet (no Garmin GPS fix and nothing picked on the map), the UDDF
site's coordinates are saved as the dive's location.

It never overwrites a location you already have. Afterwards, run
`uv run locate.py` to look up area, country and nearby sites for the new
coordinates.

Usage:
  uv run import_uddf.py exports/*.uddf            # show what would change
  uv run import_uddf.py exports/*.uddf --apply    # save it
"""

from __future__ import annotations

import argparse
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

DEFAULT_DATA_DIR = Path(__file__).resolve().parent / "data"
MATCH_WINDOW = timedelta(minutes=5)


def local_start(text: str) -> datetime | None:
    """UDDF datetime -> naive local time. The offset is ignored: we compare against Garmin's local start."""
    m = re.match(r"(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})", text or "")
    return datetime.fromisoformat(f"{m.group(1)} {m.group(2)}") if m else None


def parse_uddf(path: Path) -> list[dict]:
    root = ET.parse(path).getroot()
    ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
    q = lambda *parts: "/".join(ns + p for p in parts)

    sites = {}
    for s in root.iter(ns + "site"):
        geo = s.find(q("geography"))
        try:
            lat, lon = float(geo.findtext(q("latitude"))), float(geo.findtext(q("longitude")))
        except (AttributeError, TypeError, ValueError):
            continue
        name = (s.findtext(q("name")) or "").strip()
        sites[s.get("id")] = {
            "lat": lat, "lon": lon,
            # Oceanic+ fills the name with the site id when you never named it.
            "name": None if not name or name == s.get("id") else name,
        }

    dives = []
    for d in root.iter(ns + "dive"):
        before, after = d.find(q("informationbeforedive")), d.find(q("informationafterdive"))
        if before is None:
            continue
        link = before.find(q("link"))
        site = sites.get(link.get("ref")) if link is not None else None
        try:
            depth = float(after.findtext(q("greatestdepth")))
        except (AttributeError, TypeError, ValueError):
            depth = None
        dives.append({
            "start": local_start(before.findtext(q("datetime"))),
            "site": site,
            "max_depth_m": depth,
        })
    return dives


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="+", type=Path)
    p.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    p.add_argument("--apply", action="store_true", help="save changes (default is a dry run)")
    args = p.parse_args()

    db_path = args.data_dir / "divelog.db"
    if not db_path.exists():
        sys.exit(f"{db_path} not found. Run `uv run build_db.py` first.")
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    cols = {r[1] for r in con.execute("PRAGMA table_info(enrichment)")}
    if "lat" not in cols:
        sys.exit("Database is from an older version. Start the app once (or run build_db.py) to upgrade it.")

    garmin = con.execute(
        "SELECT d.id, d.seq, d.start_local, d.max_depth_m, d.lat AS watch_lat, e.lat AS pick_lat, e.site, "
        "COALESCE(e.hidden, 0) AS hidden FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id "
        "WHERE d.source = 'watch'").fetchall()
    garmin = [(datetime.fromisoformat(g["start_local"]), g) for g in garmin if g["start_local"]]

    uddf = [d for f in args.files for d in parse_uddf(f)]
    print(f"{len(uddf)} dives in UDDF, {len(garmin)} Garmin watch dives\n")

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    counts = {"set": 0, "has location": 0, "no match": 0, "no GPS": 0, "hidden": 0}
    for u in sorted(uddf, key=lambda u: u["start"] or datetime.min):
        when = u["start"].strftime("%Y-%m-%d %H:%M") if u["start"] else "?"
        cands = [(abs(t - u["start"]), g) for t, g in garmin if u["start"] and abs(t - u["start"]) <= MATCH_WINDOW]
        if not cands:
            counts["no match"] += 1
            print(f"  {when}  no Garmin dive within 5 min")
            continue
        _, g = min(cands, key=lambda c: (c[1]["hidden"], c[0]))  # prefer your own dive over a hidden one
        label = f"#{g['seq']}" if g["seq"] else "(hidden)"
        depth_note = ""
        if u["max_depth_m"] and g["max_depth_m"] and abs(u["max_depth_m"] - g["max_depth_m"]) > 3:
            depth_note = f"  (depth differs: {u['max_depth_m']:.1f} vs {g['max_depth_m']:.1f} m)"
        if g["hidden"]:
            counts["hidden"] += 1
            print(f"  {when}  {label}  skipped, hidden dive")
            continue
        if not u["site"]:
            counts["no GPS"] += 1
            print(f"  {when}  {label}  UDDF has no coordinates{depth_note}")
            continue
        if g["watch_lat"] is not None or g["pick_lat"] is not None:
            counts["has location"] += 1
            print(f"  {when}  {label}  already has a location, left as is{depth_note}")
            continue
        s = u["site"]
        counts["set"] += 1
        print(f"  {when}  {label}  -> {s['lat']:.5f}, {s['lon']:.5f}{'  site: ' + s['name'] if s['name'] else ''}{depth_note}")
        if args.apply:
            con.execute(
                "INSERT INTO enrichment (dive_id, lat, lon, site, updated_at) VALUES (?,?,?,?,?) "
                "ON CONFLICT(dive_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, "
                "site = COALESCE(NULLIF(enrichment.site, ''), excluded.site), updated_at = excluded.updated_at",
                (g["id"], s["lat"], s["lon"], s["name"], now))
    if args.apply:
        con.commit()
    con.close()
    print("\n" + ", ".join(f"{v} {k}" for k, v in counts.items()))
    if counts["set"]:
        print("Saved. Now run `uv run locate.py` to look up places." if args.apply
              else "Dry run. Add --apply to save.")


if __name__ == "__main__":
    main()
