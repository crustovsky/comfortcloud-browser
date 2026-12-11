// Small JSON API read by the static pages. All paths start with /api/.

import type { Config } from "./config";
import { addCost, energyCost, type Cost } from "./cost";
import { rollupRange, runPoll, runSet, type Latest } from "./ingest";
import { getMeta, getMetaJson } from "./meta";
import { stateOf, type Daily, type Hourly, type Sample } from "./rollup";
import { periodFor } from "./tariff";
import { addDays, dayEnd, dayStart, isDay, localDay, zoneFor, type Zone } from "./time";

const MANUAL_MIN_GAP_S = 60;
const MAX_RANGE_DAYS = 400;

const SUMMED = ["heat_kwh", "cool_kwh", "tank_kwh", "peak_kwh", "offpeak_kwh", "solar_kwh", "battery_kwh", "grid_peak_kwh", "grid_offpeak_kwh"] as const;

interface Monthly extends Record<(typeof SUMMED)[number], number> {
  month: string; // YYYY-MM
  days: number;
  outdoor: number | null;
  cost: Cost | null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleApi(request: Request, env: Env, cfg: Config): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const priced = (d: Daily) => ({ ...d, cost: energyCost(d, d.day, cfg.tariff) });

  if (request.method === "GET" && path === "/api/config") {
    const latest = await getMetaJson<Latest>(db, "latest");
    const period = periodFor(cfg.tariff, localDay(now, cfg.tz));
    return json({
      title: cfg.title || latest?.name || "Heat pump",
      timezone: cfg.tz,
      offpeak: cfg.offpeak,
      offpeakWeekdays: cfg.offpeakWeekdays,
      offpeakDates: cfg.offpeakDates,
      tariff: cfg.tariff && period ? { currency: cfg.tariff.currency, ...period } : null,
      zones: (latest?.status.zoneStatus ?? []).map((z) => ({ id: z.zoneId, name: z.zoneName ?? `Zone ${z.zoneId}`, sensor: z.zoneSensor ?? null, min: z.heatMin ?? null, max: z.heatMax ?? null })),
      tank: latest?.status.tankStatus ? { min: latest.status.tankStatus.heatMin ?? null, max: latest.status.tankStatus.heatMax ?? null } : null,
      adapter: latest?.status.serviceType ?? null,
      cooling: !!latest?.status.coolMode,
      // With inverter readings the energy is split by where it came from.
      deye: Boolean((env as { DEYE?: unknown }).DEYE),
    });
  }

  // Named keys only: the tokens and the device id in meta never leave the Worker.
  if (request.method === "GET" && path === "/api/status") {
    const { results } = await db.prepare("SELECT key, value FROM meta WHERE key IN ('last_run', 'auth', 'backoff_until', 'app_version', 'token_expires') OR key LIKE 'api_calls:%'").all<{ key: string; value: string }>();
    const meta = Object.fromEntries(results.map((r) => [r.key, r.value]));
    const calls = Object.fromEntries(Object.entries(meta).filter(([k]) => k.startsWith("api_calls:")).map(([k, v]) => [k.slice("api_calls:".length), Number(v)]));
    return json({
      now,
      lastRun: meta.last_run ? JSON.parse(meta.last_run) : null,
      // "login": run `npm run login` again. "terms": accept the new terms in the phone app.
      // "version": none of APP_VERSIONS is accepted any more.
      auth: meta.auth || (meta.token_expires ? "" : "login"),
      backoffUntil: Number(meta.backoff_until) || null,
      appVersion: meta.app_version ?? null,
      apiCalls: calls,
      config: { timezone: cfg.tz, offpeak: cfg.offpeak },
    });
  }

  // The newest sample with what it means, and today's energy.
  if (request.method === "GET" && path === "/api/latest") {
    const latest = await getMetaJson<Latest>(db, "latest");
    const today = await db.prepare("SELECT * FROM daily WHERE day = ?").bind(localDay(now, cfg.tz)).first<Daily>();
    const auth = (await getMeta(db, "auth")) ?? "";
    return json({
      now,
      ts: latest?.sample.ts ?? null,
      state: latest ? stateOf(latest.sample) : null,
      sample: latest?.sample ?? null,
      status: latest?.status ?? null,
      today: today && priced(today),
      auth,
    });
  }

