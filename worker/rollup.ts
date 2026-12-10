// Pure helpers: a status becomes a sample, a sample a state word, hourly
// buckets become a day split by tariff zone. No I/O.

import type { Bucket, DeviceStatus } from "./panasonic";
import { zoneFor, type ZoneConfig } from "./time";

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
}

export interface Daily {
  day: string;
  heat_kwh: number;
  cool_kwh: number;
  tank_kwh: number;
  peak_kwh: number;
  offpeak_kwh: number;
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
    });
  }
  return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

// One day from its hours. `hourStart` gives the unix second an hour label
// starts at, so the zone is that of the real instant.
export function rollupDay(day: string, rows: Hourly[], cfg: ZoneConfig, hourStart: (hour: string) => number): Daily {
  const d: Daily = { day, heat_kwh: 0, cool_kwh: 0, tank_kwh: 0, peak_kwh: 0, offpeak_kwh: 0, outdoor: null, hours: 0 };
  let temp = 0;
  let temps = 0;
  for (const r of rows) {
    const kwh = r.heat_kwh + r.cool_kwh + r.tank_kwh;
    d.heat_kwh += r.heat_kwh;
    d.cool_kwh += r.cool_kwh;
    d.tank_kwh += r.tank_kwh;
    if (zoneFor(hourStart(r.hour), cfg) === "offpeak") d.offpeak_kwh += kwh;
    else d.peak_kwh += kwh;
    if (r.outdoor != null) {
      temp += r.outdoor;
      temps++;
    }
    d.hours++;
  }
  for (const k of ["heat_kwh", "cool_kwh", "tank_kwh", "peak_kwh", "offpeak_kwh"] as const) d[k] = round(d[k]);
  d.outdoor = temps ? Math.round((temp / temps) * 10) / 10 : null;
  return d;
}
