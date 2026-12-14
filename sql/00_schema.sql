-- Schema for the forecast scorecard.
--
-- One row per station, parameter and local date. The archive's day files are
-- UTC days, so the local date comes from each row's own timestamp offset; the
-- ingest step does that grouping and this file only stores the result.
--
-- coverage is n_samples / expected_samples, where expected_samples comes from
-- the station's observed cadence (1440 / median gap between timestamps), so a
-- half day of 5-minute data is thin rather than full.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stations (
    station_id            INTEGER PRIMARY KEY,
    name                  TEXT    NOT NULL,
    city                  TEXT    NOT NULL DEFAULT '',
    provider              TEXT    NOT NULL DEFAULT '',
    lat                   REAL,
    lon                   REAL,
    cadence_minutes       INTEGER NOT NULL DEFAULT 60
);

CREATE TABLE IF NOT EXISTS daily (
    station_id            INTEGER NOT NULL REFERENCES stations(station_id),
    parameter             TEXT    NOT NULL,
    local_date            TEXT    NOT NULL,          -- YYYY-MM-DD, station-local
    units                 TEXT    NOT NULL,
    mean                  REAL    NOT NULL,
    vmin                  REAL    NOT NULL,
    vmax                  REAL    NOT NULL,
    n_samples             INTEGER NOT NULL,
    expected_samples      INTEGER NOT NULL,
    coverage              REAL    NOT NULL,
    PRIMARY KEY (station_id, parameter, local_date)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS daily_by_date ON daily (local_date);

-- Reference levels used to turn a continuous forecast into an exceedance
-- forecast. Values are daily screening levels, not regulatory determinations;
-- each row names its source so a number is never anonymous. One comparison
-- level per parameter and unit keeps the join unambiguous; other published
-- levels are listed in the README rather than competing here.
CREATE TABLE IF NOT EXISTS thresholds (
    parameter             TEXT    NOT NULL,
    units                 TEXT    NOT NULL,
    threshold             REAL    NOT NULL,
    label                 TEXT    NOT NULL,
    source                TEXT    NOT NULL,
    PRIMARY KEY (parameter, units)
);

INSERT OR IGNORE INTO thresholds (parameter, units, threshold, label, source) VALUES
    ('pm25', 'µg/m³',  60.0, 'India NAAQS 24h PM2.5',
     'CPCB National Ambient Air Quality Standards (2009), 24-hour PM2.5'),
    ('pm10', 'µg/m³', 100.0, 'India NAAQS 24h PM10',
     'CPCB National Ambient Air Quality Standards (2009), 24-hour PM10');
