import { describe, expect, it } from "vitest";
import { changeBody } from "../worker/control";
import { addCost, energyCost } from "../worker/cost";
import { utcOffset } from "../worker/ingest";
import type { DeviceStatus } from "../worker/panasonic";
import { rollupDay, stateOf, toHourly, toSample, type Hourly } from "../worker/rollup";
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
      { hour: "2026-12-10 00", heat_kwh: 1.2, cool_kwh: 0, tank_kwh: 0.4, outdoor: -3.25 },
      { hour: "2026-12-10 01", heat_kwh: 0, cool_kwh: 0, tank_kwh: 0, outdoor: -3.5 },
    ]);
  });
});

const G12 = { tz: "Europe/Warsaw", offpeak: [{ start: 22, end: 6 }, { start: 13, end: 15 }], offpeakWeekdays: [], offpeakDates: [] };
const hours = (day: string, f: (h: number) => number): Hourly[] => Array.from({ length: 24 }, (_, h) => ({ hour: `${day} ${String(h).padStart(2, "0")}`, heat_kwh: f(h), cool_kwh: 0, tank_kwh: 0, outdoor: h }));
const startOf = (day: string) => (hour: string) => dayStart(day, "Europe/Warsaw") + Number(hour.slice(11)) * 3600;

describe("rollupDay", () => {
  it("splits a day by tariff zone", () => {
    const day = "2026-12-10"; // a Thursday
    const d = rollupDay(day, hours(day, () => 1), G12, startOf(day));
    // Off-peak: 22, 23, 0 to 5 and 13, 14: ten hours.
    expect(d).toEqual({ day, heat_kwh: 24, cool_kwh: 0, tank_kwh: 0, peak_kwh: 14, offpeak_kwh: 10, outdoor: 11.5, hours: 24 });
  });
  it("counts hot water and heating together in the zones", () => {
    const day = "2026-12-10";
    const rows: Hourly[] = [{ hour: `${day} 03`, heat_kwh: 1, cool_kwh: 0, tank_kwh: 2, outdoor: null }, { hour: `${day} 10`, heat_kwh: 0.5, cool_kwh: 0, tank_kwh: 0, outdoor: -2 }];
    expect(rollupDay(day, rows, G12, startOf(day))).toMatchObject({ heat_kwh: 1.5, tank_kwh: 2, offpeak_kwh: 3, peak_kwh: 0.5, outdoor: -2, hours: 2 });
  });
  it("makes a whole weekend day off-peak when the tariff says so", () => {
    const day = "2026-12-12"; // a Saturday
    expect(rollupDay(day, hours(day, () => 1), { ...G12, offpeakWeekdays: [6, 0] }, startOf(day)).peak_kwh).toBe(0);
  });
});

describe("energyCost", () => {
  const tariff = parseTariff({ currency: "PLN", periods: [{ from: "2026-01-01", peak: 1.0, offpeak: 0.6, fixed_per_month: 30 }] });
  it("prices each zone and leaves the standing charge out", () => {
    expect(energyCost({ peak_kwh: 14, offpeak_kwh: 10 }, "2026-12-10", tariff)).toEqual({ peak: 14, offpeak: 6, total: 20 });
  });
  it("is null without a tariff or before its first period", () => {
    expect(energyCost({ peak_kwh: 1, offpeak_kwh: 1 }, "2026-12-10", null)).toBeNull();
    expect(energyCost({ peak_kwh: 1, offpeak_kwh: 1 }, "2025-12-10", tariff)).toBeNull();
  });
  it("adds up days", () => {
    const a = energyCost({ peak_kwh: 1, offpeak_kwh: 1 }, "2026-12-10", tariff);
    expect(addCost(addCost(null, a), a)).toEqual({ peak: 2, offpeak: 1.2, total: 3.2 });
    expect(addCost(null, null)).toBeNull();
  });
});

describe("utcOffset", () => {
  it("follows daylight saving time", () => {
    expect(utcOffset(Date.UTC(2026, 11, 10, 12) / 1000, "Europe/Warsaw")).toBe("+01:00");
    expect(utcOffset(Date.UTC(2026, 6, 10, 12) / 1000, "Europe/Warsaw")).toBe("+02:00");
    expect(utcOffset(Date.UTC(2026, 6, 10, 12) / 1000, "America/St_Johns")).toBe("-02:30");
    expect(utcOffset(Date.UTC(2026, 6, 10, 12) / 1000, "UTC")).toBe("+00:00");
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
