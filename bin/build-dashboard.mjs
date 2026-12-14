#!/usr/bin/env node
// Build a self-contained dashboard from the warehouse.
//
//   node bin/build-dashboard.mjs --db aq.sqlite --out dashboard.html
//
// The output is one HTML file with the query results embedded and the charts
// drawn in plain canvas: no build step, no CDN, no dependencies. Open it from
// disk or commit it; it will not go stale silently because the header records
// exactly which queries produced it.
import { writeFileSync } from 'node:fs';
import { query } from './lib.mjs';

// Every score is for ONE parameter: an MAE averaged across µg/m³ and °C is not
// a number, so the dashboard scores a parameter at a time and says which.
const QUERIES = {
  overview: `
    SELECT (SELECT COUNT(*) FROM stations)                        AS stations,
           (SELECT COUNT(*) FROM daily)                           AS daily_rows,
           (SELECT MIN(local_date) FROM daily)                    AS first_day,
           (SELECT MAX(local_date) FROM daily)                    AS last_day,
           (SELECT COUNT(*) FROM scored_forecasts)                 AS scored_forecasts,
           (SELECT COUNT(DISTINCT model) FROM forecasts)           AS models,
           (SELECT GROUP_CONCAT(DISTINCT parameter) FROM daily)     AS parameters`,
  skill: `
    SELECT model,
           ROUND(AVG(mae), 2)   AS mae,
           ROUND(AVG(rmse), 2)  AS rmse,
           ROUND(AVG(skill_vs_persistence), 3) AS skill,
           COUNT(*)             AS slices
    FROM model_skill
    WHERE parameter = :param
    GROUP BY model
    ORDER BY mae`,
  by_month: `
    SELECT model, month, ROUND(AVG(mae), 2) AS mae
    FROM model_month_scores
    WHERE parameter = :param
    GROUP BY model, month
    ORDER BY month, model`,
  exceedance: `
    SELECT model,
           SUM(hits)             AS hits,
           SUM(misses)           AS misses,
           SUM(false_alarms)     AS false_alarms,
           SUM(correct_negatives) AS correct_negatives,
           ROUND(1.0 * SUM(hits) / NULLIF(SUM(hits) + SUM(misses), 0), 3)          AS pod,
           ROUND(1.0 * SUM(false_alarms) / NULLIF(SUM(hits) + SUM(false_alarms), 0), 3) AS far
    FROM exceedance_scores
    WHERE parameter = :param
    GROUP BY model
    ORDER BY pod DESC`,
  stations: `
    SELECT s.name, m.month, m.model, m.n_days, ROUND(m.mae, 2) AS mae,
           ROUND(m.skill_vs_persistence, 3) AS skill
    FROM model_skill m
    JOIN stations s ON s.station_id = m.station_id
    WHERE m.parameter = :param
    ORDER BY s.name, m.month, m.model`,
  coverage: `
    SELECT s.name, c.month, c.days_present, c.days_scorable,
           ROUND(c.mean_coverage, 3) AS mean_coverage
    FROM data_coverage c
    JOIN stations s ON s.station_id = c.station_id
    WHERE c.parameter = :param
    ORDER BY s.name, c.month`,
};

