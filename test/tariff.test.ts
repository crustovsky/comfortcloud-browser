import { describe, expect, it } from "vitest";
import { parseTariff, periodFor } from "../worker/tariff";

const G12 = parseTariff({
  currency: "PLN",
  periods: [
    { from: "2027-01-01", peak: 1.2, offpeak: 0.7, fixed_per_month: 31, export: 0.25 },
    { from: "2026-01-01", peak: 1.0, offpeak: 0.6, fixed_per_month: 30 },
  ],
})!;

describe("parseTariff", () => {
  it("is null when unset", () => {
    expect(parseTariff(undefined)).toBeNull();
    expect(parseTariff("")).toBeNull();
  });
  it("reads JSON text, sorts periods and fills defaults", () => {
    const t = parseTariff('{"currency":"gbp","periods":[{"from":"2026-04-01","peak":0.3}]}')!;
    expect(t).toEqual({ currency: "GBP", periods: [{ from: "2026-04-01", peak: 0.3, offpeak: 0.3, fixed_per_month: 0, export: null }] });
    expect(G12.periods.map((p) => p.from)).toEqual(["2026-01-01", "2027-01-01"]);
  });
  it("rejects bad input", () => {
    expect(() => parseTariff({ currency: "zł", periods: [{ from: "2026-01-01", peak: 1 }] })).toThrow();
    expect(() => parseTariff({ currency: "PLN", periods: [] })).toThrow();
    expect(() => parseTariff({ currency: "PLN", periods: [{ from: "2026-01-01" }] })).toThrow();
  });
});

describe("periodFor", () => {
  it("uses the last period starting on or before the day", () => {
    expect(periodFor(G12, "2025-12-31")).toBeNull();
    expect(periodFor(G12, "2026-12-31")?.peak).toBe(1.0);
    expect(periodFor(G12, "2027-01-01")?.peak).toBe(1.2);
  });
});
