export interface Sample {
  ts: number;
  mode: number | null;
  direction: number | null;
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
  fault: string | null;
  direct: number;
  state?: State;
}

export type State = "fault" | "off" | "defrost" | "water" | "heating" | "cooling" | "idle";

// What the energy cost. Null without TARIFF or before its first period.
export interface Cost {
  grid_peak: number;
  grid_offpeak: number;
  battery: number; // what the grid energy cost that had been stored in the house battery
  total: number; // energy straight from the panels counts as free
}

export interface Energy {
  heat_kwh: number;
  cool_kwh: number;
  tank_kwh: number;
  peak_kwh: number;
  offpeak_kwh: number;
  // By source; without inverter readings all of it is grid.
  solar_kwh: number;
  battery_kwh: number;
  grid_peak_kwh: number;
  grid_offpeak_kwh: number;
  outdoor: number | null;
  cost?: Cost | null;
}

export interface Daily extends Energy {
  day: string;
  hours: number;
}

export interface Monthly extends Energy {
  month: string; // YYYY-MM
  days: number;
}

export interface Hourly {
  hour: string; // "YYYY-MM-DD HH"
  heat_kwh: number;
  cool_kwh: number;
  tank_kwh: number;
  outdoor: number | null;
}

export interface Latest {
  now: number;
  ts: number | null;
  state: State | null;
  sample: Sample | null;
  status: Record<string, any> | null;
  today: Daily | null;
  auth: string;
}

export interface AppConfig {
  title: string;
  timezone: string;
  offpeak: { start: number; end: number }[];
  tariff: { currency: string; peak: number; offpeak: number } | null;
  zones: { id: number; name: string; sensor: number | null; min: number | null; max: number | null }[];
  tank: { min: number | null; max: number | null } | null;
  adapter: string | null;
  cooling: boolean;
  deye: boolean; // inverter readings split the energy by source
}

export const STATE_LABEL: Record<State, string> = { fault: "Fault", off: "Off", defrost: "Defrosting", water: "Heating water", heating: "Heating", cooling: "Cooling", idle: "Idle" };
export const MODE_LABEL: Record<number, string> = { 1: "Heat", 2: "Cool", 3: "Auto (heating)", 4: "Auto (cooling)", 99: "Off" };
export const QUIET_LABEL: Record<number, string> = { 0: "Off", 1: "Level 1", 2: "Level 2", 3: "Level 3" };
export const POWERFUL_LABEL: Record<number, string> = { 0: "Off", 1: "30 min", 2: "60 min", 3: "90 min" };
export const SPECIAL_LABEL: Record<number, string> = { 0: "None", 1: "Eco", 2: "Comfort" };

// What polling waits for, when it has stopped until somebody acts.
export const AUTH_NOTE: Record<string, string> = {
  login: "Panasonic no longer accepts the stored login. Run `npm run login -- --remote` again; the readings below are the last ones received.",
  terms: "Panasonic asks to accept new terms. Open the Comfort Cloud app on a phone and accept them; polling resumes within the hour.",
  version: "Panasonic refuses every app version this Worker knows. Add a current one to the APP_VERSIONS variable.",
};

export function total(e: Pick<Energy, "heat_kwh" | "cool_kwh" | "tank_kwh">): number {
  return e.heat_kwh + e.cool_kwh + e.tank_kwh;
}

// A temperature: "21°", or "–" without one.
export function deg(v: number | null | undefined, digits = 0): string {
  return v == null ? "–" : `${v.toFixed(digits).replace("-", "−")}°`;
}

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

export function kw(v: number | null | undefined, digits = 2): string {
  return v == null ? "–" : v.toFixed(digits);
}

export function kwh(v: number | null | undefined): string {
  return v == null ? "–" : v.toFixed(1);
}

// Amount in the tariff's currency, written the way the visitor's locale does.
export function money(v: number | null | undefined, currency: string): string {
  return v == null ? "–" : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(v);
}

