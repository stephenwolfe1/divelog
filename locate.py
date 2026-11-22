#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["requests>=2.31,<3"]
# ///
"""Look up places and nearby dive sites for dives that have GPS.

For each dive with coordinates, this script:
  1. Reverse-geocodes the point with OpenStreetMap Nominatim to get the area,
     region and country. Points out at sea usually have no address, so it
     falls back to the nearest town, village or island within 30 km.
  2. Asks the OpenStreetMap Overpass API for mapped dive sites and dive shops
     within 2 km.

Results go into the `geo` table of data/divelog.db. Dive pages show them as
one-click suggestions, and the dive list can fill empty area and country
fields from them. Only dives that haven't been looked up yet are sent, so
re-runs are cheap. Requests are spaced out to respect OSM's usage policy
(1 request/second).

Privacy note: this sends dive coordinates (nothing else) to openstreetmap.org
and overpass-api.de.
"""

from __future__ import annotations

import argparse
import json
import math
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

NOMINATIM = "https://nominatim.openstreetmap.org/reverse"
# The main Overpass server is often busy (502/504/429), so fall back to public mirrors.
OVERPASS_SERVERS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
RETRY_STATUS = {429, 502, 503, 504}
USER_AGENT = "divelog/0.1 (personal dive log)"
DEFAULT_DATA_DIR = Path(__file__).resolve().parent / "data"
SITE_RADIUS_M = 2000
PLACE_RADIUS_M = 30000

SCHEMA = """
CREATE TABLE IF NOT EXISTS geo (
    dive_id       INTEGER PRIMARY KEY,
    lat           REAL,
    lon           REAL,
    area          TEXT,     -- town / village / island nearest the dive
    region        TEXT,     -- state, parish, province
    country       TEXT,
    country_code  TEXT,
    display_name  TEXT,
    nearby_sites  TEXT,     -- JSON list of {name, distance_m, lat, lon}
    dive_centres  TEXT,     -- JSON list of {name, distance_m, website}
    looked_up_at  TEXT,
    error         TEXT
);
"""

_session = requests.Session()
_session.headers["User-Agent"] = USER_AGENT
_last_call = 0.0


def _polite_get(url: str, **kw) -> requests.Response:
    global _last_call
    wait = 1.1 - (time.time() - _last_call)
    if wait > 0:
        time.sleep(wait)
    _last_call = time.time()
    return _session.get(url, timeout=40, **kw)


def haversine_m(lat1, lon1, lat2, lon2) -> float:
    r = 6371000
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def reverse(lat: float, lon: float) -> dict | None:
    resp = _polite_get(NOMINATIM, params={
        "format": "jsonv2", "lat": f"{lat:.6f}", "lon": f"{lon:.6f}",
        "zoom": 14, "addressdetails": 1, "accept-language": "en",
    })
    resp.raise_for_status()
    data = resp.json()
    return None if "error" in data else data


def place_from_address(data: dict) -> dict:
    a = data.get("address") or {}
    area = next((a[k] for k in ("village", "town", "city", "hamlet", "suburb", "municipality",
                                "island", "islet", "county") if a.get(k)), None)
    region = next((a[k] for k in ("state", "province", "region", "state_district", "county",
                                  "archipelago") if a.get(k) and a.get(k) != area), None)
    return {
        "area": area,
        "region": region,
        "country": a.get("country"),
        "country_code": (a.get("country_code") or "").upper() or None,
        "display_name": data.get("display_name"),
    }


def overpass(query: str) -> list[dict]:
    last = None
    for attempt, url in enumerate(OVERPASS_SERVERS * 2):  # each server, twice
        if attempt >= len(OVERPASS_SERVERS):
            time.sleep(5)
        try:
            resp = _polite_get(url, params={"data": query})
            if resp.status_code in RETRY_STATUS:
                last = f"{resp.status_code} from {url.split('/')[2]}"
                continue
            resp.raise_for_status()
            return resp.json().get("elements", [])
        except (requests.ConnectionError, requests.Timeout, ValueError) as exc:
            last = f"{type(exc).__name__} from {url.split('/')[2]}"
    raise RuntimeError(f"Overpass unavailable ({last})")


def _coords(el: dict) -> tuple[float, float] | None:
    if "lat" in el:
        return el["lat"], el["lon"]
    if "center" in el:
        return el["center"]["lat"], el["center"]["lon"]
    return None


def nearest_place(lat: float, lon: float) -> dict | None:
    els = overpass(
        f'[out:json][timeout:25];'
        f'(node(around:{PLACE_RADIUS_M},{lat},{lon})[place~"^(city|town|village|hamlet|island|islet)$"];'
        f'way(around:{PLACE_RADIUS_M},{lat},{lon})[place~"^(island|islet)$"];);'
        f'out center tags;'
    )
    best = None
    for el in els:
        c = _coords(el)
        name = (el.get("tags") or {}).get("name:en") or (el.get("tags") or {}).get("name")
        if not c or not name:
            continue
        d = haversine_m(lat, lon, *c)
        if best is None or d < best[0]:
            best = (d, name, c)
    if not best:
        return None
    return {"name": best[1], "lat": best[2][0], "lon": best[2][1], "distance_m": round(best[0])}


