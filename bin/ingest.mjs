#!/usr/bin/env node
// Load OpenAQ archive day files into the SQLite warehouse.
//
// Usage:
//   node bin/ingest.mjs --db aq.sqlite --month 5661:2025-03 [--month 6140341:2025-03 ...]
//   node bin/ingest.mjs --db test.sqlite --csv fixtures/day-sample.csv --station 5661
//
// The archive is the keyless OpenAQ open-data bucket on S3. One HTTP request
// per day file, no credentials, no API key. A missing day file is skipped: the
// warehouse records what the archive holds, not what it wishes it held.
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { applySchema, exec, lit } from './lib.mjs';

export const BUCKET = 'https://openaq-data-archive.s3.amazonaws.com';
export const SCHEMA_DIR = join(import.meta.dirname, '..', 'sql');

/** Minimal RFC4180-ish CSV parser: quotes, doubled quotes, embedded newlines. */
export function parseCsv(text) {
  const rows = [];
  let field = '';
  let row = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += c;
      continue;
    }
    if (c === '"') { inQuotes = true; continue; }
    if (c === ',') { row.push(field); field = ''; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (c === '\r') continue;
    field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows.shift().map((h) => h.trim());
  return rows
    .filter((r) => r.length === header.length && r.some((v) => v !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

/** "Karve Road Pune, Pune - MPCB-3379567" -> { station, city, provider } */
export function parseLocationName(name) {
  const clean = (name || '').trim();
  let left = clean;
  let provider = '';
  const dash = clean.lastIndexOf(' - ');
  if (dash !== -1) { left = clean.slice(0, dash); provider = clean.slice(dash + 3).trim(); }
  const comma = left.lastIndexOf(',');
  if (comma !== -1) {
    return {
      station: left.slice(0, comma).trim(),
      city: left.slice(comma + 1).replace(/-\d{4,}$/, '').trim(),
      provider,
    };
  }
  return { station: left.trim(), city: '', provider };
}

/** Minutes between consecutive timestamps, median of the positive gaps. */
export function medianGapMinutes(timestamps) {
  const ts = [...new Set(timestamps)].map((t) => Date.parse(t)).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < ts.length; i++) {
    const gap = (ts[i] - ts[i - 1]) / 60000;
    if (gap > 0) gaps.push(gap);
  }
  if (!gaps.length) return null;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/**
 * Turn raw archive rows into one row per station, parameter and local date.
 *
 * The local date is the date part of each row's own timestamp, offset
 * preserved: the archive's day files are UTC days, so a station away from UTC
 * has rows from two local dates in one file and the grouping has to follow the
 * data rather than the filename. Repeated timestamps (re-uploads, parallel
 * sensors) are averaged first so one instant cannot outvote the rest of the day.
 */
export function toDailyRows(rows) {
  const groups = new Map();
  for (const r of rows) {
    const value = Number(r.value);
    const ts = r.datetime;
    if (!Number.isFinite(value) || !ts) continue;
    const localDate = ts.slice(0, 10);
    const units = (r.units || '').trim();
    const parameter = (r.parameter || '').trim();
    if (!localDate || !units || !parameter) continue;
    const key = `${r.location_id}|${parameter}|${units}|${localDate}`;
    if (!groups.has(key)) groups.set(key, { locationId: Number(r.location_id), parameter, units, localDate, byTs: new Map() });
    const g = groups.get(key);
    if (!g.byTs.has(ts)) g.byTs.set(ts, []);
    g.byTs.get(ts).push(value);
  }
  const out = [];
  for (const g of groups.values()) {
    const tsMeans = [...g.byTs.values()].map((vs) => vs.reduce((a, b) => a + b, 0) / vs.length);
    const values = [...g.byTs.values()].flat();
    const n = g.byTs.size;
    const gap = medianGapMinutes([...g.byTs.keys()]);
    const expected = gap && gap <= 30 ? Math.max(1, Math.round(1440 / gap)) : 24;
    out.push({
      locationId: g.locationId,
      parameter: g.parameter,
      localDate: g.localDate,
      units: g.units,
      mean: tsMeans.reduce((a, b) => a + b, 0) / tsMeans.length,
      vmin: Math.min(...values),
      vmax: Math.max(...values),
      nSamples: n,
      expectedSamples: expected,
      coverage: Math.min(1, n / expected),
      cadenceMinutes: gap ? Math.round(gap) : 60,
    });
  }
  return out.sort((a, b) => a.localDate.localeCompare(b.localDate) || a.parameter.localeCompare(b.parameter));
}

async function fetchDayFile(locationId, year, month, day) {
  const key = `records/csv.gz/locationid=${locationId}/year=${String(year).padStart(4, '0')}/` +
    `month=${String(month).padStart(2, '0')}/location-${locationId}-` +
    `${String(year).padStart(4, '0')}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}.csv.gz`;
  const res = await fetch(`${BUCKET}/${key}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`archive answered ${res.status} for ${key}`);
  return gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8');
}

export async function ingestMonth(dbPath, locationId, month) {
  const [year, mon] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  let files = 0;
  const rows = [];
  for (let day = 1; day <= lastDay; day++) {
    const text = await fetchDayFile(locationId, year, mon, day);
    if (text === null) continue;
    files++;
    rows.push(...parseCsv(text));
  }
  const daily = toDailyRows(rows);
  writeDailyRows(dbPath, daily, rows);
  return { files, rows: rows.length, daily: daily.length };
}

export function writeDailyRows(dbPath, daily, rawRows) {
  if (!daily.length) return;
  const first = rawRows.find((r) => r.location);
  const meta = parseLocationName(first?.location || '');
  const cadence = daily[0].cadenceMinutes;
  const statements = [
    `INSERT OR REPLACE INTO stations (station_id, name, city, provider, lat, lon, cadence_minutes) VALUES (` +
      `${lit(daily[0].locationId)}, ${lit(first?.location || '')}, ${lit(meta.city)}, ` +
      `${lit(meta.provider)}, ${lit(Number(first?.lat) || null)}, ${lit(Number(first?.lon) || null)}, ${lit(cadence)});`,
  ];
  for (const d of daily) {
    statements.push(
      `INSERT OR REPLACE INTO daily (station_id, parameter, local_date, units, mean, vmin, vmax,` +
      ` n_samples, expected_samples, coverage) VALUES (${lit(d.locationId)}, ${lit(d.parameter)},` +
      ` ${lit(d.localDate)}, ${lit(d.units)}, ${lit(Number(d.mean.toFixed(4)))},` +
      ` ${lit(Number(d.vmin.toFixed(4)))}, ${lit(Number(d.vmax.toFixed(4)))}, ${lit(d.nSamples)},` +
      ` ${lit(d.expectedSamples)}, ${lit(Number(d.coverage.toFixed(6)))});`);
  }
  exec(dbPath, `BEGIN;\n${statements.join('\n')}\nCOMMIT;\n`);
}

async function main(argv) {
  const args = { db: null, months: [], csv: null, station: null, schema: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') args.db = argv[++i];
    else if (a === '--month') args.months.push(argv[++i]);
    else if (a === '--csv') args.csv = argv[++i];
    else if (a === '--station') args.station = Number(argv[++i]);
    else if (a === '--no-schema') args.schema = false;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.db) throw new Error('--db is required');
  mkdirSync(dirname(args.db), { recursive: true });
  if (args.schema) applySchema(args.db, SCHEMA_DIR);

  if (args.csv) {
    const { readFileSync } = await import('node:fs');
    const rows = parseCsv(readFileSync(args.csv, 'utf8'));
    if (args.station) for (const r of rows) r.location_id = String(args.station);
    const daily = toDailyRows(rows);
    writeDailyRows(args.db, daily, rows);
    console.log(JSON.stringify({ source: args.csv, rows: rows.length, daily: daily.length }));
    return;
  }
  for (const spec of args.months) {
    const [id, month] = spec.split(':');
    const result = await ingestMonth(args.db, Number(id), month);
    console.log(JSON.stringify({ station: Number(id), month, ...result }));
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exit(1); });
}
