#!/usr/bin/env node
// Reads the heat pump through Panasonic's cloud and prints what comes back, so
// the payloads can be checked before the Worker is trusted. Read-only.
//
//   npm run probe -- version      which app versions Panasonic accepts (no login needed)
//   npm run probe                 devices, status (from the unit and cached), today's energy
//   npm run probe -- --raw        the same without hiding ids and names
//   npm run probe -- --save DIR   also writes the raw payloads into DIR (keep it outside the repo)
//
// Needs `npm run login` first (token in .panasonic.json). Every run renews the
// access token, so do not run it in a loop.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientId, consumption, deviceStatus, devices, pickVersion, refresh, versionAccepted } from "../worker/panasonic.ts";

const TOKEN_FILE = ".panasonic.json";
const args = process.argv.slice(2);
const VERSIONS = (process.env.APP_VERSIONS ?? "5.1.0,4.4.0").split(",");

if (args[0] === "version") {
  for (const v of [...VERSIONS, ...args.slice(1)]) console.log(`${v}: ${(await versionAccepted(v)) ? "accepted" : "refused"}`);
  process.exit(0);
}

const raw = args.includes("--raw");
const saveDir = args.includes("--save") ? args[args.indexOf("--save") + 1] : null;
if (saveDir) mkdirSync(saveDir, { recursive: true });

let stored;
try {
  stored = JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
} catch {
  console.error(`No ${TOKEN_FILE}: run \`npm run login\` first.`);
  process.exit(1);
}

const tokens = await refresh(stored.refreshToken);
// A replaced refresh token has to be kept at once, or the next run is locked out.
if (tokens.refreshToken && tokens.refreshToken !== stored.refreshToken) {
  writeFileSync(TOKEN_FILE, JSON.stringify({ refreshToken: tokens.refreshToken }), { mode: 0o600 });
  console.log("(the refresh token was replaced by Panasonic and saved)");
} else console.log("(the refresh token was not replaced)");
console.log(`access token lasts ${tokens.expiresIn} s`);

const appVersion = await pickVersion(VERSIONS);
if (!appVersion) throw new Error(`none of the app versions ${VERSIONS.join(", ")} is accepted`);
const session = { accessToken: tokens.accessToken, appVersion, clientId: await clientId(tokens.accessToken, appVersion) };
console.log(`app version ${appVersion}`);

// Ids and names are replaced unless --raw is given, so the output can be shared.
const HIDE = /guid|gwid|name|groupid|clientid/i;
const redact = (v, key = "") => {
  if (Array.isArray(v)) return v.map((x) => redact(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return !raw && typeof v === "string" && HIDE.test(key) ? `<${key}>` : v;
};
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
function show(title, data) {
  console.log(`\n== ${title}\n${JSON.stringify(redact(data), null, 2)}`);
  if (saveDir) writeFileSync(join(saveDir, `${stamp}-${title.replace(/\W+/g, "-")}.json`), JSON.stringify(data, null, 2));
}

const all = await devices(session);
show("devices", all);
const pump = all.find((d) => d.type === "2");
if (!pump) throw new Error("no heat pump (deviceType 2) in this account");

const pause = () => new Promise((r) => setTimeout(r, 2000));
await pause();
show("status direct", await deviceStatus(session, pump.guid, true));
await pause();
show("status cached", await deviceStatus(session, pump.guid, false));

const now = new Date();
const today = new Intl.DateTimeFormat("en-CA").format(now);
const min = -now.getTimezoneOffset();
const offset = `${min < 0 ? "-" : "+"}${String(Math.floor(Math.abs(min) / 60)).padStart(2, "0")}:${String(Math.abs(min) % 60).padStart(2, "0")}`;
await pause();
show("energy today by hour", await consumption(session, pump.guid, 0, today, offset));
await pause();
show("energy this month by day", await consumption(session, pump.guid, 1, today, offset));

console.log(`
Check:
  1. status.direction, pumpDuty and deiceStatus while the unit is heating, making hot water and defrosting:
     the reference unit was only ever seen idle (direction 0 or 1, pumpDuty 0).
  2. zoneStatus[].temperatureNow against the room: with zoneSensor 0 it is probably the water temperature.
     heatMin and heatMax of -5 and 5 mean heatSet is a shift of the heating curve, not a temperature.
  3. The hourly buckets: local clock hours? Which decimals do the kWh have? Is the running hour there?
  4. Whether the two status reads differ in anything but waterPressure.`);