def nearby_dive_things(lat: float, lon: float) -> tuple[list[dict], list[dict]]:
    r = SITE_RADIUS_M
    els = overpass(
        f'[out:json][timeout:25];('
        f'nwr(around:{r},{lat},{lon})["sport"="scuba_diving"];'
        f'nwr(around:{r},{lat},{lon})["scuba_diving:divespot"];'
        f'nwr(around:{r},{lat},{lon})["leisure"="dive_centre"];'
        f'nwr(around:{r},{lat},{lon})["amenity"="dive_centre"];'
        f'nwr(around:{r},{lat},{lon})["shop"="scuba_diving"];'
        f');out center tags;'
    )
    sites, centres, seen = [], [], set()
    for el in els:
        tags = el.get("tags") or {}
        name = tags.get("name:en") or tags.get("name")
        c = _coords(el)
        if not name or not c or name in seen:
            continue
        seen.add(name)
        item = {"name": name, "distance_m": round(haversine_m(lat, lon, *c)), "lat": c[0], "lon": c[1]}
        is_shop = (tags.get("leisure") == "dive_centre" or tags.get("amenity") == "dive_centre"
                   or tags.get("shop") == "scuba_diving")
        if is_shop:
            item["website"] = tags.get("website") or tags.get("contact:website")
            centres.append(item)
        else:
            sites.append(item)
    sites.sort(key=lambda x: x["distance_m"])
    centres.sort(key=lambda x: x["distance_m"])
    return sites[:10], centres[:10]


def look_up(lat: float, lon: float) -> dict:
    """Place + nearby sites. A failed site lookup keeps the place and leaves sites as None (retried next run)."""
    result: dict = {"lat": lat, "lon": lon, "nearby_sites": None, "dive_centres": None}
    data = reverse(lat, lon)
    if data:
        result.update(place_from_address(data))
    if not data or not result.get("country"):
        # Offshore: anchor on the nearest town or island, then geocode that point.
        try:
            place = nearest_place(lat, lon)
        except RuntimeError as exc:
            place = None
            print(f"    nearest-place lookup failed: {exc}", file=sys.stderr)
        if place:
            land = reverse(place["lat"], place["lon"])
            if land:
                result.update(place_from_address(land))
            result["area"] = place["name"]
    if not result.get("area") and not result.get("country"):
        result["error"] = "no place found nearby"
    try:
        result["nearby_sites"], result["dive_centres"] = nearby_dive_things(lat, lon)
    except RuntimeError as exc:
        print(f"    dive-site lookup failed, will retry next run: {exc}", file=sys.stderr)
    return result


def save(con: sqlite3.Connection, dive_id: int, res: dict) -> None:
    con.execute(
        "INSERT OR REPLACE INTO geo VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (dive_id, res.get("lat"), res.get("lon"), res.get("area"), res.get("region"), res.get("country"),
         res.get("country_code"), res.get("display_name"),
         None if res.get("nearby_sites") is None else json.dumps(res["nearby_sites"]),
         None if res.get("dive_centres") is None else json.dumps(res["dive_centres"]),
         datetime.now(timezone.utc).isoformat(timespec="seconds"),
         res.get("error")),
    )


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    p.add_argument("--refresh", action="store_true", help="look up every dive again")
    args = p.parse_args()

    db_path = args.data_dir / "divelog.db"
    if not db_path.exists():
        sys.exit(f"{db_path} not found. Run `uv run build_db.py` first.")
    con = sqlite3.connect(db_path)
    con.executescript(SCHEMA)
    # Done = looked up without error and with the dive-site search completed.
    done = {r[0]: (r[1], r[2]) for r in con.execute(
        "SELECT dive_id, lat, lon FROM geo WHERE error IS NULL AND nearby_sites IS NOT NULL")}
    # A location picked on the map wins over the watch's GPS fix.
    dives = con.execute(
        "SELECT * FROM (SELECT d.id, COALESCE(e.lat, d.lat) AS lat, COALESCE(e.lon, d.lon) AS lon, d.start_local, d.start_gmt "
        "FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id) WHERE lat IS NOT NULL AND lon IS NOT NULL "
        "ORDER BY start_gmt"
    ).fetchall()
    dives = [(d[0], d[1], d[2], d[3]) for d in dives]
    todo = [d for d in dives if args.refresh or done.get(d[0]) != (d[1], d[2])]
    print(f"{len(dives)} dives have GPS, {len(todo)} to look up")

    cache: dict[tuple, dict] = {}
    for dive_id, lat, lon, start in todo:
        key = (round(lat, 3), round(lon, 3))  # ~100 m: reuse results for repeat dives at one spot
        try:
            res = cache.get(key) or look_up(lat, lon)
            cache[key] = res
        except Exception as exc:
            res = {"lat": lat, "lon": lon, "error": str(exc)[:300]}
        save(con, dive_id, {**res, "lat": lat, "lon": lon})
        con.commit()
        where = ", ".join(x for x in (res.get("area"), res.get("region"), res.get("country")) if x) or res.get("error")
        print(f"  {start}  {where}  ({len(res.get('nearby_sites') or [])} sites, "
              f"{len(res.get('dive_centres') or [])} shops nearby)")
    con.close()
    print("Done. Open a dive page to see suggestions, or use 'Fill from GPS' on the dive list.")


if __name__ == "__main__":
    main()
