#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "requests>=2.31,<3",
#     "fitdecode>=0.10",
# ]
# ///
"""Export dive activities from the Garmin Connect Personal API.

Re-runnable: each run pages through your activities, keeps the dives, and
downloads only the ones not already saved under the data directory.

Commands:
  types    List Garmin activity types (shows which ones are dives).
  sync     Download new dives (summary JSON, detail JSON, original FIT file).
  report   Summarize what data the saved dives contain.

The API key is read from GARMIN_PERSONAL_API_KEY, or from the file named by
GARMIN_PERSONAL_API_KEY_FILE (default ~/.config/garmin/connect-personal-api-key).
It is never written anywhere by this script.
"""

from __future__ import annotations

import argparse
import base64
import collections
import csv
import hashlib
import io
import json
import os
import sys
import time
import zipfile
from datetime import date, datetime, timezone
from pathlib import Path

import requests

BASE_URL = os.environ.get("GARMIN_PERSONAL_API_BASE_URL", "https://personal.connectapi.garmin.com")
TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token"
DEFAULT_KEY_FILE = Path("~/.config/garmin/connect-personal-api-key")
DEFAULT_DATA_DIR = Path(os.environ.get("DIVELOG_DATA_DIR", "data"))
PAGE_SIZE = 100
REQUEST_PAUSE_SECONDS = 0.5  # Garmin does not publish rate limits, so stay polite.
TIMEOUT = 30


# ---------------------------------------------------------------- auth

def load_dotenv() -> None:
    """Load KEY=VALUE lines from .env next to this script (git-ignored) without overriding real env vars."""
    path = Path(__file__).resolve().parent / ".env"
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        name = name.strip().removeprefix("export ").strip()
        os.environ.setdefault(name, value.strip().strip("'\""))


def load_api_key() -> str:
    key = os.environ.get("GARMIN_PERSONAL_API_KEY", "").strip()
    if key:
        return key
    path = Path(os.environ.get("GARMIN_PERSONAL_API_KEY_FILE", DEFAULT_KEY_FILE)).expanduser()
    if path.is_file():
        key = path.read_text().strip()
        if key:
            return key
    sys.exit(
        "No API key found. Set GARMIN_PERSONAL_API_KEY, or put the key in "
        f"{path} (create it at https://connect.garmin.com/app/settings/personalApiToken)."
    )


def _jwt_exp(token: str) -> float:
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return float(json.loads(base64.urlsafe_b64decode(payload))["exp"])
    except Exception:
        return time.time() + 3600  # Unknown format: assume one hour.


def get_bearer_token(session: requests.Session, key: str, cache_file: Path, force: bool = False) -> str:
    """Exchange the API key for a bearer token (valid ~24h), caching it locally."""
    fingerprint = hashlib.sha256(f"{BASE_URL}\0{key}".encode()).hexdigest()
    if not force and cache_file.is_file():
        try:
            cached = json.loads(cache_file.read_text())
            if cached.get("fingerprint") == fingerprint and cached["expires_at"] - time.time() > 3600:
                return cached["access_token"]
        except (ValueError, KeyError):
            pass
    resp = session.post(
        BASE_URL + TOKEN_PATH,
        headers={"Accept": "*/*", "Authorization": f"ApiKey {key}"},
        timeout=TIMEOUT,
    )
    if not resp.ok:
        sys.exit(f"Token request failed: HTTP {resp.status_code} {resp.text[:300]}")
    token = resp.text.strip()
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text(json.dumps({"fingerprint": fingerprint, "access_token": token, "expires_at": _jwt_exp(token)}))
    os.chmod(cache_file, 0o600)
    return token


# ---------------------------------------------------------------- client

