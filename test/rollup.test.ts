import { describe, expect, it } from "vitest";
import { changeBody } from "../worker/control";
import { addCost, energyCost } from "../worker/cost";
import { utcOffset } from "../worker/ingest";
import type { DeviceStatus } from "../worker/panasonic";
import { batteryOrigin, NO_SPLIT, rollupDay, splitHour, stateOf, toHourly, toSample, type DeyeReading, type Hourly } from "../worker/rollup";
import { parseTariff } from "../worker/tariff";
import { dayStart } from "../worker/time";

// The idle unit of the reference API map.
const IDLE: DeviceStatus = {
  operationMode: 1, direction: 1, quietMode: 0, powerful: 0, pumpDuty: 0, deiceStatus: 0, specialStatus: 0, outdoorNow: 18,
  zoneStatus: [{ zoneId: 1, operationStatus: 0, temperatureNow: 26, heatSet: 30, heatMin: 20, heatMax: 55 }],
  tankStatus: { operationStatus: 0, temperatureNow: 32, heatSet: 48 },
};
const sample = (over: Partial<DeviceStatus> = {}, zoneOn = 1, tankOn = 1) =>
  toSample({ ...IDLE, zoneStatus: [{ ...IDLE.zoneStatus![0], operationStatus: zoneOn }], tankStatus: { ...IDLE.tankStatus, operationStatus: tankOn }, ...over }, 1000, true);

describe("toSample", () => {
  it("flattens zones and tank", () => {
    const s = toSample(IDLE, 1000, false);
    expect(s).toMatchObject({ ts: 1000, mode: 1, outdoor: 18, zone1_on: 0, zone1_now: 26, zone1_set: 30, zone2_now: null, tank_now: 32, tank_set: 48, fault: null, direct: 0 });
  });
  it("joins fault codes", () => {
    expect(sample({ faultStatus: [{ errorCode: "H62" }, { errorCode: "F12" }] }).fault).toBe("H62,F12");
  });
});

describe("stateOf", () => {
  it("is off when zones and tank are off, whatever the direction says", () => {
    expect(stateOf(toSample(IDLE, 1000, true))).toBe("off");
    expect(stateOf(sample({ operationMode: 99 }))).toBe("off");
  });
  it("follows the direction when something is on", () => {
    expect(stateOf(sample({ direction: 0 }))).toBe("idle");
    expect(stateOf(sample({ direction: 1 }))).toBe("heating");
    expect(stateOf(sample({ direction: 1, operationMode: 4 }))).toBe("cooling");
    expect(stateOf(sample({ direction: 2 }))).toBe("water");
    expect(stateOf(sample({ direction: 2 }, 1, 0))).toBe("idle");
  });
  it("puts a defrost and a fault first", () => {
    expect(stateOf(sample({ direction: 1, deiceStatus: 1 }))).toBe("defrost");
    expect(stateOf(sample({ direction: 1, deiceStatus: 1, faultStatus: [{ errorCode: "H62" }] }))).toBe("fault");
  });
});

describe("toHourly", () => {
  it("keeps past hours and drops buckets without an outdoor temperature", () => {
    const rows = toHourly([
      { dataTime: "20261210 00", heatConsumption: 1.2, coolConsumption: 0, tankConsumption: 0.4, outdoorTemp: -3.25 },
      { dataTime: "20261210 01", heatConsumption: 0, coolConsumption: 0, tankConsumption: 0, outdoorTemp: -3.5 },
      { dataTime: "20261210 02", heatConsumption: 0, coolConsumption: 0, tankConsumption: 0 },
      { dataTime: "20261210", heatConsumption: 9, outdoorTemp: 1 },
    ]);
    expect(rows).toEqual([
      { hour: "2026-12-10 00", heat_kwh: 1.2, cool_kwh: 0, tank_kwh: 0.4, outdoor: -3.25, ...NO_SPLIT },
      { hour: "2026-12-10 01", heat_kwh: 0, cool_kwh: 0, tank_kwh: 0, outdoor: -3.5, ...NO_SPLIT },
    ]);
  });
});

