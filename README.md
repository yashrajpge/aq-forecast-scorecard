# aq-forecast-scorecard

Forecast verification in SQL: does an air-quality forecaster actually beat "tomorrow looks
like today", and does it catch the days that matter?

This is a small analytics warehouse for model evaluation. Archived daily means go into
SQLite, the forecasters are expressed as SQL views, and the metrics - error, skill against
persistence, and the categorical hit/miss/false-alarm matrix for exceedance days - are SQL
too. The output is a static dashboard built from the same queries. No Python, no npm
dependencies, no API keys: `sqlite3` and Node are all it needs.

![The scorecard dashboard](docs/dashboard.png)

## Why this exists

A forecast that cannot beat persistence is not a forecast, it is a lag. A forecast that
never predicts an exceedance day is useless for the decision people actually make. And a
scorecard built on thin days quietly flatters every model. This tool measures all three and
prints the numbers per station and per month, so a good month cannot hide a bad one.

## The forecasters, in SQL

Every model is deterministic and uses only data from before its target day; a scored row
carries `made_on` so a query can refuse a forecast that leans on its own answer.

| model | what it predicts |
| --- | --- |
| `persistence` | tomorrow looks like today |
| `weekly_naive` | tomorrow looks like the same weekday last week |
| `yearly_naive` | tomorrow looks like the same calendar day a year earlier |
| `trend_ols` | a straight line fitted by ordinary least squares to the previous 14 days, extrapolated to the target day (refused when the window holds fewer than ten days) |

`trend_ols` is the only fitted model, and the fit is the SQL identity
`(n*SUM(xy) - SUM(x)SUM(y)) / (n*SUM(x^2) - SUM(x)^2)` over the window, with `x` measured in
days before the target so the intercept is the prediction.

## Metrics

- **MAE and RMSE** per station, parameter, model and month.
- **Skill against persistence**: `1 - model_mae / persistence_mae` in the same slice. Zero
  means no better than persistence, negative means worse, and a slice with no paired days
  is NULL rather than a flattering zero.
- **Exceedance verification**: hits, misses, false alarms and correct negatives against a
  named reference level, with **POD** (share of exceedance days caught) and **FAR** (share
  of alarms that were wrong). Both are NULL when their denominator is empty.
- **Coverage of the record**: how many days are present, how many carry two thirds of their
  scheduled samples, and the mean coverage, because a scorecard on thin days is not a
  scorecard.

## Measured example (real archive, 2026-12-14)

Karve Road Pune (location 5661), PM2.5, the India NAAQS 24-hour level of 60 µg/m³, from the
keyless OpenAQ open-data archive. 493 daily rows over 60 days, 1,078 scored forecasts.
`yearly_naive` contributes no rows here because the archive holds no 2024-03 files for this
station, which is the kind of gap the record should show rather than hide:

| month | model | days | MAE | skill vs persistence |
| --- | --- | --- | --- | --- |
| 2025-03 | persistence | 28 | 91.59 | 0 |
| 2025-03 | trend_ols | 21 | 69.38 | +0.243 |
| 2025-03 | weekly_naive | 22 | 99.29 | -0.084 |
| 2025-04 | persistence | 21 | 20.23 | 0 |
| 2025-04 | trend_ols | 21 | 31.74 | -0.569 |
| 2025-04 | weekly_naive | 20 | 40.83 | -1.018 |

Exceedance detection over both months: `trend_ols` caught 25 of 28 exceedance days (POD
0.893) but raised 11 false alarms (FAR 0.306); `persistence` caught 23 of 30 (POD 0.767)
with 7 false alarms (FAR 0.233); `weekly_naive` caught 17 of 27 (POD 0.630) with 7 false
alarms (FAR 0.292).

The interesting part is the split: the fitted line wins in the spiky March and loses badly
in the calm April, and its better detection rate comes with more false alarms. That is the
kind of trade a single headline accuracy number hides.

Coverage of the record: 2025-03 had 31 days present and 29 scorable (mean coverage 0.904);
2025-04 had 29 present and 21 scorable (0.772). The thin days stay in the record and are
counted here; they are never silently dropped.

## Run it

```bash
# 1. Load one or more station-months straight from the keyless archive
node bin/ingest.mjs --db aq.sqlite --month 5661:2025-03 --month 5661:2025-04

# 2. Build the dashboard (one self-contained HTML file)
node bin/build-dashboard.mjs --db aq.sqlite --out dashboard.html --parameter pm25

# 3. Tests: no network, no install
node --test tests/*.test.mjs
```

The tests run against `fixtures/day-sample.csv`, a synthetic ten-day series whose every
expected number is checkable by hand: persistence is off by exactly 10, weekly-naive by
exactly 70, and the exceedance matrix is 3 hits, 1 miss, 0 false alarms, 5 correct
negatives.

## Layout

```
sql/00_schema.sql     tables, indexes, reference levels with their sources
sql/10_forecasts.sql  the four forecasters and the scored join (with the made_on guard)
sql/20_metrics.sql    error, skill, exceedance and coverage views
bin/ingest.mjs        archive day files -> daily rows (CSV parser, cadence-aware coverage)
bin/build-dashboard.mjs  queries -> one static HTML file with canvas charts
bin/lib.mjs           sqlite3 CLI helpers, no dependencies
tests/                node:test suites over a committed fixture
fixtures/             the synthetic ten-day series the tests use
```

The archive layout is
`records/csv.gz/locationid={id}/year={yyyy}/month={mm}/location-{id}-{yyyymmdd}.csv.gz`,
a gzipped CSV per UTC day. Day files are UTC days, so a station away from UTC has rows from
two local dates in one file; ingest groups by each row's own local date, averages repeated
timestamps per instant so a re-upload cannot outvote the day, and derives the day's expected
sample count from the observed cadence.

## What this does not do

- No training beyond the 14-day least-squares fit, and no uncertainty intervals. These are
  baselines: the scorecard exists to say what a real model has to beat.
- One parameter per scorecard. An error averaged across µg/m³ and °C is not a number, so the
  dashboard scores one parameter at a time and names it.
- The archive is not complete. Location 5661 has no day files for 2024-03, which is why
  `yearly_naive` has no rows in the example above: the gap is visible in the data rather
  than papered over.
- Reference levels are daily screening levels, not regulatory determinations. The legal
  standards have statistical forms this tool does not compute.

## Data attribution

Source data: the [OpenAQ](https://openaq.org) open-data archive on S3 (AWS Open Data),
read without credentials. Original monitoring providers are preserved in each station
record (e.g. `MPCB-3379567`). The synthetic fixture is the only invented data in the
repository and is labelled as such in `tests/`.