class Garmin:
    def __init__(self, data_dir: Path, verbose: bool = False):
        self.session = requests.Session()
        self.key = load_api_key()
        self.cache_file = data_dir / ".token.json"
        self.token = get_bearer_token(self.session, self.key, self.cache_file)
        self.verbose = verbose

    def _get(self, path: str, params: dict | None = None, accept: str = "application/json") -> requests.Response:
        for attempt in range(5):
            time.sleep(REQUEST_PAUSE_SECONDS)
            if self.verbose:
                print(f"  GET {path} {params or ''}", file=sys.stderr)
            resp = self.session.get(
                BASE_URL + path,
                params=params,
                headers={"Accept": accept, "Authorization": f"Bearer {self.token}"},
                timeout=TIMEOUT,
            )
            if resp.status_code == 401 and attempt == 0:
                self.token = get_bearer_token(self.session, self.key, self.cache_file, force=True)
                continue
            if resp.status_code in (429, 500, 502, 503, 504):
                wait = int(resp.headers.get("Retry-After", 0) or 0) or 2 ** (attempt + 1)
                print(f"  HTTP {resp.status_code}, retrying in {wait}s", file=sys.stderr)
                time.sleep(wait)
                continue
            if not resp.ok:
                raise RuntimeError(f"GET {path} failed: HTTP {resp.status_code} {resp.text[:300]}")
            return resp
        raise RuntimeError(f"GET {path} failed after retries: HTTP {resp.status_code}")

    def json(self, path: str, params: dict | None = None):
        resp = self._get(path, params)
        return resp.json() if resp.content else None

    def activity_types(self):
        return self.json("/activity-service/activity/activityTypes/simple")

    def search_activities(self, start: int, limit: int, start_date: str | None, end_date: str | None):
        params = {"start": start, "limit": limit}
        if start_date:
            params["startDate"] = start_date
        if end_date:
            params["endDate"] = end_date
        return self.json("/activitylist-service/activities/search/activities", params) or []

    def activity(self, activity_id: int):
        return self.json(f"/activity-service/activity/{activity_id}")

    def download(self, activity_id: int) -> bytes:
        return self._get(
            f"/download-service/files/activity/{activity_id}",
            accept="application/zip, application/x-zip-compressed, application/octet-stream",
        ).content


# ---------------------------------------------------------------- helpers

def type_key(activity: dict) -> str:
    t = activity.get("activityType") or activity.get("activityTypeDTO") or {}
    return str(t.get("typeKey", "")) if isinstance(t, dict) else str(t)


def is_dive(activity: dict, dive_type_ids: set[int]) -> bool:
    t = activity.get("activityType") or activity.get("activityTypeDTO") or {}
    if isinstance(t, dict) and (t.get("typeId") in dive_type_ids or t.get("parentTypeId") in dive_type_ids):
        return True
    return "div" in type_key(activity).lower()  # diving, single_gas_diving, apnea_diving, ...


def _first(d: dict, *names):
    for n in names:
        if d.get(n) not in (None, ""):
            return d[n]
    return None


def type_fields(t: dict) -> tuple:
    """(id, parent id, key) from an activity-type entry, tolerant of field naming."""
    return (
        _first(t, "typeId", "activityTypeId", "id"),
        _first(t, "parentTypeId", "parentActivityTypeId", "parentId"),
        _first(t, "typeKey", "activityTypeKey", "key", "name"),
    )


def type_list(types) -> list[dict]:
    if isinstance(types, dict):  # some responses wrap the list
        types = next((v for v in types.values() if isinstance(v, list)), [])
    return [t for t in types if isinstance(t, dict)] if isinstance(types, list) else []


def dive_type_ids_from(types) -> set[int]:
    ids = set()
    for t in type_list(types):
        tid, _, key = type_fields(t)
        if tid is not None and "div" in str(key).lower():
            ids.add(tid)
    return ids


def write_json(path: Path, obj) -> None:
    path.write_text(json.dumps(obj, indent=2, sort_keys=True))


def save_fit(blob: bytes, folder: Path, activity_id: int) -> list[str]:
    """Garmin returns a ZIP holding the original file(s). Extract them."""
    names = []
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            for member in zf.infolist():
                if member.is_dir():
                    continue
                name = Path(member.filename).name  # flatten, ignore any paths in the zip
                (folder / name).write_bytes(zf.read(member))
                names.append(name)
    except zipfile.BadZipFile:
        name = f"{activity_id}.fit"
        (folder / name).write_bytes(blob)
        names.append(name)
    return names


# ---------------------------------------------------------------- commands

