"""Tests for push_d1.py against a fake D1 that runs the Worker's real D1 migrations in SQLite."""

import sqlite3
from pathlib import Path

import pytest

import build_db
import push_d1

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = sorted((ROOT / "worker" / "migrations").glob("*.sql"))


class FakeD1:
    """In-memory stand-in for D1 with the same schema; records every write request."""

    def __init__(self):
        self.con = sqlite3.connect(":memory:")
        self.con.row_factory = sqlite3.Row
        for m in MIGRATIONS:
            self.con.executescript(m.read_text())
        self.writes = 0

    def query(self, sql, params=None):
        return [dict(r) for r in self.con.execute(sql, params or [])]

    def script(self, statements):
        for chunk in push_d1.chunk_statements(statements):
            assert len(chunk.encode()) <= push_d1.MAX_SQL_BYTES + 200
            self.con.executescript(chunk)
            self.writes += 1


def local_db(dives):
    """A local database like build_db.py makes: dives as (id, start, name, lat, lon, n_samples)."""
    con = sqlite3.connect(":memory:")
    con.executescript(build_db.SCHEMA)
    for seq, (did, start, name, lat, lon, n) in enumerate(dives, 1):
        con.execute("INSERT INTO dives (id, seq, start_local, start_gmt, name, source, lat, lon, max_depth_m, has_profile) "
                    "VALUES (?, ?, ?, ?, ?, 'watch', ?, ?, 18.5, ?)", (did, seq, start, start, name, lat, lon, int(n > 0)))
        con.executemany("INSERT INTO samples VALUES (?, ?, ?, 27.0, NULL)", [(did, t, t / 10) for t in range(n)])
    return con


DIVES = [
    (1, "2024-03-01 09:00:00", "Ni'ihau Arches", 21.9, -160.2, 1200),
    (2, "2024-03-01 11:00:00", "Single-Gas Dive", None, None, 900),
    (3, "2024-03-02 09:00:00", "Salt Pier", 12.1, -68.3, 0),
]


def fake_locate(calls):
    def look_up(lat, lon):
        calls.append((lat, lon))
        return {"area": "Somewhere", "country": "Nowhere", "nearby_sites": [{"name": "Reef", "distance_m": 10}],
                "dive_centres": []}
    return look_up


def test_local_and_d1_dive_columns_match():
    local = {r[1] for r in local_db([]).execute("PRAGMA table_info(dives)")}
    remote = {r["name"] for r in FakeD1().query("PRAGMA table_info(dives)")}
    assert local == remote


def test_first_push_sends_everything_and_numbers_dives():
    d1, calls = FakeD1(), []
    report = push_d1.push(local_db(DIVES), d1, locate_fn=fake_locate(calls))

    assert d1.query("SELECT id, name, seq FROM dives ORDER BY id") == [
        {"id": 1, "name": "Ni'ihau Arches", "seq": 1},
        {"id": 2, "name": "Single-Gas Dive", "seq": 2},
        {"id": 3, "name": "Salt Pier", "seq": 3},
    ]
    assert d1.query("SELECT COUNT(*) AS n FROM samples")[0]["n"] == 2100
    assert report.samples_dives == 2 and report.samples_rows == 2100
    assert len(report.dives_new) == 3
    assert sorted(calls) == [(12.1, -68.3), (21.9, -160.2)]
    geo = d1.query("SELECT dive_id, area, nearby_sites FROM geo ORDER BY dive_id")
    assert geo[0] == {"dive_id": 1, "area": "Somewhere", "nearby_sites": '[{"name": "Reef", "distance_m": 10}]'}


def test_second_push_only_sends_changes_and_keeps_site_edits():
    d1, calls = FakeD1(), []
    push_d1.push(local_db(DIVES), d1, locate_fn=fake_locate(calls))
    # Edits made on the site: dive 1 hidden, a pin picked for dive 2.
    d1.con.execute("INSERT INTO enrichment (dive_id, hidden, notes) VALUES (1, 1, 'not mine')")
    d1.con.execute("INSERT INTO enrichment (dive_id, lat, lon) VALUES (2, 21.95, -160.25)")
    calls.clear()

    more = DIVES + [(4, "2024-03-03 09:00:00", "Hilma Hooker", None, None, 50)]
    report = push_d1.push(local_db(more), d1, locate_fn=fake_locate(calls))

    assert report.dives_new == ["2024-03-03 09:00:00  Hilma Hooker"]
    assert report.samples_dives == 1  # only the new dive's profile
    assert calls == [(21.95, -160.25)]  # only the picked pin is new
    assert d1.query("SELECT id, seq FROM dives ORDER BY id") == [
        {"id": 1, "seq": None}, {"id": 2, "seq": 1}, {"id": 3, "seq": 2}, {"id": 4, "seq": 3}]
    assert d1.query("SELECT notes, hidden FROM enrichment WHERE dive_id = 1") == [{"notes": "not mine", "hidden": 1}]


def test_failed_lookup_is_saved_as_error_and_retried():
    d1 = FakeD1()

    def broken(lat, lon):
        raise RuntimeError("Overpass unavailable")

    report = push_d1.push(local_db(DIVES[:1]), d1, locate_fn=broken)
    assert report.lookup_failed == 1
    assert d1.query("SELECT error FROM geo") == [{"error": "Overpass unavailable"}]
    calls = []
    push_d1.push(local_db(DIVES[:1]), d1, locate_fn=fake_locate(calls))
    assert calls == [(21.9, -160.2)]


def test_dry_run_writes_nothing():
    d1 = FakeD1()
    report = push_d1.push(local_db(DIVES), d1, dry_run=True, locate_fn=lambda *a: pytest.fail("no lookups"))
    assert d1.writes == 0
    assert len(report.dives_new) == 3 and report.looked_up == 2


@pytest.mark.parametrize("value, sql", [
    (None, "NULL"), (3, "3"), (2.5, "2.5"), (float("nan"), "NULL"), ("Ni'ihau", "'Ni''ihau'"), (True, "1"),
])
def test_lit(value, sql):
    assert push_d1.lit(value) == sql


def test_chunks_stay_under_the_limit():
    chunks = push_d1.chunk_statements(["x" * 40] * 10, limit=100)
    assert len(chunks) == 5 and all(len(c) <= 100 for c in chunks)
