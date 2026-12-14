// Small helpers around the sqlite3 command-line tool.
//
// The project deliberately has no npm dependencies: sqlite3 is on every GitHub
// Actions runner and on any machine that has SQLite, so the warehouse, the
// tests and CI all run without an install step. Queries go out through the CLI
// and come back as JSON.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BUFFER = 256 * 1024 * 1024;

/** Run SQL and return rows as objects. An empty result is [], not an error. */
export function query(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql], {
    encoding: 'utf8', maxBuffer: MAX_BUFFER,
  });
  const text = out.trim();
  return text ? JSON.parse(text) : [];
}

/** Run SQL for its effect. */
export function exec(dbPath, sql) {
  return execFileSync('sqlite3', [dbPath], { input: sql, encoding: 'utf8', maxBuffer: MAX_BUFFER });
}

/**
 * Apply every .sql file in a directory, in filename order, to the database.
 * Returns the filenames so a caller can report what it loaded.
 */
export function applySchema(dbPath, sqlDir) {
  const files = readdirSync(sqlDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) exec(dbPath, readFileSync(join(sqlDir, file), 'utf8'));
  return files;
}

/** Quote a value for a SQL string literal (SQLite escapes ' by doubling it). */
export function lit(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`refusing to write a non-finite number: ${value}`);
    return String(value);
  }
  return `'${String(value).replaceAll("'", "''")}'`;
}
