"""Divelog web app.

Run with:  uv run app.py
Then open http://127.0.0.1:8000

Set DIVELOG_HOST=0.0.0.0 to serve on your network (for example in the homelab).
"""

from __future__ import annotations

import json
import os
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

import build_db
import locate

ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DIVELOG_DATA_DIR", ROOT / "data"))
DB_PATH = DATA_DIR / "divelog.db"

ENRICH_FIELDS = ["site", "location", "country", "buddy", "operator", "suit", "weight",
                 "tank", "visibility", "rating", "tags", "notes"]

app = FastAPI(title="Divelog")
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
templates = Jinja2Templates(directory=ROOT / "templates")


# ---------------------------------------------------------------- db

_checked = False


def db() -> sqlite3.Connection:
    global _checked
    if not DB_PATH.exists():
        build_db.build(DATA_DIR)
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    if not _checked:
        dive_cols = {r[1] for r in con.execute("PRAGMA table_info(dives)")}
        if "device" not in dive_cols:  # database from an older version: rebuild it (edits are kept)
            con.close()
            build_db.build(DATA_DIR)
            con = sqlite3.connect(DB_PATH)
            con.row_factory = sqlite3.Row
        build_db.migrate(con)
        con.executescript(locate.SCHEMA)
        con.commit()
        _checked = True
    return con


COUNTED = "COALESCE(e.hidden, 0) = 0"
GENERIC_NAMES = {"single-gas dive", "multi-gas dive", "gauge dive", "apnea dive", "ccr dive", "dive", "diving"}
TRIP_WINDOW_DAYS = 4
_generic_sql = ", ".join("'" + n + "'" for n in sorted(GENERIC_NAMES))
# A dive needs a site when you haven't typed one and its Garmin name is generic ("Single-Gas Dive").
NEEDS_SITE = f"(NULLIF(e.site, '') IS NULL AND (d.name IS NULL OR lower(d.name) IN ({_generic_sql})))"


def meaningful_name(name: str | None) -> str | None:
    return name if name and name.strip().lower() not in GENERIC_NAMES else None


def has_geo_table(con) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='geo'").fetchone() is not None


def location_hint(con, dive) -> dict | None:
    """GPS lookup for this dive, or borrowed from the closest GPS dive on the same trip."""
    if not has_geo_table(con):
        return None
    own = con.execute("SELECT * FROM geo WHERE dive_id = ? AND error IS NULL", (dive["id"],)).fetchone()
    if own:
        return {**dict(own), "via": None}
    near = con.execute(
        "SELECT g.*, d.seq AS via_seq, d.id AS via_id, "
        "ABS(julianday(d.start_gmt) - julianday(?)) AS gap "
        "FROM geo g JOIN dives d ON d.id = g.dive_id "
        "LEFT JOIN enrichment e ON e.dive_id = d.id "
        "WHERE g.error IS NULL AND COALESCE(e.hidden, 0) = 0 "
        "ORDER BY gap LIMIT 1", (dive["start_gmt"],)).fetchone()
    if near and near["gap"] is not None and near["gap"] <= TRIP_WINDOW_DAYS:
        return {**dict(near), "via": {"seq": near["via_seq"], "id": near["via_id"]}}
    return None


DIVE_SELECT = """
SELECT d.*, e.site, e.location, e.country, e.buddy, e.operator, e.suit, e.weight, e.tank,
       e.visibility, e.rating, e.tags, e.notes, COALESCE(e.hidden, 0) AS hidden,
       e.lat AS pick_lat, e.lon AS pick_lon,
       COALESCE(e.lat, d.lat) AS eff_lat, COALESCE(e.lon, d.lon) AS eff_lon,
       COALESCE(NULLIF(e.site, ''), NULLIF(e.location, ''), d.garmin_location) AS place,
       COALESCE(NULLIF(e.location, ''), d.garmin_location) AS area,
       g.area AS geo_area, g.region AS geo_region, g.country AS geo_country
FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id
LEFT JOIN geo g ON g.dive_id = d.id AND g.error IS NULL
"""