  if (request.method === "GET" && path === "/api/day") {
    const day = url.searchParams.get("date") ?? localDay(now, cfg.tz);
    if (!isDay(day)) return json({ error: "date must be YYYY-MM-DD" }, 400);
    const start = dayStart(day, cfg.tz);
    const end = dayEnd(day, cfg.tz);
    const { results: rows } = await db.prepare("SELECT * FROM samples WHERE ts >= ? AND ts < ? ORDER BY ts").bind(start, end).all<Sample>();
    const { results: hours } = await db.prepare("SELECT * FROM hourly WHERE hour >= ? AND hour <= ? ORDER BY hour").bind(`${day} 00`, `${day} 23`).all<Hourly>();
    const daily = await db.prepare("SELECT * FROM daily WHERE day = ?").bind(day).first<Daily>();
    const first = await db.prepare("SELECT MIN(day) AS day FROM daily").first<{ day: string | null }>();
    return json({ day, start, end, rows: rows.map((r) => ({ ...r, state: stateOf(r) })), hours, daily: daily && priced(daily), zones: zoneSegments(start, end, cfg), firstDay: first?.day ?? null });
  }

  if (request.method === "GET" && (path === "/api/daily" || path === "/api/monthly")) {
    const today = localDay(now, cfg.tz);
    const to = url.searchParams.get("to") ?? today;
    const from = url.searchParams.get("from") ?? addDays(to, path === "/api/monthly" ? -MAX_RANGE_DAYS + 1 : -29);
    if (!isDay(from) || !isDay(to) || from > to) return json({ error: "from and to must be YYYY-MM-DD, from <= to" }, 400);
    if (addDays(from, MAX_RANGE_DAYS) < to) return json({ error: `range is limited to ${MAX_RANGE_DAYS} days` }, 400);
    const { results } = await db.prepare("SELECT * FROM daily WHERE day >= ? AND day <= ? ORDER BY day").bind(from, to).all<Daily>();
    if (path === "/api/daily") return json({ from, to, rows: results.map(priced) });

    const months = new Map<string, Monthly & { temp: number; temps: number }>();
    for (const d of results) {
      const key = d.day.slice(0, 7);
      const m = months.get(key) ?? { month: key, days: 0, heat_kwh: 0, cool_kwh: 0, tank_kwh: 0, peak_kwh: 0, offpeak_kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, outdoor: null, cost: null, temp: 0, temps: 0 };
      m.days++;
      for (const k of SUMMED) m[k] = Math.round((m[k] + d[k]) * 1000) / 1000;
      if (d.outdoor != null) {
        m.temp += d.outdoor;
        m.temps++;
      }
      m.cost = addCost(m.cost, energyCost(d, d.day, cfg.tariff));
      months.set(key, m);
    }
    const rows = [...months.values()].map(({ temp, temps, ...m }) => ({ ...m, outdoor: temps ? Math.round((temp / temps) * 10) / 10 : null }));
    return json({ from, to, rows });
  }

  if (request.method === "POST" && path === "/api/poll") {
    const last = await getMetaJson<{ at: number }>(db, "last_run");
    if (last && now - last.at < MANUAL_MIN_GAP_S) return json({ error: `polled ${now - last.at} s ago, wait a minute` }, 429);
    return json(await runPoll(env, cfg, "manual"));
  }

  // Changes one setting of the unit: { "quiet": 2 }. See worker/control.ts.
  if (request.method === "POST" && path === "/api/set") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const entries = body && typeof body === "object" ? Object.entries(body) : [];
    if (entries.length !== 1) return json({ error: "one setting per request expected" }, 400);
    const { http, error } = await runSet(env, cfg, entries[0][0], entries[0][1]);
    return json(error ? { error } : { sent: body }, http);
  }

  // Recomputes the days from the stored hours, after OFFPEAK_* or TIMEZONE changed.
  if (request.method === "POST" && path === "/api/rollup") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to") ?? localDay(now, cfg.tz);
    if (!isDay(from) || !isDay(to) || from > to) return json({ error: "from and to must be YYYY-MM-DD, from <= to" }, 400);
    if (addDays(from, MAX_RANGE_DAYS) < to) return json({ error: `range is limited to ${MAX_RANGE_DAYS} days` }, 400);
    return json({ days: await rollupRange(db, cfg, from, to) });
  }

  return json({ error: "not found" }, 404);
}

// Consecutive tariff zone segments covering [start, end), for shading the day chart.
function zoneSegments(start: number, end: number, cfg: Config): { start: number; end: number; zone: Zone }[] {
  const out: { start: number; end: number; zone: Zone }[] = [];
  for (let t = start; t < end; t += 300) {
    const zone = zoneFor(t, cfg);
    const last = out[out.length - 1];
    if (last && last.zone === zone) last.end = t + 300;
    else out.push({ start: t, end: t + 300, zone });
  }
  return out;
}
