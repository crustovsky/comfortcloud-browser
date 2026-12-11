// Pure helpers: a status becomes a sample, a sample a state word, hourly
// buckets become a day split by tariff zone. No I/O.

import type { Bucket, DeviceStatus } from "./panasonic";
import type { Config } from "./config";
import { zoneFor, type ZoneConfig } from "./time";

export type RollupConfig = ZoneConfig & Pick<Config, "batteryEfficiency">;

export interface Sample {
  ts: number;
  mode: number | null; // 1 heat, 2 cool, 3 auto (heating), 4 auto (cooling), 99 off
  direction: number | null; // 0 idle, 1 zones, 2 tank
  pump_duty: number | null;
  deice: number | null;
  outdoor: number | null;
  zone1_on: number | null;
  zone1_now: number | null;
  zone1_set: number | null;
  zone2_on: number | null;
  zone2_now: number | null;
  zone2_set: number | null;
  tank_on: number | null;
  tank_now: number | null;
  tank_set: number | null;
  quiet: number | null;
  powerful: number | null;
  special: number | null;
  fault: string | null; // error codes, comma separated; null without a fault
  direct: number; // 1 read from the unit, 0 the cloud's cached copy
}

export interface Hourly {
  hour: string; // "YYYY-MM-DD HH", local
  heat_kwh: number;
  cool_kwh: number;
  tank_kwh: number;
  outdoor: number | null;
  // Where the hour's energy came from, with inverter readings; null without.
  solar_kwh: number | null; // straight from the panels
  battery_kwh: number | null; // from the house battery
  grid_kwh: number | null; // straight from the grid
  battery_grid_peak_kwh: number | null; // grid energy it took to put battery_kwh into the battery
  battery_grid_offpeak_kwh: number | null;
}

export type Split = Pick<Hourly, "solar_kwh" | "battery_kwh" | "grid_kwh" | "battery_grid_peak_kwh" | "battery_grid_offpeak_kwh">;
export const NO_SPLIT: Split = { solar_kwh: null, battery_kwh: null, grid_kwh: null, battery_grid_peak_kwh: null, battery_grid_offpeak_kwh: null };

export interface Daily {
  day: string;
  heat_kwh: number;
  cool_kwh: number;
  tank_kwh: number;
  peak_kwh: number; // all of it, by the tariff zone of its hour
  offpeak_kwh: number;
  // By source. An hour without inverter readings counts as grid.
  solar_kwh: number;
  battery_kwh: number;
  grid_peak_kwh: number;
  grid_offpeak_kwh: number;
  battery_grid_peak_kwh: number;
  battery_grid_offpeak_kwh: number;
  outdoor: number | null; // mean of the hours that have one
  hours: number;
}