// 75 -> "1 h 15 min", 20 -> "20 min"
export function duration(min: number): string {
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min` : `${min} min`;
}

export function timeAgo(ts: number, now = Math.floor(Date.now() / 1000)): string {
  const s = Math.max(0, now - ts);
  if (s < 90) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function fmtTime(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(ts * 1000));
}

export function fmtDateTime(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ts * 1000));
}

// Day of a timestamp in a given IANA timezone, YYYY-MM-DD.
export function dayOf(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(ts * 1000));
}

export function todayIn(tz: string): string {
  return dayOf(Math.floor(Date.now() / 1000), tz);
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function qs(name: string): string | null {
  return new URLSearchParams(location.search).get(name);
}

export function setQs(params: Record<string, string>): void {
  const u = new URL(location.href);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  history.replaceState(null, "", u);
}

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// What the energy went into, in the order the bars stack: the colour token and the name.
export const SOURCES = {
  heat: ["--heat", "Heating"],
  tank: ["--tank", "Hot water"],
  cool: ["--cool", "Cooling"],
  offpeak: ["--grid-2", "Off-peak hours"],
  peak: ["--grid", "Peak hours"],
  solar: ["--pv", "Panels"],
  battery: ["--battery", "House battery"],
  gridOffpeak: ["--grid-2", "Grid off-peak"],
  gridPeak: ["--grid", "Grid peak"],
} as const;
export type SourceKey = keyof typeof SOURCES;

// Small square in a source's colour, for labels, legends and table headers.
export function sw(key: SourceKey): string {
  return `<i class="sw" style="--c:var(${SOURCES[key][0]})"></i>`;
}

// Text that must stay on one line; a caption wraps only between these.
export function nw(text: string): string {
  return `<span class="nw">${text}</span>`;
}

// A number with its unit set smaller: 9.2 kWh.
export function val(value: string, unit = ""): string {
  return unit ? `${value}<small>${unit}</small>` : value;
}

// duration() with the units set smaller, for headline values.
export function durationHtml(min: number): string {
  return min >= 60 ? `${val(String(Math.floor(min / 60)), "h")} ${val(String(min % 60).padStart(2, "0"), "min")}` : val(String(min), "min");
}

// A tile: label, value, unit and a caption. With a source it carries that source's colour.
export function tile(label: string, value: string, unit = "kWh", sub = "", source?: SourceKey): string {
  return `<div class="tile${source ? " src" : ""}"${source ? ` style="--c:var(${SOURCES[source][0]})"` : ""}><div class="label">${label}</div>` +
    `<div class="value">${val(value, unit)}</div><div class="sub">${sub}</div></div>`;
}

// One fact as a quiet label over its value, for the cards of the Live page.
export function stat(label: string, value: string, sub = ""): string {
  return `<div class="stat"><div class="label">${label}</div><div class="value">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
}

// Energy by use as one stacked bar: heating, hot water, cooling.
export function splitBar(e: Pick<Energy, "heat_kwh" | "cool_kwh" | "tank_kwh">, size: "sm" | "lg" = "sm"): string {
  const parts = ([["heat", e.heat_kwh], ["tank", e.tank_kwh], ["cool", e.cool_kwh]] as [SourceKey, number][]).filter(([, v]) => v > 0.005);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  const text = parts.map(([k, v]) => `${SOURCES[k][1]} ${kwh(v)} kWh (${Math.round((100 * v) / sum)}%)`).join(", ") || "No energy";
  return `<span class="split ${size}" role="img" aria-label="${text}" title="${text}">` +
    parts.map(([k, v]) => `<i style="flex-grow:${v.toFixed(3)};--c:var(${SOURCES[k][0]})"></i>`).join("") + `</span>`;
}

type Sourced = Pick<Energy, "solar_kwh" | "battery_kwh" | "grid_peak_kwh" | "grid_offpeak_kwh">;
const sourceParts = (e: Sourced): [SourceKey, number][] => [["solar", e.solar_kwh], ["battery", e.battery_kwh], ["gridOffpeak", e.grid_offpeak_kwh], ["gridPeak", e.grid_peak_kwh]];

// Energy by where it came from as one stacked bar: panels, battery, grid.
export function sourceBar(e: Sourced, size: "sm" | "lg" = "sm"): string {
  const parts = sourceParts(e).filter(([, v]) => v > 0.005);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  const text = parts.map(([k, v]) => `${SOURCES[k][1]} ${kwh(v)} kWh (${Math.round((100 * v) / sum)}%)`).join(", ") || "No energy";
  return `<span class="split ${size}" role="img" aria-label="${text}" title="${text}">` +
    parts.map(([k, v]) => `<i style="flex-grow:${v.toFixed(3)};--c:var(${SOURCES[k][0]})"></i>`).join("") + `</span>`;
}

// The same parts as a legend with energy and share, for under a large bar.
export function sourceLegend(e: Sourced): string {
  const parts = sourceParts(e);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  return `<ul class="split-legend">${parts
    .map(([k, v]) => `<li${v > 0.005 ? "" : ` class="zero"`}>${sw(k)}<span>${SOURCES[k][1]}</span><b>${val(kwh(v), "kWh")}</b><em>${sum > 0 ? Math.round((100 * v) / sum) : 0}%</em></li>`)
    .join("")}</ul>`;
}

// The cost's name: a real one with inverter readings, otherwise as if all of
// it had come from the grid.
export const costLabel = (deye: boolean) => (deye ? "Cost" : "At grid prices");

// A table cell with a number; zeros are set quieter so the rest stands out.
export function num(text: string): string {
  return `<td${/^(0(\.0+)?%?|–)$/.test(text) ? ` class="zero"` : ""}>${text}</td>`;
}