def cmd_types(args) -> None:
    g = Garmin(args.data_dir, args.verbose)
    types = g.activity_types()
    items = type_list(types)
    if args.raw or not items or all(type_fields(t)[2] is None for t in items):
        print("Raw response (first 3 entries):")
        print(json.dumps(items[:3] if items else types, indent=2)[:4000])
        return
    dive_ids = dive_type_ids_from(types)
    shown = 0
    for t in items:
        tid, parent, key = type_fields(t)
        is_div = tid in dive_ids or "div" in str(key).lower()
        if args.dives_only and not is_div:
            continue
        shown += 1
        print(f"{tid!s:>6}  parent={parent!s:>6}  {key}{'  <- dive' if is_div else ''}")
    print(f"{shown} of {len(items)} types shown")


def cmd_sync(args) -> None:
    data_dir: Path = args.data_dir
    dives_dir = data_dir / "dives"
    dives_dir.mkdir(parents=True, exist_ok=True)
    g = Garmin(data_dir, args.verbose)

    dive_ids = dive_type_ids_from(g.activity_types())
    print(f"Dive activity types found: {sorted(dive_ids) or 'none (falling back to name match)'}")

    found = new = skipped = failed = 0
    start = 0
    while True:
        page = g.search_activities(start, PAGE_SIZE, args.start_date, args.end_date)
        if not isinstance(page, list) or not page:
            break
        for act in page:
            if not (args.all_types or is_dive(act, dive_ids)):
                continue
            found += 1
            aid = act.get("activityId")
            folder = dives_dir / str(aid)
            if (folder / ".complete").exists() and not args.refresh:
                skipped += 1
                continue
            try:
                folder.mkdir(exist_ok=True)
                write_json(folder / "summary.json", act)
                write_json(folder / "details.json", g.activity(aid))
                files = [] if args.no_fit else save_fit(g.download(aid), folder, aid)
                (folder / ".complete").write_text(datetime.now(timezone.utc).isoformat())
                new += 1
                if args.verbose:  # off by default so CI logs carry counts only, not dive names or times
                    print(f"  saved {aid}  {act.get('startTimeLocal', '')}  {act.get('activityName', '')}  {files}")
            except Exception as exc:  # keep going; the dive is retried next run
                failed += 1
                print(f"  FAILED {aid}: {exc}" if args.verbose else f"  FAILED: {type(exc).__name__}", file=sys.stderr)
            if args.max and new >= args.max:
                break
        if (args.max and new >= args.max) or len(page) < PAGE_SIZE:
            break
        start += PAGE_SIZE

    write_index(dives_dir, data_dir / "dives.csv")
    print(f"Done. dives seen={found} new={new} already saved={skipped} failed={failed}")
    print(f"Index written to {data_dir / 'dives.csv'}")


INDEX_FIELDS = [
    "activityId", "startTimeLocal", "activityName", "typeKey", "locationName",
    "duration", "maxDepth", "avgDepth", "minTemperature", "maxTemperature",
    "startLatitude", "startLongitude", "diveNumber", "bottomTime", "surfaceInterval",
    # Converted columns. Garmin's raw units look like depth in cm, times in s, surface interval in ms.
    "maxDepth_m", "avgDepth_m", "duration_min", "bottomTime_min", "surfaceInterval_min", "o2_percent",
]


def _num(v, div):
    try:
        return round(float(v) / div, 1)
    except (TypeError, ValueError):
        return ""


def write_index(dives_dir: Path, out: Path) -> None:
    rows = []
    for folder in sorted(dives_dir.iterdir()):
        summary = folder / "summary.json"
        if not summary.is_file():
            continue
        s = json.loads(summary.read_text())
        row = {f: s.get(f, "") for f in INDEX_FIELDS}
        row["typeKey"] = type_key(s)
        row["maxDepth_m"] = _num(s.get("maxDepth"), 100)
        row["avgDepth_m"] = _num(s.get("avgDepth"), 100)
        row["duration_min"] = _num(s.get("duration"), 60)
        row["bottomTime_min"] = _num(s.get("bottomTime"), 60)
        row["surfaceInterval_min"] = _num(s.get("surfaceInterval"), 60000)
        gases = (s.get("summarizedDiveInfo") or {}).get("summarizedDiveGases") or []
        row["o2_percent"] = "/".join(str(gas.get("oxygenContent")) for gas in gases if isinstance(gas, dict))
        rows.append(row)
    rows.sort(key=lambda r: str(r["startTimeLocal"]))
    with out.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=INDEX_FIELDS)
        w.writeheader()
        w.writerows(rows)