# ---------------------------------------------------------------- units

class Fmt:
    """Formats values in the viewer's chosen units (cookie `units`: metric or imperial)."""

    def __init__(self, units: str):
        self.imperial = units == "imperial"
        self.units = "imperial" if self.imperial else "metric"
        self.depth_unit = "ft" if self.imperial else "m"
        self.temp_unit = "°F" if self.imperial else "°C"

    def depth_val(self, m):
        if m is None:
            return None
        return round(m * 3.28084) if self.imperial else round(m, 1)

    def depth(self, m):
        v = self.depth_val(m)
        if v is None:
            return "–"
        return f"{v:.0f} ft" if self.imperial else f"{v:.1f} m"

    def temp_val(self, c):
        if c is None:
            return None
        return round(c * 9 / 5 + 32) if self.imperial else round(c, 1)

    def temp(self, c):
        v = self.temp_val(c)
        return "–" if v is None else f"{v:g}{self.temp_unit}"

    @staticmethod
    def minutes(m):
        if m is None:
            return "–"
        m = float(m)
        if m >= 60 * 24:
            return f"{m / 1440:.1f} days"
        if m >= 60:
            return f"{int(m // 60)}h {int(m % 60):02d}m"
        return f"{m:.0f} min"

    @staticmethod
    def gas(o2, he=None):
        if o2 is None:
            return "–"
        if he:
            return f"Tx {o2}/{he}"
        return "Air" if int(o2) == 21 else f"EAN{o2}"

    @staticmethod
    def date(s, fmt="%b %d, %Y"):
        try:
            return datetime.fromisoformat(str(s)).strftime(fmt)
        except ValueError:
            return s or "–"


def parse_tags(text: str | None) -> list[str]:
    """'Wreck, night ,turtle, wreck' -> ['wreck', 'night', 'turtle'] (lowercase, trimmed, unique, in order)."""
    out = []
    for t in (text or "").replace(";", ",").split(","):
        t = " ".join(t.strip().lower().lstrip("#").split())
        if t and t not in out:
            out.append(t)
    return out


def all_tags(con, where: str = COUNTED) -> list[tuple[str, int]]:
    counts = Counter()
    for (text,) in con.execute(f"SELECT e.tags FROM dives d JOIN enrichment e ON e.dive_id = d.id WHERE {where}"):
        counts.update(parse_tags(text))
    return sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))


templates.env.globals["parse_tags"] = parse_tags


def place_lines(d) -> tuple[str | None, str | None]:
    """(title, subtitle) for a dive: the site (or area) as the title, then where it is."""
    title = d["site"] or d["place"] or meaningful_name(d["name"])
    parts = [d["area"], d["geo_region"], d["country"] or d["geo_country"]]
    seen, sub = {(title or "").lower()}, []
    for p in parts:
        if p and p.lower() not in seen and not any(p.lower() in x.lower() for x in sub):
            seen.add(p.lower())
            sub.append(p)
    return title, ", ".join(sub) or None


templates.env.globals["place_lines"] = place_lines


def render(request: Request, name: str, **ctx) -> HTMLResponse:
    fmt = Fmt(request.cookies.get("units", "metric"))
    return templates.TemplateResponse(request, name, {"f": fmt, **ctx})


# ---------------------------------------------------------------- routes

@app.get("/units/{units}")
def set_units(units: str, request: Request):
    back = request.headers.get("referer") or "/"
    resp = RedirectResponse(back, status_code=303)
    resp.set_cookie("units", "imperial" if units == "imperial" else "metric", max_age=10 * 365 * 86400)
    return resp


