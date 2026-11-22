-- Schema for the divelog D1 database.
-- dives, samples and geo are written by the sync job (from Garmin); enrichment is written by the site.

CREATE TABLE IF NOT EXISTS dives (
    id                   INTEGER PRIMARY KEY,
    seq                  INTEGER,          -- chronological dive number in this log (hidden dives: NULL)
    garmin_dive_number   INTEGER,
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
    device               TEXT,
    has_profile          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS samples (
    dive_id  INTEGER NOT NULL,
    t_s      INTEGER NOT NULL,
    depth_m  REAL,
    temp_c   REAL,
    hr       INTEGER,
    PRIMARY KEY (dive_id, t_s)
) WITHOUT ROWID;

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
    hidden      INTEGER NOT NULL DEFAULT 0,
    lat         REAL,
    lon         REAL,
    updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS geo (
    dive_id       INTEGER PRIMARY KEY,
    lat           REAL,
    lon           REAL,
    area          TEXT,
    region        TEXT,
    country       TEXT,
    country_code  TEXT,
    display_name  TEXT,
    nearby_sites  TEXT,
    dive_centres  TEXT,
    looked_up_at  TEXT,
    error         TEXT
);

CREATE INDEX IF NOT EXISTS dives_start_gmt ON dives (start_gmt);
CREATE INDEX IF NOT EXISTS dives_seq ON dives (seq);