def flatten_keys(obj, prefix="") -> set[str]:
    keys = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            p = f"{prefix}.{k}" if prefix else k
            if v not in (None, "", [], {}):
                keys.add(p)
            keys |= flatten_keys(v, p)
    elif isinstance(obj, list) and obj:
        keys |= flatten_keys(obj[0], prefix + "[]")
    return keys


def fit_message_counts(path: Path) -> dict[str, int] | None:
    try:
        import fitdecode  # optional
    except ImportError:
        return None
    counts = collections.Counter()
    try:
        with fitdecode.FitReader(str(path)) as fit:
            for frame in fit:
                if isinstance(frame, fitdecode.FitDataMessage):
                    counts[frame.name] += 1
    except Exception as exc:
        print(f"  could not read {path}: {exc}", file=sys.stderr)
        counts["(unreadable FIT file)"] += 1
    return dict(counts)


def cmd_report(args) -> None:
    dives_dir = args.data_dir / "dives"
    folders = [f for f in sorted(dives_dir.glob("*")) if (f / "summary.json").is_file()]
    if not folders:
        sys.exit(f"No dives under {dives_dir}. Run `sync` first.")
    coverage = {"summary.json": collections.Counter(), "details.json": collections.Counter()}
    fit_counts = collections.Counter()
    fit_dives = 0
    fit_checked = False
    for f in folders:
        for name, counter in coverage.items():
            p = f / name
            if p.is_file():
                counter.update(flatten_keys(json.loads(p.read_text())))
        for fit in f.glob("*.fit"):
            counts = fit_message_counts(fit)
            if counts is not None:
                fit_checked = True
                fit_dives += 1
                fit_counts.update({k: 1 for k in counts})
    n = len(folders)
    lines = [f"# Dive data report ({n} dives, {date.today()})", ""]
    for name, counter in coverage.items():
        lines += [f"## Fields in {name}", "", "| field | dives with a value |", "|---|---|"]
        lines += [f"| `{k}` | {c}/{n} |" for k, c in sorted(counter.items())]
        lines.append("")
    lines += ["## FIT file message types", ""]
    if not fit_checked:
        lines.append("Install `fitdecode` (pip install fitdecode) to inspect FIT files.")
    else:
        lines += ["| FIT message | dives containing it |", "|---|---|"]
        lines += [f"| `{k}` | {c}/{fit_dives} |" for k, c in sorted(fit_counts.items())]
        lines += ["", "Dive-specific messages to look for: `dive_summary`, `dive_settings`, `dive_gas`, "
                  "`tank_update`, `tank_summary`, and `record` (depth and temperature samples)."]
    out = args.data_dir / "report.md"
    out.write_text("\n".join(lines) + "\n")
    print(f"Report written to {out}")


# ---------------------------------------------------------------- main

def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR, help="where dives are saved (default: ./data)")
    p.add_argument("-v", "--verbose", action="store_true", help="print each API call")
    sub = p.add_subparsers(dest="cmd", required=True)

    t = sub.add_parser("types", help="list activity types")
    t.add_argument("--dives-only", action="store_true", help="show only dive types")
    t.add_argument("--raw", action="store_true", help="print the raw API response")
    t.set_defaults(func=cmd_types)

    s = sub.add_parser("sync", help="download new dives")
    s.add_argument("--start-date", help="only activities on/after YYYY-MM-DD")
    s.add_argument("--end-date", help="only activities on/before YYYY-MM-DD")
    s.add_argument("--max", type=int, default=0, help="stop after N new dives (handy for a first test)")
    s.add_argument("--refresh", action="store_true", help="re-download dives already saved")
    s.add_argument("--no-fit", action="store_true", help="skip FIT file downloads")
    s.add_argument("--all-types", action="store_true", help="save every activity, not just dives")
    s.set_defaults(func=cmd_sync)

    sub.add_parser("report", help="summarize fields in saved dives").set_defaults(func=cmd_report)

    args = p.parse_args()
    load_dotenv()
    global BASE_URL
    BASE_URL = os.environ.get("GARMIN_PERSONAL_API_BASE_URL", BASE_URL)
    args.func(args)


if __name__ == "__main__":
    main()
