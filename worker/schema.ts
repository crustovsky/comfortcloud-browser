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
    outdoor REAL,
    solar_kwh REAL,
    battery_kwh REAL,
    grid_kwh REAL,
    battery_grid_peak_kwh REAL,
    battery_grid_offpeak_kwh REAL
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
    hours INTEGER NOT NULL DEFAULT 0,
    solar_kwh REAL NOT NULL DEFAULT 0,
    battery_kwh REAL NOT NULL DEFAULT 0,
    grid_peak_kwh REAL NOT NULL DEFAULT 0,
    grid_offpeak_kwh REAL NOT NULL DEFAULT 0,
    battery_grid_peak_kwh REAL NOT NULL DEFAULT 0,
    battery_grid_offpeak_kwh REAL NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

// Columns added after the first release, for databases created before them.
// Version 2: where the energy came from (inverter readings). Days stored
// before it counted every kWh as grid, so their grid columns are filled so.
const VERSION = 2;
const SPLIT = ["solar_kwh", "battery_kwh", "grid_kwh", "battery_grid_peak_kwh", "battery_grid_offpeak_kwh"];
const ADDED = [
  ...SPLIT.map((c) => `ALTER TABLE hourly ADD COLUMN ${c} REAL`),
  ...["solar_kwh", "battery_kwh", "grid_peak_kwh", "grid_offpeak_kwh", "battery_grid_peak_kwh", "battery_grid_offpeak_kwh"].map((c) => `ALTER TABLE daily ADD COLUMN ${c} REAL NOT NULL DEFAULT 0`),
];

async function migrate(db: D1Database): Promise<void> {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first<{ value: string }>();
  const from = Number(row?.value) || 1;
  if (from >= VERSION) return;
  for (const sql of ADDED) {
    try {
      await db.prepare(sql).run();
    } catch (e) {
      // A table created by this version already has the column.
      if (!/duplicate column/i.test(String(e))) throw e;
    }
  }
  if (from < 2) await db.prepare("UPDATE daily SET grid_peak_kwh = peak_kwh, grid_offpeak_kwh = offpeak_kwh WHERE solar_kwh = 0 AND battery_kwh = 0 AND grid_peak_kwh = 0 AND grid_offpeak_kwh = 0").run();
  await db
    .prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(String(VERSION))
    .run();
}

let ready: Promise<void> | null = null;

export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = migrate(db);
    ready.catch(() => (ready = null));
  }
  return ready;
}