@app.get("/", response_class=HTMLResponse)
def dive_list(request: Request, q: str = "", year: str = "", source: str = "", sort: str = "newest",
              needs: str = "", filled: int | None = None):
    active_tags = parse_tags(",".join(request.query_params.getlist("tag")))
    where, params = ["COALESCE(e.hidden, 0) = 1" if needs == "hidden" else COUNTED], []
    if q:
        like = f"%{q}%"
        where.append("(d.name LIKE ? OR d.garmin_location LIKE ? OR e.site LIKE ? OR e.location LIKE ? "
                     "OR e.country LIKE ? OR e.buddy LIKE ? OR e.operator LIKE ? OR e.tags LIKE ? OR e.notes LIKE ?)")
        params += [like] * 9
    if year.isdigit():
        where.append("substr(d.start_local, 1, 4) = ?")
        params.append(year)
    if source in ("watch", "manual"):
        where.append("d.source = ?")
        params.append(source)
    if needs == "site":
        where.append(NEEDS_SITE)
    order = {
        "newest": "d.start_gmt DESC",
        "oldest": "d.start_gmt ASC",
        "deepest": "d.max_depth_m DESC",
        "longest": "d.duration_min DESC",
    }.get(sort, "d.start_gmt DESC")
    sql = DIVE_SELECT + (" WHERE " + " AND ".join(where) if where else "") + f" ORDER BY {order}"
    with db() as con:
        dives = con.execute(sql, params).fetchall()
        if active_tags:  # a dive must have every selected tag
            dives = [d for d in dives if set(active_tags) <= set(parse_tags(d["tags"]))]
        tag_counts = all_tags(con)
        years = [r[0] for r in con.execute(
            "SELECT DISTINCT substr(start_local, 1, 4) FROM dives ORDER BY 1 DESC")]
        missing_site = con.execute(
            "SELECT COUNT(*) FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id "
            f"WHERE {COUNTED} AND {NEEDS_SITE}"
        ).fetchone()[0]
        total = con.execute(f"SELECT COUNT(*) FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id WHERE {COUNTED}").fetchone()[0]
        hidden = con.execute("SELECT COUNT(*) FROM enrichment WHERE hidden = 1").fetchone()[0]
        geo_ready = has_geo_table(con) and con.execute("SELECT COUNT(*) FROM geo WHERE error IS NULL").fetchone()[0] > 0
    return render(request, "list.html", dives=dives, years=years, total=total, missing_site=missing_site, hidden=hidden,
                  geo_ready=geo_ready, filled=filled,
                  q=q, year=year, source=source, sort=sort, needs=needs,
                  tag_counts=tag_counts, active_tags=active_tags, tag_url=tag_url_builder(request))


def tag_url_builder(request: Request):
    """Jinja helper: URL for the list with `tag` toggled, keeping the other filters."""
    def build(tag: str | None = None, only: bool = False) -> str:
        params = [(k, v) for k, v in request.query_params.multi_items() if k not in ("tag", "filled") and v]
        current = parse_tags(",".join(request.query_params.getlist("tag")))
        if only:
            tags = [tag] if tag else []
        elif tag in current:
            tags = [t for t in current if t != tag]
        else:
            tags = current + ([tag] if tag else [])
        params += [("tag", t) for t in tags]
        from urllib.parse import urlencode
        return "/" + ("?" + urlencode(params) if params else "")
    return build


