// Ingest tests: parsing, grouping and coverage, against a committed fixture.
//
// The fixture is synthetic on purpose (fixtures/day-sample.csv: station 9999,
// ten days of hourly PM2.5 rising by 10 µg/m³ a day) so every expected number
// below can be checked by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { medianGapMinutes, parseCsv, parseLocationName, toDailyRows, writeDailyRows } from '../bin/ingest.mjs';
import { applySchema, query } from '../bin/lib.mjs';

const FIXTURE = new URL('../fixtures/day-sample.csv', import.meta.url).pathname;

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'aqfc-'));
  const db = join(dir, 'test.sqlite');
  applySchema(db, new URL('../sql', import.meta.url).pathname);
  const rows = parseCsv(readFileSync(FIXTURE, 'utf8'));
  writeDailyRows(db, toDailyRows(rows), rows);
  return db;
}

test('the CSV parser keeps a quoted field with a comma in it', () => {
  const rows = parseCsv('a,b\n"x, y",2\n');
  assert.deepEqual(rows, [{ a: 'x, y', b: '2' }]);
});

test('the CSV parser handles a doubled quote', () => {
  const rows = parseCsv('a\n"say ""hi"""\n');
  assert.deepEqual(rows, [{ a: 'say "hi"' }]);
});

test('a location name splits into station, city and provider', () => {
  assert.deepEqual(parseLocationName('Karve Road Pune, Pune - MPCB-3379567'),
    { station: 'Karve Road Pune', city: 'Pune', provider: 'MPCB-3379567' });
  assert.deepEqual(parseLocationName('Nowhere'), { station: 'Nowhere', city: '', provider: '' });
});

test('the median gap of an hourly series is 60 minutes', () => {
  const stamps = Array.from({ length: 24 }, (_, h) => `2025-03-01T${String(h).padStart(2, '0')}:00:00+05:30`);
  assert.equal(medianGapMinutes(stamps), 60);
});

test('daily grouping takes the mean of per-timestamp means', () => {
  const rows = [
    { location_id: '1', parameter: 'pm25', units: 'µg/m³', datetime: '2025-03-01T00:00:00+00:00', value: '10' },
    // a re-upload at the same instant must not outvote the rest of the day
    { location_id: '1', parameter: 'pm25', units: 'µg/m³', datetime: '2025-03-01T00:00:00+00:00', value: '20' },
    { location_id: '1', parameter: 'pm25', units: 'µg/m³', datetime: '2025-03-01T01:00:00+00:00', value: '40' },
  ];
  const [day] = toDailyRows(rows);
  assert.equal(day.nSamples, 2);
  assert.equal(day.mean, 27.5);        // mean(15, 40): the instant's own mean first
  assert.equal(day.vmax, 40);
  assert.equal(day.vmin, 10);
});

test('coverage is measured against the observed cadence', () => {
  const hourly = Array.from({ length: 12 }, (_, h) => ({
    location_id: '1', parameter: 'pm25', units: 'µg/m³',
    datetime: `2025-03-01T${String(h).padStart(2, '0')}:00:00+00:00`, value: '5',
  }));
  const [day] = toDailyRows(hourly);
  assert.equal(day.expectedSamples, 24);
  assert.equal(day.coverage, 0.5);
});

test('the fixture loads into ten daily rows with full coverage', () => {
  const db = freshDb();
  const rows = query(db, 'SELECT * FROM daily ORDER BY local_date');
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.map((r) => r.local_date), Array.from({ length: 10 }, (_, i) => `2025-03-${String(i + 1).padStart(2, '0')}`));
  assert.deepEqual(rows.map((r) => r.mean), Array.from({ length: 10 }, (_, i) => 10 * (i + 1)));
  assert.ok(rows.every((r) => r.coverage === 1 && r.n_samples === 24 && r.expected_samples === 24));
  const [station] = query(db, 'SELECT * FROM stations');
  assert.equal(station.station_id, 9999);
  assert.equal(station.city, 'Pune');
  assert.equal(station.provider, 'T1');
});