const G12 = { tz: "Europe/Warsaw", offpeak: [{ start: 22, end: 6 }, { start: 13, end: 15 }], offpeakWeekdays: [], offpeakDates: [] };
const hours = (day: string, f: (h: number) => number): Hourly[] => Array.from({ length: 24 }, (_, h) => ({ hour: `${day} ${String(h).padStart(2, "0")}`, heat_kwh: f(h), cool_kwh: 0, tank_kwh: 0, outdoor: h, ...NO_SPLIT }));
const startOf = (day: string) => (hour: string) => dayStart(day, "Europe/Warsaw") + Number(hour.slice(11)) * 3600;

describe("rollupDay", () => {
  it("splits a day by tariff zone", () => {
    const day = "2026-12-10"; // a Thursday
    const d = rollupDay(day, hours(day, () => 1), G12, startOf(day));
    // Off-peak: 22, 23, 0 to 5 and 13, 14: ten hours.
    // No inverter readings: all of it counts as grid.
    expect(d).toEqual({ day, heat_kwh: 24, cool_kwh: 0, tank_kwh: 0, peak_kwh: 14, offpeak_kwh: 10, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 14, grid_offpeak_kwh: 10, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0, outdoor: 11.5, hours: 24 });
  });
  it("counts hot water and heating together in the zones", () => {
    const day = "2026-12-10";
    const rows: Hourly[] = [{ hour: `${day} 03`, heat_kwh: 1, cool_kwh: 0, tank_kwh: 2, outdoor: null, ...NO_SPLIT }, { hour: `${day} 10`, heat_kwh: 0.5, cool_kwh: 0, tank_kwh: 0, outdoor: -2, ...NO_SPLIT }];
    expect(rollupDay(day, rows, G12, startOf(day))).toMatchObject({ heat_kwh: 1.5, tank_kwh: 2, offpeak_kwh: 3, peak_kwh: 0.5, outdoor: -2, hours: 2 });
  });
  it("sums the sources of split hours", () => {
    const day = "2026-12-10";
    const rows: Hourly[] = [{ hour: `${day} 10`, heat_kwh: 2, cool_kwh: 0, tank_kwh: 0, outdoor: 0, solar_kwh: 0.5, battery_kwh: 1, grid_kwh: 0.5, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0.8 }];
    expect(rollupDay(day, rows, G12, startOf(day))).toMatchObject({ peak_kwh: 2, solar_kwh: 0.5, battery_kwh: 1, grid_peak_kwh: 0.5, grid_offpeak_kwh: 0, battery_grid_offpeak_kwh: 0.8 });
  });
  it("makes a whole weekend day off-peak when the tariff says so", () => {
    const day = "2026-12-12"; // a Saturday
    expect(rollupDay(day, hours(day, () => 1), { ...G12, offpeakWeekdays: [6, 0] }, startOf(day)).peak_kwh).toBe(0);
  });
});

describe("splitHour", () => {
  const cfg = { ...G12, batteryEfficiency: 0.9 };
  const start = dayStart("2026-12-10", "Europe/Warsaw") + 10 * 3600; // 10:00, peak
  const reading = (ts: number, load: number, grid: number, battery: number): DeyeReading => ({ ts, pv_kw: 0, load_kw: load, grid_kw: grid, battery_kw: battery });
  const hour = (load: number, grid: number, battery: number, from = start) => Array.from({ length: 12 }, (_, i) => reading(from + i * 300, load, grid, battery));
  it("gives the unit the same mix as the house had", () => {
    // 2 kW load: 0.5 from the grid, 1 from the battery, the rest from the panels.
    const deye = hour(2, 0.5, 1);
    expect(splitHour(1, start, deye, batteryOrigin(deye, cfg))).toMatchObject({ grid_kwh: 0.25, battery_kwh: 0.5, solar_kwh: 0.25 });
  });
  it("counts import above the load as charging the battery, not as the unit's", () => {
    const deye = hour(1, 3, -2);
    expect(splitHour(1, start, deye, batteryOrigin(deye, cfg))).toMatchObject({ grid_kwh: 1, battery_kwh: 0, solar_kwh: 0 });
  });
  it("prices battery energy by the grid energy that was put into it", () => {
    // Charged from the grid at night (off-peak), used in the morning.
    const night = hour(0.5, 2.5, -2, start - 8 * 3600);
    const deye = [...night, ...hour(1, 0, 1)];
    const s = splitHour(0.9, start, deye, batteryOrigin(deye, cfg))!;
    expect(s).toMatchObject({ grid_kwh: 0, battery_kwh: 0.9, battery_grid_peak_kwh: 0 });
    expect(s.battery_grid_offpeak_kwh).toBeCloseTo(1, 2); // 0.9 kWh out took 1 kWh in
  });
  it("is null without readings in the hour", () => {
    const deye = hour(1, 1, 0, start - 7200);
    expect(splitHour(1, start, deye, batteryOrigin(deye, cfg))).toBeNull();
  });
});