export function buildData(dbPath, parameter = 'pm25') {
  const out = {};
  for (const [name, sql] of Object.entries(QUERIES)) {
    // The :param placeholder keeps one parameter per scorecard; it is
    // substituted here rather than bound because the sqlite3 CLI takes text.
    out[name] = query(dbPath, sql.replaceAll(':param', `'${parameter.replaceAll("'", "''")}'`));
  }
  return out;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render(data) {
  const o = data.overview[0] || {};
  const param = data.parameter;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Forecast scorecard</title>
<style>
  :root { --bg:#0d1117; --panel:#161b22; --line:#243040; --text:#e6edf3; --muted:#8fa1b3;
          --accent:#58a6ff; --warn:#f0b429; --good:#3fb950; }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px; background:var(--bg); color:var(--text);
         font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin:0 0 22px; }
  .cards { display:flex; gap:12px; flex-wrap:wrap; margin-bottom:22px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:12px 16px; }
  .card b { display:block; font-size:20px; }
  .card span { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:18px; }
  h2 { font-size:15px; margin:0 0 12px; }
  canvas { width:100%; height:260px; display:block; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:right; padding:6px 8px; border-bottom:1px solid var(--line); }
  th:first-child, td:first-child { text-align:left; }
  th { color:var(--muted); font-weight:600; }
  .neg { color:var(--warn); }
  .pos { color:var(--good); }
  footer { color:var(--muted); font-size:12px; margin-top:8px; }
</style>
</head>
<body>
  <h1>Forecast scorecard</h1>
  <p class="sub">Persistence, weekly-naive and yearly-naive baselines plus a least-squares trend,
     scored against archived daily means of <b>${esc(param)}</b> only: an error averaged across
     µg/m³ and °C would be meaningless.
     Every forecast uses only data from before its target day.
     Parameters in the warehouse: ${esc(o.parameters)}.</p>

  <div class="cards">
    <div class="card"><b>${esc(o.stations)}</b><span>stations</span></div>
    <div class="card"><b>${esc(o.daily_rows)}</b><span>daily rows</span></div>
    <div class="card"><b>${esc(o.first_day)} → ${esc(o.last_day)}</b><span>record</span></div>
    <div class="card"><b>${esc(o.scored_forecasts)}</b><span>scored forecasts</span></div>
    <div class="card"><b>${esc(o.models)}</b><span>baselines</span></div>
  </div>

  <section>
    <h2>Mean absolute error by month</h2>
    <canvas id="mae" width="900" height="260"></canvas>
  </section>

  <section>
    <h2>Skill against persistence (1 = perfect, 0 = no better, negative = worse)</h2>
    <table id="skill"></table>
  </section>

  <section>
    <h2>Exceedance detection</h2>
    <table id="exceedance"></table>
    <footer>POD is the share of exceedance days caught; FAR the share of alarms that were wrong.
      Both are blank when their denominator is empty, never zero.</footer>
  </section>

  <section>
    <h2>Per station and month</h2>
    <table id="stations"></table>
  </section>

  <section>
    <h2>What the record actually covers</h2>
    <table id="coverage"></table>
    <footer>A day needs two thirds of its scheduled samples to be scored; the rest stay in the record
      and are counted here, never silently dropped.</footer>
  </section>

<script>
const DATA = ${JSON.stringify(data)};
const COLORS = ['#58a6ff', '#3fb950', '#f0b429', '#db6d28'];

function table(id, rows, cols) {
  const el = document.getElementById(id);
  if (!rows.length) { el.innerHTML = '<tr><td>no rows</td></tr>'; return; }
  const head = '<tr>' + cols.map(c => '<th>' + c.label + '</th>').join('') + '</tr>';
  const body = rows.map(r => '<tr>' + cols.map(c => {
    const v = r[c.key];
    const cls = (c.key === 'skill' && v !== null) ? (v > 0 ? ' class="pos"' : (v < 0 ? ' class="neg"' : '')) : '';
    return '<td' + cls + '>' + (v === null || v === undefined ? '—' : v) + '</td>';
  }).join('') + '</tr>').join('');
  el.innerHTML = head + body;
}

table('skill', DATA.skill, [
  { key: 'model', label: 'baseline' }, { key: 'mae', label: 'MAE' },
  { key: 'rmse', label: 'RMSE' }, { key: 'skill', label: 'skill vs persistence' },
  { key: 'slices', label: 'station-months' },
]);
table('exceedance', DATA.exceedance, [
  { key: 'model', label: 'baseline' }, { key: 'hits', label: 'hits' },
  { key: 'misses', label: 'misses' }, { key: 'false_alarms', label: 'false alarms' },
  { key: 'correct_negatives', label: 'correct negatives' },
  { key: 'pod', label: 'POD' }, { key: 'far', label: 'FAR' },
]);
table('stations', DATA.stations, [
  { key: 'name', label: 'station' }, { key: 'month', label: 'month' },
  { key: 'model', label: 'baseline' },
  { key: 'n_days', label: 'days' }, { key: 'mae', label: 'MAE' },
  { key: 'skill', label: 'skill' },
]);
table('coverage', DATA.coverage, [
  { key: 'name', label: 'station' }, { key: 'month', label: 'month' },
  { key: 'days_present', label: 'days in record' }, { key: 'days_scorable', label: 'days scorable' },
  { key: 'mean_coverage', label: 'mean coverage' },
]);

// Grouped bars: one group per month, one bar per baseline.
(function () {
  const c = document.getElementById('mae'), ctx = c.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth || 900, h = c.clientHeight || 260;
  c.width = w * dpr; c.height = h * dpr; ctx.scale(dpr, dpr);
  const rows = DATA.by_month;
  if (!rows.length) { ctx.fillStyle = '#8fa1b3'; ctx.fillText('no scored forecasts', 10, 20); return; }
  const months = [...new Set(rows.map(r => r.month))];
  const models = [...new Set(rows.map(r => r.model))];
  const max = Math.max(...rows.map(r => r.mae)) || 1;
  const pad = { l: 46, r: 10, t: 30, b: 26 };
  const W = w - pad.l - pad.r, H = h - pad.t - pad.b;
  ctx.strokeStyle = '#243040'; ctx.fillStyle = '#8fa1b3'; ctx.font = '11px sans-serif';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + H - H * i / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + W, y); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText((max * i / 4).toFixed(0), pad.l - 6, y + 4);
  }
  const groupW = W / months.length, barW = Math.max(4, groupW / (models.length + 1));
  months.forEach((m, mi) => {
    ctx.fillStyle = '#8fa1b3'; ctx.textAlign = 'center';
    ctx.fillText(m, pad.l + groupW * (mi + 0.5), h - 8);
    models.forEach((model, bi) => {
      const row = rows.find(r => r.month === m && r.model === model);
      if (!row) return;
      const bh = H * (row.mae / max);
      ctx.fillStyle = COLORS[bi % COLORS.length];
      ctx.fillRect(pad.l + groupW * mi + barW * (bi + 0.5), pad.t + H - bh, barW * 0.9, bh);
    });
  });
  // Legend above the plot area, clear of the top axis label.
  models.forEach((model, bi) => {
    ctx.fillStyle = COLORS[bi % COLORS.length];
    ctx.fillRect(pad.l + bi * 150, 10, 10, 10);
    ctx.fillStyle = '#8fa1b3'; ctx.textAlign = 'left';
    ctx.fillText(model, pad.l + bi * 150 + 14, 19);
  });
})();
</script>
</body>
</html>
`;
}

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
  if (!args.db || !args.out) throw new Error('usage: build-dashboard.mjs --db <sqlite> --out <html>');
  const parameter = args.parameter || 'pm25';
  const data = buildData(args.db, parameter);
  data.parameter = parameter;
  writeFileSync(args.out, render(data));
  console.log(JSON.stringify({ out: args.out, rows: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) }));
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
}
