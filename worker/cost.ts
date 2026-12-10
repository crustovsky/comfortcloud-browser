// What a day's heating would have cost with every kWh taken from the grid at
// that hour's price. Worked out when served and never stored, so editing
// TARIFF needs no rollup. A house with panels or a battery pays less than this.

import { money, periodFor, type Tariff } from "./tariff";

export interface Cost {
  peak: number;
  offpeak: number;
  total: number;
}

type Energy = { peak_kwh: number; offpeak_kwh: number };

// The monthly standing charge is the house's, not the heat pump's.
export function energyCost(e: Energy, day: string, tariff: Tariff | null): Cost | null {
  const p = periodFor(tariff, day);
  if (!p) return null;
  const peak = e.peak_kwh * p.peak;
  const offpeak = e.offpeak_kwh * p.offpeak;
  return { peak: money(peak), offpeak: money(offpeak), total: money(peak + offpeak) };
}

// Sum of costs over days. Null when none of them has a price.
export function addCost(sum: Cost | null, c: Cost | null): Cost | null {
  if (!c) return sum;
  if (!sum) return { ...c };
  return { peak: money(sum.peak + c.peak), offpeak: money(sum.offpeak + c.offpeak), total: money(sum.total + c.total) };
}