describe("energyCost", () => {
  const tariff = parseTariff({ currency: "PLN", periods: [{ from: "2026-01-01", peak: 1.0, offpeak: 0.6, fixed_per_month: 30 }] });
  const e = (grid_peak_kwh: number, grid_offpeak_kwh: number, battery_grid_offpeak_kwh = 0) => ({ grid_peak_kwh, grid_offpeak_kwh, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh });
  it("prices grid and battery energy and leaves the standing charge out", () => {
    expect(energyCost(e(14, 10, 5), "2026-12-10", tariff)).toEqual({ grid_peak: 14, grid_offpeak: 6, battery: 3, total: 23 });
  });
  it("is null without a tariff or before its first period", () => {
    expect(energyCost(e(1, 1), "2026-12-10", null)).toBeNull();
    expect(energyCost(e(1, 1), "2025-12-10", tariff)).toBeNull();
  });
  it("adds up days", () => {
    const a = energyCost(e(1, 1), "2026-12-10", tariff);
    expect(addCost(addCost(null, a), a)).toEqual({ grid_peak: 2, grid_offpeak: 1.2, battery: 0, total: 3.2 });
    expect(addCost(null, null)).toBeNull();
  });
});

describe("changeBody", () => {
  const curve: DeviceStatus = {
    operationMode: 1, coolMode: 1,
    zoneStatus: [{ zoneId: 1, operationStatus: 1, heatSet: -5, heatMin: -5, heatMax: 5 }],
    tankStatus: { operationStatus: 0, heatSet: 52, heatMin: 40, heatMax: 65 },
  };
  it("keeps a zone target inside the unit's range", () => {
    expect(changeBody("zone1", -2, curve)).toEqual({ zoneStatus: [{ zoneId: 1, heatSet: -2 }] });
    expect(typeof changeBody("zone1", 6, curve)).toBe("string");
    expect(typeof changeBody("zone1", 1.5, curve)).toBe("string");
    expect(typeof changeBody("zone2", 0, curve)).toBe("string");
  });
  it("keeps the tank target inside the unit's range", () => {
    expect(changeBody("tank", 48, curve)).toEqual({ tankStatus: { heatSet: 48 } });
    expect(typeof changeBody("tank", 70, curve)).toBe("string");
  });
  it("writes powerful under its request name", () => {
    expect(changeBody("powerful", 2, curve)).toEqual({ powerfulRequest: 2 });
    expect(changeBody("quiet", 3, curve)).toEqual({ quietMode: 3 });
    expect(changeBody("force_dhw", 1, curve)).toEqual({ forceDHW: 1 });
    expect(typeof changeBody("quiet", 4, curve)).toBe("string");
  });
  it("writes the mode in its own codes and leaves on and off alone", () => {
    expect(changeBody("mode", "auto", curve)).toEqual({ operationMode: 8, operationStatus: 1, zoneStatus: [{ zoneId: 1, operationStatus: 1 }], tankStatus: { operationStatus: 0 } });
    expect(typeof changeBody("mode", 1, curve)).toBe("string");
    expect(typeof changeBody("mode", "cool", { ...curve, coolMode: 0 })).toBe("string");
    expect(typeof changeBody("mode", "heat", { ...curve, zoneStatus: [{ zoneId: 1, operationStatus: 0 }] })).toBe("string");
  });
  it("refuses everything else", () => {
    expect(typeof changeBody("specialStatus", 1, curve)).toBe("string");
    expect(typeof changeBody("operationStatus", 0, curve)).toBe("string");
  });
});
