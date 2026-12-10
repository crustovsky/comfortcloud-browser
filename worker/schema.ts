// Created by the Worker itself on first use, so a one-click deploy needs no migration step.
// Every statement is idempotent.

export const SCHEMA = [
  // One status read. Temperatures in °C as the unit reports them (whole degrees).
  `CREATE TABLE IF NOT EXISTS samples (
    ts INTEGER PRIMARY KEY,
    mode INTEGER,
    direction INTEGER,
    pump_duty INTEGER,
    deice INTEGER,
    outdoor REAL,
    zone1_on INTEGER,
    zone1_now REAL,
    zone1_set REAL,
    zone2_on INTEGER,
    zone2_now REAL,
    zone2_set REAL,
    tank_on INTEGER,
    tank_now REAL,
    tank_set REAL,
    quiet INTEGER,
    powerful INTEGER,
    special INTEGER,
    fault TEXT,
    direct INTEGER NOT NULL DEFAULT 1
  )`,
  // Energy per local clock hour, as the unit estimates it. `hour` is "YYYY-MM-DD HH".
  `CREATE TABLE IF NOT EXISTS hourly (
    hour TEXT PRIMARY KEY,
    heat_kwh REAL NOT NULL DEFAULT 0,
    cool_kwh REAL NOT NULL DEFAULT 0,
    tank_kwh REAL NOT NULL DEFAULT 0,
    outdoor REAL
  )`,
  // Sums of `hourly` per local day, split by tariff zone. Recomputed, never edited.
  `CREATE TABLE IF NOT EXISTS daily (
    day TEXT PRIMARY KEY,
    heat_kwh REAL NOT NULL DEFAULT 0,
    cool_kwh REAL NOT NULL DEFAULT 0,
    tank_kwh REAL NOT NULL DEFAULT 0,
    peak_kwh REAL NOT NULL DEFAULT 0,
    offpeak_kwh REAL NOT NULL DEFAULT 0,
    outdoor REAL,
    hours INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

let ready: Promise<void> | null = null;

export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = db.batch(SCHEMA.map((s) => db.prepare(s))).then(() => undefined);
    ready.catch(() => (ready = null));
  }
  return ready;
}
