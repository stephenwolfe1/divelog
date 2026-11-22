-- Photos and videos attached to dives. Files live in the R2 bucket divelog-media.

CREATE TABLE IF NOT EXISTS media (
    id            TEXT PRIMARY KEY,                    -- random UUID
    dive_id       INTEGER NOT NULL,
    kind          TEXT NOT NULL,                       -- 'photo' or 'video'
    r2_key        TEXT NOT NULL,                       -- original file
    thumb_key     TEXT,                                -- small JPEG made in the browser, if it could make one
    filename      TEXT,
    content_type  TEXT,
    bytes         INTEGER,
    width         INTEGER,
    height        INTEGER,
    duration_s    REAL,
    caption       TEXT,
    taken_at      TEXT,                                -- the file's modified time, from the browser
    sort          INTEGER NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'uploading',   -- 'uploading' until every part is in R2, then 'ready'
    upload_id     TEXT,                                -- R2 multipart upload while uploading
    created_at    TEXT
);

CREATE INDEX IF NOT EXISTS media_dive ON media (dive_id, sort);
