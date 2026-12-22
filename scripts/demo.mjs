#!/usr/bin/env node
// Fills the local D1 of `npm run dev` with a made up heat pump, so the pages
// can be looked at and photographed without a Panasonic account.
//
//   npm run demo          then `npm run dev`
//
// Local only: it never touches the deployed database.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DAYS = 75;
const now = Math.floor(Date.now() / 1000);
const pad = (n) => String(n).padStart(2, "0");
const local = (ts) => {
  const d = new Date(ts * 1000);
  return { day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, hour: d.getHours(), minute: d.getMinutes() };
};
// The same numbers on every run.
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

// Outdoor temperature: colder as the weeks go by, colder at night.
const outdoorAt = (ts) => {
  // About 12 °C at the start of the period, around zero at its end.
  const age = (now - ts) / 86400;
  const { hour } = local(ts);
  return 13 * (age / DAYS) - 2 + 3 * Math.sin(age / 4) + 3 * Math.sin(((hour - 9) / 24) * 2 * Math.PI);
};
// Hot water is made in the cheap hours; the rest of the hour heats the house.
const tankHour = (hour) => hour === 3 || hour === 13;

const sql = ["DELETE FROM samples;", "DELETE FROM hourly;", "DELETE FROM daily;", "DELETE FROM meta;"];
const days = new Map();
const start = now - DAYS * 86400;
for (let ts = start - (start % 3600); ts <= now; ts += 3600) {
  const { day, hour } = local(ts);
  const t = outdoorAt(ts + 1800);
  const part = ts + 3600 > now ? (now - ts) / 3600 : 1;
  const tank = tankHour(hour) ? (1.2 + rnd() * 0.5) * part : 0;
  const heat = Math.max(0, (15 - t) * 0.085 * (0.8 + rnd() * 0.4) - (tank ? 0.4 : 0)) * part;
  const r = (v) => Math.round(v * 10) / 10;
  // Where the hour's energy came from, as with an inverter next door: the
  // panels around noon, the house battery in the evening, the grid otherwise.
  const used = r(heat) + r(tank);
  const solar = r(used * Math.max(0, Math.sin(((hour - 8) / 8) * Math.PI)) * 0.45);
  const battery = hour >= 16 && hour < 22 ? r((used - solar) * 0.55) : 0;
  const grid = r(used - solar - battery);
  // Two thirds of what is in the battery was charged from the grid at night.
  const stored = r((battery / 0.9) * 0.66);
  sql.push(`INSERT OR REPLACE INTO hourly (hour, heat_kwh, cool_kwh, tank_kwh, outdoor, solar_kwh, battery_kwh, grid_kwh, battery_grid_peak_kwh, battery_grid_offpeak_kwh) VALUES ('${day} ${pad(hour)}', ${r(heat)}, 0, ${r(tank)}, ${Math.round(t * 4) / 4}, ${solar}, ${battery}, ${grid}, 0, ${stored});`);
  const d = days.get(day) ?? { heat: 0, tank: 0, peak: 0, off: 0, gridPeak: 0, gridOff: 0, solar: 0, battery: 0, stored: 0, temp: 0, hours: 0 };
  d.heat += r(heat);
  d.tank += r(tank);
  const offpeak = hour >= 22 || hour < 6 || hour === 13 || hour === 14;
  d[offpeak ? "off" : "peak"] += used;
  d[offpeak ? "gridOff" : "gridPeak"] += grid;
  d.solar += solar;
  d.battery += battery;
  d.stored += stored;
  d.temp += t;
  d.hours++;
  days.set(day, d);
}
for (const [day, d] of days) {
  const r = (v) => Math.round(v * 1000) / 1000;
  sql.push(`INSERT INTO daily (day, heat_kwh, cool_kwh, tank_kwh, peak_kwh, offpeak_kwh, solar_kwh, battery_kwh, grid_peak_kwh, grid_offpeak_kwh, battery_grid_peak_kwh, battery_grid_offpeak_kwh, outdoor, hours) VALUES ('${day}', ${r(d.heat)}, 0, ${r(d.tank)}, ${r(d.peak)}, ${r(d.off)}, ${r(d.solar)}, ${r(d.battery)}, ${r(d.gridPeak)}, ${r(d.gridOff)}, 0, ${r(d.stored)}, ${Math.round((d.temp / d.hours) * 10) / 10}, ${d.hours});`);
}

