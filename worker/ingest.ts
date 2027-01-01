// One poll of Panasonic's cloud, run by the cron every 5 minutes and by the
// Poll now button: a status sample every time, today's energy once an hour and
// yesterday's once after midnight. Every run makes one attempt and never
// repeats a failed call; a busy cloud (429, 5xx) pauses the polling.

import type { Config } from "./config";
import { deleteMeta, getMeta, getMetaJson, setMeta } from "./meta";
import { changeBody } from "./control";
import { CODE, LoginNeededError, PanasonicError, clientId, consumption, deviceStatus, devices, pickVersion, refresh, setDevice, type DeviceStatus, type Session } from "./panasonic";
import { batteryOrigin, NO_SPLIT, rollupDay, splitHour, toHourly, toSample, type DeyeReading, type Hourly, type Sample } from "./rollup";
import { addDays, dayStart, localDay, localParts } from "./time";

const LOCK_S = 120;
// How long after a change the unit is read again. After 5 s it has still
// answered with the old value.
const SETTLE_MS = 8000;
const BACKOFF_MIN_S = 5 * 60;
const BACKOFF_MAX_S = 60 * 60;
// Renew the access token this long before it runs out.
const TOKEN_MARGIN_S = 10 * 60;

export interface Latest {
  fetchedAt: number;
  name: string; // the unit's name in the Panasonic app
  status: DeviceStatus;
  sample: Sample;
}

// Why polling has stopped until somebody acts. Empty when all is well.
export type AuthState = "" | "login" | "terms" | "version";

export interface PollResult {
  reason: string;
  skipped?: string;
  stored: boolean;
  hours?: number; // hourly buckets written
  error?: string;
}

const nowS = () => Math.floor(Date.now() / 1000);

// Takes the lock if nobody holds it. D1 has no transactions across requests,
// so this is one conditional upsert.
async function lock(db: D1Database): Promise<boolean> {
  const now = nowS();
  const res = await db
    .prepare("INSERT INTO meta (key, value) VALUES ('lock', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < ?2")
    .bind(String(now + LOCK_S), now)
    .run();
  return res.meta.changes > 0;
}

async function countCall(db: D1Database, n = 1): Promise<void> {
  await db
    .prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ?2 AS TEXT)")
    .bind(`api_calls:${new Date().toISOString().slice(0, 10)}`, n)
    .run();
}

async function scheduleBackoff(db: D1Database, retryAfterS: number | null): Promise<void> {
  const prev = Number(await getMeta(db, "backoff_s")) || 0;
  const next = Math.min(Math.max(retryAfterS ?? 0, prev ? prev * 2 : BACKOFF_MIN_S), BACKOFF_MAX_S);
  await setMeta(db, "backoff_s", String(next));
  await setMeta(db, "backoff_until", String(nowS() + next));
}

// A usable session: the stored access token while it lasts, otherwise a
// renewal. Call only while holding the lock, so two runs never renew at once.
async function session(db: D1Database, cfg: Config, force = false): Promise<Session> {
  let appVersion = (await getMeta(db, "app_version")) || cfg.appVersions[0];
  const accessToken = await getMeta(db, "access_token");
  const id = await getMeta(db, "client_id");
  const expires = Number(await getMeta(db, "token_expires")) || 0;
  if (!force && accessToken && id && expires - TOKEN_MARGIN_S > nowS()) return { accessToken, clientId: id, appVersion };

  const refreshToken = await getMeta(db, "refresh_token");
  if (!refreshToken) throw new LoginNeededError(0);
  await countCall(db);
  const t = await refresh(refreshToken);
  // A rotated refresh token is saved before anything else can fail.
  if (t.refreshToken && t.refreshToken !== refreshToken) await setMeta(db, "refresh_token", t.refreshToken);
  await setMeta(db, "access_token", t.accessToken);
  await setMeta(db, "token_expires", String(nowS() + t.expiresIn));
  await deleteMeta(db, "client_id");

  let cid: string;
  try {
    await countCall(db);
    cid = await clientId(t.accessToken, appVersion);
  } catch (e) {
    if (!(e instanceof PanasonicError) || e.code !== CODE.APP_VERSION) throw e;
    // Panasonic retired the version we announce: find one it still takes.
    await countCall(db, cfg.appVersions.length);
    const found = await pickVersion(cfg.appVersions);
    if (!found) throw e;
    appVersion = found;
    await countCall(db);
    cid = await clientId(t.accessToken, appVersion);
  }
  await setMeta(db, "app_version", appVersion);
  await setMeta(db, "client_id", cid);
  return { accessToken: t.accessToken, clientId: cid, appVersion };
}

