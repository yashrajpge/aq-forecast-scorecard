// Metric tests over the same fixture: ten days of PM2.5 rising by 10 µg/m³.
//
// Every number here is checkable by hand:
//   persistence  predicts 10*(d-1) for day d, so it is off by exactly 10 every day
//   weekly_naive predicts 10*(d-7), so it is off by 70 on the three days it covers
//   the India 24h PM2.5 level is 60, so days 7-10 are exceedance days
//   persistence forecasts above 60 from day 8, so it catches 3 of the 4
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsv, toDailyRows, writeDailyRows } from '../bin/ingest.mjs';
import { applySchema, exec, query } from '../bin/lib.mjs';

const FIXTURE = new URL('../fixtures/day-sample.csv', import.meta.url).pathname;

function scoredDb() {
  const db = join(mkdtempSync(join(tmpdir(), 'aqfc-')), 'metrics.sqlite');
  applySchema(db, new URL('../sql', import.meta.url).pathname);
  const rows = parseCsv(readFileSync(FIXTURE, 'utf8'));
  writeDailyRows(db, toDailyRows(rows), rows);
  return db;
}

test('no scored forecast leans on its own target day', () => {
  const db = scoredDb();
  const [{ n }] = query(db, 'SELECT COUNT(*) AS n FROM scored_forecasts WHERE made_on >= target_date');
  assert.equal(n, 0);
});

test('persistence is off by exactly ten every day it can forecast', () => {
  const db = scoredDb();
  const rows = query(db, `SELECT month, n_days, mae, rmse FROM model_month_scores
                          WHERE model = 'persistence' AND month = '2025-03'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n_days, 9);          // day 1 has no previous day
  assert.equal(rows[0].mae, 10);
  assert.equal(rows[0].rmse, 10);
});

test('weekly naive is off by seventy on the three days it covers', () => {
  const db = scoredDb();
  const [row] = query(db, `SELECT n_days, mae FROM model_month_scores
                           WHERE model = 'weekly_naive' AND month = '2025-03'`);
  assert.equal(row.n_days, 3);              // days 8, 9, 10 have a day a week earlier
  assert.equal(row.mae, 70);
});

test('skill is measured against persistence in the same slice', () => {
  const db = scoredDb();
  const rows = query(db, `SELECT model, skill_vs_persistence FROM model_skill
                          WHERE month = '2025-03' ORDER BY model`);
  const byModel = Object.fromEntries(rows.map((r) => [r.model, r.skill_vs_persistence]));
  assert.equal(byModel.persistence, 0);     // a model against itself
  assert.equal(byModel.weekly_naive, -6);   // 1 - 70/10: far worse than persistence
});

test('the exceedance matrix counts hits, misses and correct negatives', () => {
  const db = scoredDb();
  const [row] = query(db, `SELECT * FROM exceedance_scores
                           WHERE model = 'persistence' AND month = '2025-03'`);
  assert.equal(row.threshold_label, 'India NAAQS 24h PM2.5');
  assert.equal(row.n_days, 9);
  assert.equal(row.hits, 3);                // days 8, 9, 10 forecast above 60 and were
  assert.equal(row.misses, 1);              // day 7: forecast 60, actual 70
  assert.equal(row.false_alarms, 0);
  assert.equal(row.correct_negatives, 5);   // days 2-6
  assert.equal(row.pod, 0.75);
  assert.equal(row.far, 0);
});

test('the least-squares trend predicts an exactly linear series exactly', () => {
  // Twenty days of a perfectly straight line: 10, 20, 30, ... The fit over the
  // previous fourteen days must recover it, so every trend forecast is exact.
  const db = join(mkdtempSync(join(tmpdir(), 'aqfc-')), 'trend.sqlite');
  applySchema(db, new URL('../sql', import.meta.url).pathname);
  const statements = [`INSERT INTO stations (station_id, name) VALUES (1, 'Line, Test - L1');`];
  for (let day = 1; day <= 20; day++) {
    const date = `2025-04-${String(day).padStart(2, '0')}`;
    statements.push(`INSERT INTO daily (station_id, parameter, local_date, units, mean, vmin, vmax,
      n_samples, expected_samples, coverage) VALUES (1, 'pm25', '${date}', 'µg/m³', ${10 * day},
      ${10 * day}, ${10 * day}, 24, 24, 1.0);`);
  }
  exec(db, statements.join('\n'));
  const rows = query(db, `SELECT target_date, ROUND(predicted, 6) AS predicted, actual
                          FROM scored_forecasts WHERE model = 'trend_ols' ORDER BY target_date`);
  // The first ten days have fewer than ten days of history, so no fit is made.
  assert.equal(rows.length, 10);
  assert.equal(rows[0].target_date, '2025-04-11');
  for (const r of rows) assert.equal(r.predicted, r.actual);
});

test('coverage of the record is reported next to the scores', () => {
  const db = scoredDb();
  const [row] = query(db, `SELECT * FROM data_coverage WHERE month = '2025-03'`);
  assert.equal(row.days_present, 10);
  assert.equal(row.days_scorable, 10);
  assert.equal(row.mean_coverage, 1);
});

test('a day below two-thirds coverage is not scored', () => {
  const db = scoredDb();
  // Drop day 9 to a quarter of its samples: it must leave the scored set while
  // staying visible in the record's coverage.
  exec(db, `UPDATE daily SET coverage = 0.25 WHERE local_date = '2025-03-09'`);
  const [{ n }] = query(db, `SELECT COUNT(*) AS n FROM scored_forecasts
                             WHERE target_date = '2025-03-09'`);
  assert.equal(n, 0);
  const [cov] = query(db, `SELECT days_scorable, days_present FROM data_coverage WHERE month = '2025-03'`);
  assert.equal(cov.days_present, 10);
  assert.equal(cov.days_scorable, 9);
});