// Three days of status samples: heating in bursts, hot water at 3 and 13, a
// short defrost now and then when it is cold.
let last;
let tankNow = 46;
for (let ts = now - 3 * 86400 - ((now - 3 * 86400) % 300); ts <= now; ts += 300) {
  const { hour, minute } = local(ts);
  const t = Math.round(outdoorAt(ts));
  const water = tankHour(hour) && minute < 45;
  const defrost = !water && t < 0 && hour % 3 === 1 && minute >= 20 && minute < 30;
  const heating = !water && (Math.floor(ts / 1800) % 3 !== 2 || t < -3);
  tankNow = water ? Math.min(52, tankNow + 0.9) : Math.max(41, tankNow - 0.06);
  const zone = 31 + Math.round((0 - t) * 0.5) + (heating ? 2 : -1) + (defrost ? -3 : 0);
  last = { ts, mode: 1, direction: water ? 2 : heating ? 1 : 0, pump_duty: water || heating ? 1 : 0, deice: defrost ? 1 : 0, outdoor: t, zone1_on: 1, zone1_now: zone, zone1_set: 0, tank_on: 1, tank_now: Math.round(tankNow), tank_set: 50, quiet: 0, powerful: 0, special: 0, direct: 1 };
  sql.push(`INSERT INTO samples (${Object.keys(last).join(", ")}) VALUES (${Object.values(last).join(", ")});`);
}
const sample = { ...last, zone2_on: null, zone2_now: null, zone2_set: null, fault: null };
const status = {
  serviceType: "STD_ADP-TAW1", operationMode: 1, direction: sample.direction, quietMode: 0, powerful: 0, forceDHW: 0, forceHeater: 0, tank: 1, pumpDuty: sample.pump_duty,
  waterPressure: 1.6, deiceStatus: sample.deice, specialStatus: 0, outdoorNow: sample.outdoor, holidayTimer: 0,
  zoneStatus: [{ zoneId: 1, zoneName: "House", zoneSensor: 0, operationStatus: 1, temperatureNow: sample.zone1_now, heatMin: -5, heatMax: 5, heatSet: 0 }],
  tankStatus: { operationStatus: 1, temperatureNow: sample.tank_now, heatMin: 40, heatMax: 65, heatSet: 50 },
};
const meta = {
  latest: JSON.stringify({ fetchedAt: sample.ts, name: "Demo heat pump", status, sample }),
  last_run: JSON.stringify({ at: sample.ts, reason: "cron", stored: true }),
  token_expires: String(now + 3600),
  app_version: "5.1.0",
  [`api_calls:${new Date().toISOString().slice(0, 10)}`]: "212",
};
for (const [k, v] of Object.entries(meta)) sql.push(`INSERT INTO meta (key, value) VALUES ('${k}', '${v.replaceAll("'", "''")}');`);

const dir = mkdtempSync(join(tmpdir(), "demo-"));
const file = join(dir, "demo.sql");
// The Worker creates its tables on first use; here they have to exist already.
const { SCHEMA } = await import("../worker/schema.ts");
writeFileSync(file, [...SCHEMA.map((s) => s.replace(/\s+/g, " ") + ";"), ...sql].join("\n"));
const res = spawnSync("node", ["scripts/wrangler.mjs", "d1", "execute", "DB", "--local", "--yes", "--file", file], { stdio: ["ignore", "ignore", "inherit"] });
rmSync(dir, { recursive: true, force: true });
if (res.status !== 0) process.exit(res.status ?? 1);
console.log(`Seeded ${days.size} days and three days of samples into the local database. Now: npm run dev`);
