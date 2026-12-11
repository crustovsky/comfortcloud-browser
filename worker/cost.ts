// What a day's heating cost, from where its energy came from and the tariff
// period covering it. Worked out when served and never stored, so editing
// TARIFF needs no rollup. Without inverter readings every kWh counts as grid.

import type { Daily } from "./rollup";
import { money, periodFor, type Tariff } from "./tariff";

export interface Cost {
  grid_peak: number; // energy taken straight from the grid
  grid_offpeak: number;
  battery: number; // what the grid energy cost that had been stored in the house battery
  total: number; // grid and battery; energy straight from the panels counts as free
}

type Energy = Pick<Daily, "grid_peak_kwh" | "grid_offpeak_kwh" | "battery_grid_peak_kwh" | "battery_grid_offpeak_kwh">;

// The monthly standing charge is the house's, not the heat pump's.
export function energyCost(e: Energy, day: string, tariff: Tariff | null): Cost | null {
  const p = periodFor(tariff, day);
  if (!p) return null;
  const grid_peak = e.grid_peak_kwh * p.peak;
  const grid_offpeak = e.grid_offpeak_kwh * p.offpeak;
  const battery = e.battery_grid_peak_kwh * p.peak + e.battery_grid_offpeak_kwh * p.offpeak;
  return { grid_peak: money(grid_peak), grid_offpeak: money(grid_offpeak), battery: money(battery), total: money(grid_peak + grid_offpeak + battery) };
}

// Sum of costs over days. Null when none of them has a price.
export function addCost(sum: Cost | null, c: Cost | null): Cost | null {
  if (!c) return sum;
  if (!sum) return { ...c };
  return {
    grid_peak: money(sum.grid_peak + c.grid_peak),
    grid_offpeak: money(sum.grid_offpeak + c.grid_offpeak),
    battery: money(sum.battery + c.battery),
    total: money(sum.total + c.total),
  };
}