@app.get("/dive/{dive_id}", response_class=HTMLResponse)
def dive_detail(request: Request, dive_id: int, saved: int = 0, located: str = ""):
    with db() as con:
        dive = con.execute(DIVE_SELECT + " WHERE d.id = ?", (dive_id,)).fetchone()
        if not dive:
            raise HTTPException(404, "Dive not found")
        samples = con.execute(
            "SELECT t_s, depth_m, temp_c, hr FROM samples WHERE dive_id = ? ORDER BY t_s", (dive_id,)).fetchall()
        seq = dive["seq"]
        prev = con.execute("SELECT id FROM dives WHERE seq = ?", (seq - 1,)).fetchone() if seq else None
        nxt = con.execute("SELECT id FROM dives WHERE seq = ?", (seq + 1,)).fetchone() if seq else None
        # Values from the previous dive, offered as one-click fill for the edit form.
        prev_enrich = None
        if prev:
            prev_enrich = con.execute("SELECT * FROM enrichment WHERE dive_id = ?", (prev["id"],)).fetchone()
        hint = location_hint(con, dive)
        known_tags = [t for t, _ in all_tags(con, "1=1")]
        suggestions = {
            col: [r[0] for r in con.execute(
                f"SELECT {col} FROM enrichment WHERE {col} IS NOT NULL AND {col} != '' "
                f"GROUP BY {col} ORDER BY COUNT(*) DESC LIMIT 50")]
            for col in ("site", "location", "country", "buddy", "operator", "suit", "weight", "tank")
        }
    fmt = Fmt(request.cookies.get("units", "metric"))
    # Downsample to at most ~600 points so the chart stays light.
    step = max(1, len(samples) // 600)
    profile = {
        "t": [round(s["t_s"] / 60, 2) for s in samples[::step]],
        "depth": [fmt.depth_val(s["depth_m"]) for s in samples[::step]],
        "temp": [fmt.temp_val(s["temp_c"]) for s in samples[::step]],
        "hr": [s["hr"] for s in samples[::step]],
    }
    if hint:
        hint["sites_pending"] = hint.get("via") is None and hint.get("nearby_sites") is None
        hint["nearby_sites"] = json.loads(hint.get("nearby_sites") or "[]") if hint.get("via") is None else []
        hint["dive_centres"] = json.loads(hint.get("dive_centres") or "[]")
    return render(request, "dive.html", dive=dive, profile_json=json.dumps(profile), has_profile=bool(samples),
                  hint=hint, name_hint=meaningful_name(dive["name"]), located=located, known_tags=known_tags,
                  map_json=json.dumps(map_setup(dive, hint)),
                  prev=prev, next=nxt, prev_enrich=dict(prev_enrich) if prev_enrich else None,
                  suggestions=suggestions, fields=ENRICH_FIELDS, saved=saved)


@app.post("/dive/{dive_id}")
async def dive_save(dive_id: int, request: Request):
    form = await request.form()
    values = {k: (str(form.get(k) or "").strip() or None) for k in ENRICH_FIELDS}
    values["tags"] = ", ".join(parse_tags(values["tags"])) or None
    if values["rating"] is not None:
        try:
            values["rating"] = max(1, min(5, int(values["rating"])))
        except ValueError:
            values["rating"] = None
    values["updated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    cols = list(values)
    with db() as con:
        if not con.execute("SELECT 1 FROM dives WHERE id = ?", (dive_id,)).fetchone():
            raise HTTPException(404, "Dive not found")
        con.execute(
            f"INSERT INTO enrichment (dive_id, {','.join(cols)}) VALUES (?, {','.join('?' * len(cols))}) "
            f"ON CONFLICT(dive_id) DO UPDATE SET {','.join(f'{c}=excluded.{c}' for c in cols)}",
            (dive_id, *values.values()),
        )
    if request.headers.get("x-autosave"):
        return {"ok": True, "saved_at": values["updated_at"], "tags": values["tags"]}
    return RedirectResponse(f"/dive/{dive_id}?saved=1", status_code=303)


def map_setup(dive, hint) -> dict:
    """Where the map starts, and which pins to show."""
    watch = [dive["lat"], dive["lon"]] if dive["lat"] is not None else None
    picked = [dive["pick_lat"], dive["pick_lon"]] if dive["pick_lat"] is not None else None
    if picked or watch:
        center, zoom = picked or watch, 13
    elif hint and hint.get("lat") is not None:
        center, zoom = [hint["lat"], hint["lon"]], 11
    else:
        center, zoom = [20, -40], 2
    return {"watch": watch, "picked": picked, "center": center, "zoom": zoom}


@app.post("/dive/{dive_id}/location")
async def dive_location(dive_id: int, request: Request):
    form = await request.form()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db() as con:
        dive = con.execute("SELECT * FROM dives WHERE id = ?", (dive_id,)).fetchone()
        if not dive:
            raise HTTPException(404, "Dive not found")
        upsert = ("INSERT INTO enrichment (dive_id, lat, lon, updated_at) VALUES (?,?,?,?) "
                  "ON CONFLICT(dive_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, "
                  "updated_at = excluded.updated_at")
        if form.get("action") == "clear":
            con.execute(upsert, (dive_id, None, None, now))
            if dive["lat"] is None:
                con.execute("DELETE FROM geo WHERE dive_id = ?", (dive_id,))
            else:  # fall back to the watch's own fix
                con.execute("DELETE FROM geo WHERE dive_id = ? AND (lat != ? OR lon != ?)",
                            (dive_id, dive["lat"], dive["lon"]))
            return RedirectResponse(f"/dive/{dive_id}?located=cleared", status_code=303)
        try:
            lat, lon = round(float(form.get("lat")), 6), round(float(form.get("lon")), 6)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError
        except (TypeError, ValueError):
            raise HTTPException(400, "Bad coordinates")
        targets = [dive_id]
        if form.get("scope") == "day":
            # Other counted dives that day with no GPS fix and no picked spot of their own.
            targets += [r[0] for r in con.execute(
                "SELECT d.id FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id "
                "WHERE d.id != ? AND substr(d.start_local, 1, 10) = substr(?, 1, 10) "
                "AND d.lat IS NULL AND e.lat IS NULL AND COALESCE(e.hidden, 0) = 0",
                (dive_id, dive["start_local"]))]
        for t in targets:
            con.execute(upsert, (t, lat, lon, now))
        con.commit()
        try:
            res = locate.look_up(lat, lon)
            status = "ok"
        except Exception as exc:  # offline, rate-limited... the pin is still saved
            res, status = {"error": str(exc)[:300]}, "lookup-failed"
        for t in targets:
            locate.save(con, t, {**res, "lat": lat, "lon": lon})
    extra = f"&n={len(targets)}" if len(targets) > 1 else ""
    return RedirectResponse(f"/dive/{dive_id}?located={status}{extra}", status_code=303)


@app.post("/dive/{dive_id}/lookup")
def dive_lookup(dive_id: int):
    """Re-run the place and dive-site lookup for this dive's current coordinates."""
    with db() as con:
        d = con.execute(DIVE_SELECT + " WHERE d.id = ?", (dive_id,)).fetchone()
        if not d:
            raise HTTPException(404, "Dive not found")
        if d["eff_lat"] is None:
            return RedirectResponse(f"/dive/{dive_id}", status_code=303)
        try:
            res, status = locate.look_up(d["eff_lat"], d["eff_lon"]), "ok"
        except Exception as exc:
            res, status = {"error": str(exc)[:300]}, "lookup-failed"
        locate.save(con, dive_id, {**res, "lat": d["eff_lat"], "lon": d["eff_lon"]})
    return RedirectResponse(f"/dive/{dive_id}?located={status}", status_code=303)


@app.post("/fill-locations")
def fill_locations():
    """Fill empty Area and Country fields from GPS lookups (own or same-trip)."""
    filled = 0
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db() as con:
        dives = con.execute(DIVE_SELECT + f" WHERE {COUNTED}").fetchall()
        for d in dives:
            if d["location"] and d["country"]:
                continue
            hint = location_hint(con, d)
            if not hint:
                continue
            area = d["location"] or hint.get("area")
            country = d["country"] or hint.get("country")
            if (area, country) == (d["location"], d["country"]):
                continue
            con.execute(
                "INSERT INTO enrichment (dive_id, location, country, updated_at) VALUES (?,?,?,?) "
                "ON CONFLICT(dive_id) DO UPDATE SET location = COALESCE(NULLIF(enrichment.location, ''), excluded.location), "
                "country = COALESCE(NULLIF(enrichment.country, ''), excluded.country), updated_at = excluded.updated_at",
                (d["id"], area, country, now))
            filled += 1
    return RedirectResponse(f"/?filled={filled}", status_code=303)


@app.post("/dive/{dive_id}/hide")
async def dive_hide(dive_id: int, request: Request):
    form = await request.form()
    hidden = 1 if form.get("hidden") == "1" else 0
    with db() as con:
        if not con.execute("SELECT 1 FROM dives WHERE id = ?", (dive_id,)).fetchone():
            raise HTTPException(404, "Dive not found")
        con.execute(
            "INSERT INTO enrichment (dive_id, hidden, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(dive_id) DO UPDATE SET hidden = excluded.hidden, updated_at = excluded.updated_at",
            (dive_id, hidden, datetime.now(timezone.utc).isoformat(timespec="seconds")),
        )
        build_db.renumber(con)
    return RedirectResponse(f"/dive/{dive_id}", status_code=303)


@app.get("/stats", response_class=HTMLResponse)
def stats(request: Request):
    fmt = Fmt(request.cookies.get("units", "metric"))
    with db() as con:
        dives = con.execute(DIVE_SELECT + f" WHERE {COUNTED} ORDER BY d.start_gmt").fetchall()
    if not dives:
        return render(request, "stats.html", empty=True)

    total_min = sum(d["duration_min"] or 0 for d in dives)
    deepest = max(dives, key=lambda d: d["max_depth_m"] or 0)
    longest = max(dives, key=lambda d: d["duration_min"] or 0)
    temps = [d for d in dives if d["min_temp_c"] is not None]
    coldest = min(temps, key=lambda d: d["min_temp_c"]) if temps else None

    by_year = defaultdict(lambda: {"dives": 0, "minutes": 0.0, "max": 0.0})
    for d in dives:
        y = str(d["start_local"])[:4]
        by_year[y]["dives"] += 1
        by_year[y]["minutes"] += d["duration_min"] or 0
        by_year[y]["max"] = max(by_year[y]["max"], d["max_depth_m"] or 0)
    first_year, last_year = int(min(by_year)), int(max(by_year))
    years = [str(y) for y in range(first_year, last_year + 1)]

    # Depth buckets in display units.
    step = 10 if fmt.imperial else 5
    buckets = Counter()
    for d in dives:
        v = fmt.depth_val(d["max_depth_m"])
        if v is not None:
            buckets[int(v // step) * step] += 1
    bucket_keys = list(range(0, (max(buckets) if buckets else 0) + step, step))

    places = Counter(d["area"] or d["place"] for d in dives if (d["area"] or d["place"]))
    gases = Counter(fmt.gas(d["o2_pct"], d["he_pct"]) for d in dives if d["o2_pct"] is not None)
    buddies = Counter()
    for d in dives:
        for b in (d["buddy"] or "").split(","):
            if b.strip():
                buddies[b.strip()] += 1

    charts = {
        "years": years,
        "dives_per_year": [by_year[y]["dives"] if y in by_year else 0 for y in years],
        "hours_per_year": [round(by_year[y]["minutes"] / 60, 1) if y in by_year else 0 for y in years],
        "depth_labels": [f"{k}–{k + step}" for k in bucket_keys],
        "depth_counts": [buckets.get(k, 0) for k in bucket_keys],
        "depth_unit": fmt.depth_unit,
    }
    return render(
        request, "stats.html", empty=False,
        n=len(dives), total_min=total_min, deepest=deepest, longest=longest, coldest=coldest,
        watch=sum(d["source"] == "watch" for d in dives),
        avg_max=sum(d["max_depth_m"] or 0 for d in dives) / len(dives),
        countries=len({d["country"] for d in dives if d["country"]}),
        places=places.most_common(12), gases=gases.most_common(), buddies=buddies.most_common(10),
        by_year=sorted(by_year.items(), reverse=True), charts_json=json.dumps(charts),
    )


@app.post("/rebuild")
def rebuild():
    build_db.build(DATA_DIR)
    return RedirectResponse("/", status_code=303)


if __name__ == "__main__":
    import uvicorn

    # --reload (or DIVELOG_RELOAD=1) restarts the server automatically when the code changes.
    reload = "--reload" in os.sys.argv or os.environ.get("DIVELOG_RELOAD") == "1"
    uvicorn.run("app:app" if reload else app, host=os.environ.get("DIVELOG_HOST", "127.0.0.1"),
                port=int(os.environ.get("DIVELOG_PORT", 8000)), reload=reload,
                reload_dirs=[str(ROOT)] if reload else None)