function num(v: unknown): number | null {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function toSample(status: DeviceStatus, ts: number, direct: boolean): Sample {
  const zone = (id: number) => status.zoneStatus?.find((z) => z.zoneId === id);
  const z1 = zone(1);
  const z2 = zone(2);
  const faults = (status.faultStatus ?? []).map((f) => f.errorCode ?? f.errorMessage ?? "fault").filter(Boolean);
  return {
    ts,
    mode: num(status.operationMode),
    direction: num(status.direction),
    pump_duty: num(status.pumpDuty),
    deice: num(status.deiceStatus),
    outdoor: num(status.outdoorNow),
    zone1_on: num(z1?.operationStatus),
    zone1_now: num(z1?.temperatureNow),
    zone1_set: num(z1?.heatSet),
    zone2_on: num(z2?.operationStatus),
    zone2_now: num(z2?.temperatureNow),
    zone2_set: num(z2?.heatSet),
    tank_on: num(status.tankStatus?.operationStatus),
    tank_now: num(status.tankStatus?.temperatureNow),
    tank_set: num(status.tankStatus?.heatSet),
    quiet: num(status.quietMode),
    powerful: num(status.powerful),
    special: num(status.specialStatus),
    fault: faults.length ? faults.join(",") : null,
    direct: direct ? 1 : 0,
  };
}

// What the unit is doing, as one word. The order matters: a fault and a
// defrost show whatever else is going on.
export type State = "fault" | "off" | "defrost" | "water" | "heating" | "cooling" | "idle";

export function stateOf(s: Sample): State {
  if (s.fault) return "fault";
  const anyOn = s.zone1_on === 1 || s.zone2_on === 1 || s.tank_on === 1;
  if (s.mode === 99 || !anyOn) return "off";
  if (s.deice === 1) return "defrost";
  if (s.direction === 2 && s.tank_on === 1) return "water";
  if (s.direction === 1) return s.mode === 2 || s.mode === 4 ? "cooling" : "heating";
  return "idle";
}

// Hourly buckets of one day as rows. A bucket without an outdoor temperature
// is in the future or from before the unit was registered, and is left out.
export function toHourly(buckets: Bucket[]): Hourly[] {
  const out: Hourly[] = [];
  for (const b of buckets) {
    const m = String(b.dataTime ?? "").match(/^(\d{4})(\d{2})(\d{2}) (\d{2})$/);
    if (!m || b.outdoorTemp == null) continue;
    out.push({
      hour: `${m[1]}-${m[2]}-${m[3]} ${m[4]}`,
      heat_kwh: num(b.heatConsumption) ?? 0,
      cool_kwh: num(b.coolConsumption) ?? 0,
      tank_kwh: num(b.tankConsumption) ?? 0,
      outdoor: num(b.outdoorTemp),
      ...NO_SPLIT,
    });
  }
  return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

// One inverter reading from deyecloud-browser. grid_kw positive = import,
// battery_kw positive = discharging.
export interface DeyeReading {
  ts: number;
  pv_kw: number | null;
  grid_kw: number | null;
  load_kw: number | null;
  battery_kw: number | null;
}

// The battery's charge is taken to be what went into it over this long before.
const BATTERY_LOOKBACK_S = 86400;

// Grid kWh, by zone, that one kWh taken out of the battery at `ts` cost.
export type BatteryOrigin = (ts: number) => { peak: number; offpeak: number };

// Where the battery's charge came from. A reading with the battery charging
// while the house imports counts the charging as grid energy up to the
// import, in that moment's zone; the rest came from the panels. `deye` sorted
// by ts, 5 minute readings; a gap longer than 10 minutes is not stretched.
// The same rule as in goe-browser.
export function batteryOrigin(deye: DeyeReading[], cfg: RollupConfig): BatteryOrigin {
  const n = deye.length;
  const charged = new Float64Array(n + 1);
  const peak = new Float64Array(n + 1);
  const offpeak = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const r = deye[i];
    const h = Math.min(Math.max((deye[i + 1]?.ts ?? r.ts + 300) - r.ts, 0), 600) / 3600;
    const charge = Math.max(0, -(r.battery_kw ?? 0)) * h;
    const fromGrid = Math.min(charge, Math.max(0, r.grid_kw ?? 0) * h);
    const isPeak = fromGrid > 0 && zoneFor(r.ts, cfg) === "peak";
    charged[i + 1] = charged[i] + charge;
    peak[i + 1] = peak[i] + (isPeak ? fromGrid : 0);
    offpeak[i + 1] = offpeak[i] + (isPeak ? 0 : fromGrid);
  }
  const before = (ts: number) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (deye[mid].ts < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (ts) => {
    const from = before(ts - BATTERY_LOOKBACK_S);
    const to = before(ts);
    const kwh = charged[to] - charged[from];
    // Nothing seen going in: no way to tell, so it is not charged for.
    if (kwh < 0.05) return { peak: 0, offpeak: 0 };
    const per = 1 / (kwh * cfg.batteryEfficiency);
    return { peak: (peak[to] - peak[from]) * per, offpeak: (offpeak[to] - offpeak[from]) * per };
  };
}

// Where the `kwh` a unit used in the hour starting at `start` came from. The
// unit reports energy per hour, not its power, so it gets the same mix as the
// whole house had in that hour: of each reading's load, the grid's part first,
// then the battery's, the rest from the panels. `deye` sorted by ts. Null when
// the inverter has no readings with a load in that hour.
export function splitHour(kwh: number, start: number, deye: DeyeReading[], origin: BatteryOrigin): Split | null {
  let load = 0;
  let grid = 0;
  let battery = 0;
  let viaPeak = 0;
  let viaOffpeak = 0;
  for (let i = 0; i < deye.length; i++) {
    const r = deye[i];
    if (r.ts < start || r.ts >= start + 3600) continue;
    const h = Math.min(Math.max((deye[i + 1]?.ts ?? r.ts + 300) - r.ts, 0), 600) / 3600;
    const l = Math.max(0, r.load_kw ?? 0) * h;
    const g = Math.min(l, Math.max(0, r.grid_kw ?? 0) * h);
    const b = Math.min(l - g, Math.max(0, r.battery_kw ?? 0) * h);
    load += l;
    grid += g;
    battery += b;
    if (b > 0) {
      const cost = origin(r.ts);
      viaPeak += b * cost.peak;
      viaOffpeak += b * cost.offpeak;
    }
  }
  if (load <= 0) return null;
  const per = kwh / load;
  return {
    solar_kwh: round(Math.max(0, load - grid - battery) * per),
    battery_kwh: round(battery * per),
    grid_kwh: round(grid * per),
    battery_grid_peak_kwh: round(viaPeak * per),
    battery_grid_offpeak_kwh: round(viaOffpeak * per),
  };
}

const SUMMED = ["heat_kwh", "cool_kwh", "tank_kwh", "peak_kwh", "offpeak_kwh", "solar_kwh", "battery_kwh", "grid_peak_kwh", "grid_offpeak_kwh", "battery_grid_peak_kwh", "battery_grid_offpeak_kwh"] as const;

// One day from its hours. `hourStart` gives the unix second an hour label
// starts at, so the zone is that of the real instant.
export function rollupDay(day: string, rows: Hourly[], cfg: ZoneConfig, hourStart: (hour: string) => number): Daily {
  const d: Daily = { day, heat_kwh: 0, cool_kwh: 0, tank_kwh: 0, peak_kwh: 0, offpeak_kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0, outdoor: null, hours: 0 };
  let temp = 0;
  let temps = 0;
  for (const r of rows) {
    const kwh = r.heat_kwh + r.cool_kwh + r.tank_kwh;
    const offpeak = zoneFor(hourStart(r.hour), cfg) === "offpeak";
    d.heat_kwh += r.heat_kwh;
    d.cool_kwh += r.cool_kwh;
    d.tank_kwh += r.tank_kwh;
    d[offpeak ? "offpeak_kwh" : "peak_kwh"] += kwh;
    // Without a split the whole hour is taken to be from the grid.
    d[offpeak ? "grid_offpeak_kwh" : "grid_peak_kwh"] += r.grid_kwh ?? kwh;
    d.solar_kwh += r.solar_kwh ?? 0;
    d.battery_kwh += r.battery_kwh ?? 0;
    d.battery_grid_peak_kwh += r.battery_grid_peak_kwh ?? 0;
    d.battery_grid_offpeak_kwh += r.battery_grid_offpeak_kwh ?? 0;
    if (r.outdoor != null) {
      temp += r.outdoor;
      temps++;
    }
    d.hours++;
  }
  for (const k of SUMMED) d[k] = round(d[k]);
  d.outdoor = temps ? Math.round((temp / temps) * 10) / 10 : null;
  return d;
}