// The unit to read: DEVICE_NAME, or the first heat pump of the account.
async function device(db: D1Database, cfg: Config, s: Session): Promise<string> {
  const known = await getMetaJson<{ guid: string; name: string; wanted: string }>(db, "device");
  if (known && known.wanted === cfg.deviceName) return known.guid;
  await countCall(db);
  const pumps = (await devices(s)).filter((d) => d.type === "2");
  const found = cfg.deviceName ? pumps.find((d) => d.name === cfg.deviceName) : pumps[0];
  if (!found) throw new Error(cfg.deviceName ? `no heat pump named "${cfg.deviceName}" in this account` : "no heat pump in this account");
  await setMeta(db, "device", { guid: found.guid, name: found.name, wanted: cfg.deviceName });
  return found.guid;
}

// "+01:00" for a moment in a timezone.
export function utcOffset(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  const [y, m, d] = p.day.split("-").map(Number);
  const min = Math.round((Date.UTC(y, m - 1, d, p.hour, p.minute) / 1000 - Math.floor(ts / 60) * 60) / 60);
  const abs = Math.abs(min);
  return `${min < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

// Unix second each local hour label of a day starts at. On the day clocks go
// back the repeated hour keeps its first start.
function hourStarts(day: string, tz: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let ts = dayStart(day, tz), i = 0; i < 26; i++, ts += 3600) {
    const p = localParts(ts, tz);
    const label = `${p.day} ${String(p.hour).padStart(2, "0")}`;
    if (p.day === day && !out.has(label)) out.set(label, ts);
  }
  return out;
}

export async function rollupRange(db: D1Database, cfg: Config, from: string, to: string): Promise<string[]> {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const { results } = await db.prepare("SELECT * FROM hourly WHERE hour >= ? AND hour <= ? ORDER BY hour").bind(`${day} 00`, `${day} 23`).all<Hourly>();
    if (!results.length) {
      await db.prepare("DELETE FROM daily WHERE day = ?").bind(day).run();
      continue;
    }
    const starts = hourStarts(day, cfg.tz);
    const d = rollupDay(day, results, cfg, (h) => starts.get(h) ?? dayStart(day, cfg.tz));
    const cols = Object.keys(d) as (keyof typeof d)[];
    await db
      .prepare(`INSERT INTO daily (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(day) DO UPDATE SET ${cols.filter((c) => c !== "day").map((c) => `${c} = excluded.${c}`).join(", ")}`)
      .bind(...cols.map((c) => d[c]))
      .run();
    days.push(day);
  }
  return days;
}

async function storeSample(db: D1Database, s: Sample): Promise<void> {
  const cols = Object.keys(s) as (keyof Sample)[];
  await db
    .prepare(`INSERT INTO samples (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(ts) DO UPDATE SET ${cols.filter((c) => c !== "ts").map((c) => `${c} = excluded.${c}`).join(", ")}`)
    .bind(...cols.map((c) => s[c]))
    .run();
}

// Inverter readings of the local days from..to, over the service binding to
// deyecloud-browser, one call per day. No binding or a failed call means no
// split of the energy, not a failed poll.
async function deyeReadings(env: Env, from: string, to: string): Promise<DeyeReading[]> {
  const deye = (env as { DEYE?: Fetcher }).DEYE;
  if (!deye) return [];
  const out: DeyeReading[] = [];
  try {
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const res = await deye.fetch(`https://deye/api/day?date=${day}`);
      if (!res.ok) throw new Error(`deye /api/day ${res.status}`);
      out.push(...((await res.json()) as { rows: DeyeReading[] }).rows);
    }
  } catch (e) {
    console.error(JSON.stringify({ message: "deye readings failed", error: String(e) }));
    return [];
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// The hours of one day, written over what is there: the running hour grows
// until it is over. Each hour is split by where the house's energy came from
// in it; the day before is read too, for what was in the battery.
async function fetchDay(env: Env, cfg: Config, s: Session, guid: string, day: string): Promise<number> {
  const db = env.DB;
  await countCall(db);
  const { buckets } = await consumption(s, guid, 0, day, utcOffset(dayStart(day, cfg.tz) + 12 * 3600, cfg.tz));
  const rows = toHourly(buckets).filter((r) => r.hour.startsWith(day));
  const deye = rows.length ? await deyeReadings(env, addDays(day, -1), day) : [];
  const origin = batteryOrigin(deye, cfg);
  const starts = hourStarts(day, cfg.tz);
  const cols = ["hour", "heat_kwh", "cool_kwh", "tank_kwh", "outdoor", ...Object.keys(NO_SPLIT)] as (keyof Hourly)[];
  const stmt = db.prepare(`INSERT INTO hourly (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT(hour) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`);
  if (rows.length) {
    await db.batch(
      rows.map((r) => {
        const start = starts.get(r.hour);
        const row = { ...r, ...(start == null ? null : splitHour(r.heat_kwh + r.cool_kwh + r.tank_kwh, start, deye, origin)) };
        return stmt.bind(...cols.map((c) => row[c]));
      }),
    );
  }
  await rollupRange(db, cfg, day, day);
  return rows.length;
}

// Runs `work` with a session; an expired token (401, code 4100) is renewed
// once and the work repeated. That is not a retry of a failing cloud.
async function withSession<T>(db: D1Database, cfg: Config, work: (s: Session) => Promise<T>): Promise<T> {
  try {
    return await work(await session(db, cfg));
  } catch (e) {
    if (!(e instanceof PanasonicError) || e.code !== CODE.TOKEN_EXPIRED) throw e;
    return work(await session(db, cfg, true));
  }
}

// One status read, stored as a sample and as `latest`. The unit itself first;
// the cloud's copy if it does not answer.
async function readStatus(db: D1Database, s: Session, guid: string): Promise<void> {
  const now = nowS();
  let direct = true;
  let read: { name: string; status: DeviceStatus };
  await countCall(db);
  try {
    read = await deviceStatus(s, guid, true);
  } catch (e) {
    if (!(e instanceof PanasonicError) || e.busy || e.status === 401 || e.code === CODE.TERMS || e.code === CODE.APP_VERSION) throw e;
    direct = false;
    await countCall(db);
    read = await deviceStatus(s, guid, false);
  }
  const sample = toSample(read.status, now, direct);
  await storeSample(db, sample);
  await setMeta(db, "latest", { fetchedAt: now, name: read.name, status: read.status, sample } satisfies Latest);
}

// What a failed call means for the polling that follows.
async function noteFailure(db: D1Database, e: unknown): Promise<void> {
  if (e instanceof LoginNeededError) await setMeta(db, "auth", "login");
  else if (e instanceof PanasonicError && (e.code === CODE.TERMS || e.code === CODE.APP_VERSION)) {
    // Nothing will work until somebody acts; look again once an hour.
    await setMeta(db, "auth", e.code === CODE.TERMS ? "terms" : "version");
    await scheduleBackoff(db, BACKOFF_MAX_S);
  } else if (e instanceof PanasonicError && e.busy) await scheduleBackoff(db, e.retryAfterS);
}

// Why Panasonic must not be called right now, if it must not.
async function paused(db: D1Database): Promise<string | null> {
  if ((await getMeta(db, "auth")) === "login") return "a new Panasonic login is needed";
  const until = Number(await getMeta(db, "backoff_until"));
  return until && until > nowS() ? `paused until ${new Date(until * 1000).toISOString()}` : null;
}

// One change from the Live page: checked against the last status, sent once,
// and the unit read again so the page shows what it made of it.
export async function runSet(env: Env, cfg: Config, key: string, value: unknown): Promise<{ http: number; error?: string }> {
  const db = env.DB;
  const latest = await getMetaJson<Latest>(db, "latest");
  if (!latest) return { http: 409, error: "no status has been read yet" };
  const change = changeBody(key, value, latest.status);
  if (typeof change === "string") return { http: 400, error: change };
  const why = await paused(db);
  if (why) return { http: 409, error: why };
  if (!(await lock(db))) return { http: 409, error: "a poll is running, try again in a moment" };

  try {
    await withSession(db, cfg, async (s) => {
      const guid = await device(db, cfg, s);
      await countCall(db);
      await setDevice(s, guid, change);
      // The unit takes a few seconds to report a change: a read straight
      // after the write has returned the old value.
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      await readStatus(db, s, guid);
    });
    return { http: 200 };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await noteFailure(db, e);
    console.error(JSON.stringify({ message: "set failed", key, error }));
    return { http: 502, error };
  } finally {
    await deleteMeta(db, "lock");
  }
}

export async function runPoll(env: Env, cfg: Config, reason: string): Promise<PollResult> {
  const db = env.DB;
  const result: PollResult = { reason, stored: false };

  const why = await paused(db);
  if (why) {
    result.skipped = why;
    return result;
  }
  if (!(await lock(db))) {
    result.skipped = "another poll is running";
    return result;
  }

  try {
    await withSession(db, cfg, async (s) => {
      const guid = await device(db, cfg, s);
      const now = nowS();
      await readStatus(db, s, guid);
      result.stored = true;

      // Energy: once per clock hour, and yesterday once more when it is complete.
      const today = localDay(now, cfg.tz);
      const hour = `${today} ${String(localParts(now, cfg.tz).hour).padStart(2, "0")}`;
      if (reason !== "cron" || (await getMeta(db, "energy_hour")) !== hour) {
        result.hours = await fetchDay(env, cfg, s, guid, today);
        if ((await getMeta(db, "energy_day")) !== today) {
          result.hours += await fetchDay(env, cfg, s, guid, addDays(today, -1));
          await setMeta(db, "energy_day", today);
        }
        await setMeta(db, "energy_hour", hour);
      }
    });
    for (const k of ["auth", "backoff_until", "backoff_s"]) await deleteMeta(db, k);
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    await noteFailure(db, e);
    console.error(JSON.stringify({ message: "poll failed", reason, error: result.error }));
  } finally {
    await setMeta(db, "last_run", { at: nowS(), ...result });
    await deleteMeta(db, "lock");
  }
  return result;
}
