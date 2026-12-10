// Panasonic Comfort Cloud client, as the Android app talks to it. Unofficial:
// worked out from wpatrik14/aioaquarea (MIT). Pure functions over fetch, with
// no storage and no imports, so the Worker and the Node scripts in scripts/
// share this one file (Node runs it as it is, hence no enums and no
// constructor parameter properties).
//
// Two hosts: AUTH is Auth0 (login, token renewal), ACC is the API.

export const AUTH = "https://authglb.digital.panasonic.com";
export const ACC = "https://accsmart.panasonic.com";
export const CLIENT_ID = "Xmy6xIYIitMxngjB2rHvlm6HSDNnaMJx";
export const REDIRECT_URI = "panasonic-iot-cfc://authglb.digital.panasonic.com/android/com.panasonic.ACCsmart/callback";
export const AUTH0_CLIENT = "eyJuYW1lIjoiQXV0aDAuQW5kcm9pZCIsImVudiI6eyJhbmRyb2lkIjoiMzAifSwidmVyc2lvbiI6IjIuOS4zIn0=";
export const SCOPE = "openid offline_access comfortcloud.control a2w.control";
export const AUDIENCE = `https://digital.panasonic.com/${CLIENT_ID}/api/v1/`;
export const APP_USER_AGENT = "okhttp/4.10.0";
const API_KEY_SALT = "521325fb2dd486bf4831b47644317fca";

// Codes in the `code` field of an error body.
export const CODE = {
  TOKEN_EXPIRED: 4100,
  TERMS: 4103, // new terms have to be accepted in the phone app
  APP_VERSION: 4106, // x-app-version is not one Panasonic accepts
} as const;

export class PanasonicError extends Error {
  status: number;
  code: number | null;
  retryAfterS: number | null;
  constructor(what: string, status: number, code: number | null, retryAfterS: number | null = null) {
    super(`Panasonic ${what}: HTTP ${status}${code == null ? "" : `, code ${code}`}`);
    this.status = status;
    this.code = code;
    this.retryAfterS = retryAfterS;
  }
  // Worth backing off from: the cloud is busy or has had enough of us.
  get busy(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

// The refresh token is no longer accepted: only a new login by hand helps.
export class LoginNeededError extends Error {
  constructor(status: number) {
    super(`Panasonic refused the refresh token (HTTP ${status}): a new login is needed`);
  }
}

// What an API call needs besides the path.
export interface Session {
  accessToken: string;
  clientId: string;
  appVersion: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string | null; // null: the answer carried none, keep the old one
  expiresIn: number; // seconds
}

// "YYYY-MM-DD HH:MM:SS" in UTC. The app sends its local time and hashes it as
// if it were UTC, so the header and the hash only have to agree with each other.
export function stamp(now: Date = new Date()): string {
  return now.toISOString().slice(0, 19).replace("T", " ");
}

// x-cfc-api-key: SHA-256 over a fixed string, the timestamp in milliseconds and
// the token, as hex with "cfc" put in after the ninth character.
export async function apiKey(timestamp: string, accessToken: string): Promise<string> {
  const ms = Date.parse(timestamp.replace(" ", "T") + "Z");
  const text = `Comfort Cloud${API_KEY_SALT}${ms}Bearer ${accessToken}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 9) + "cfc" + hex.slice(9);
}

export async function apiHeaders(accessToken: string, appVersion: string, clientId?: string, now: Date = new Date()): Promise<Record<string, string>> {
  const timestamp = stamp(now);
  return {
    accept: "application/json; charset=utf-8",
    "content-type": "application/json",
    "user-agent": "G-RAC",
    "x-app-name": "Comfort Cloud",
    "x-app-timestamp": timestamp,
    "x-app-type": "1",
    "x-app-version": appVersion,
    "x-cfc-api-key": await apiKey(timestamp, accessToken),
    "x-user-authorization-v2": `Bearer ${accessToken}`,
    ...(clientId ? { "x-client-id": clientId } : {}),
  };
}

function retryAfter(res: Response): number | null {
  const ra = res.headers.get("retry-after");
  return ra && /^\d+$/.test(ra) ? Number(ra) : null;
}

// Reads a response as JSON and turns every kind of failure into a
// PanasonicError: an HTTP error, or a 200 whose body is `{ code, message }`.
async function parse(res: Response, what: string): Promise<any> {
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  const code = body && typeof body === "object" && !Array.isArray(body) && body.code != null && Number.isFinite(Number(body.code)) ? Number(body.code) : null;
  if (!res.ok || (code != null && body.message != null)) throw new PanasonicError(what, res.status, code, retryAfter(res));
  if (body == null) throw new PanasonicError(`${what} (not JSON)`, res.status, null);
  return body;
}

// Whether Panasonic accepts an app version, asked without credentials: the
// version is checked before the token, so a made up token answers 401 with
// code 4100 for a good version and 4106 for a bad one.
export async function versionAccepted(appVersion: string): Promise<boolean> {
  const res = await fetch(`${ACC}/auth/v2/login`, {
    method: "POST",
    headers: await apiHeaders("probe", appVersion),
    body: JSON.stringify({ language: 0 }),
  });
  try {
    await parse(res, "version probe");
  } catch (e) {
    if (e instanceof PanasonicError && e.code === CODE.TOKEN_EXPIRED) return true;
    if (e instanceof PanasonicError && e.code === CODE.APP_VERSION) return false;
    throw e;
  }
  return true;
}

// The first accepted version of a list, or null.
export async function pickVersion(candidates: string[]): Promise<string | null> {
  for (const v of candidates) if (await versionAccepted(v)) return v;
  return null;
}

async function token(body: Record<string, string>): Promise<Tokens> {
  const res = await fetch(`${AUTH}/oauth/token`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", "Auth0-Client": AUTH0_CLIENT, "user-agent": APP_USER_AGENT },
    body: JSON.stringify({ client_id: CLIENT_ID, ...body }),
  });
  if (body.grant_type === "refresh_token" && [400, 401, 403].includes(res.status)) throw new LoginNeededError(res.status);
  const t = await parse(res, "token");
  if (!t.access_token) throw new PanasonicError("token (no access_token)", res.status, null);
  return { accessToken: t.access_token, refreshToken: t.refresh_token ?? null, expiresIn: Number(t.expires_in) || 3600 };
}

// Last step of the login by hand: the authorization code for the first tokens.
export function exchangeCode(code: string, verifier: string): Promise<Tokens> {
  return token({ scope: "openid", grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier });
}

// A new access token. Panasonic may answer with a new refresh token too; the
// caller has to store it before anything else.
export function refresh(refreshToken: string): Promise<Tokens> {
  return token({ grant_type: "refresh_token", refresh_token: refreshToken });
}

// Second half of every renewal: the id that later calls send as x-client-id.
export async function clientId(accessToken: string, appVersion: string): Promise<string> {
  const res = await fetch(`${ACC}/auth/v2/login`, {
    method: "POST",
    headers: await apiHeaders(accessToken, appVersion),
    body: JSON.stringify({ language: 0 }),
  });
  const body = await parse(res, "client id");
  if (!body.clientId) throw new PanasonicError("client id (missing)", res.status, null);
  return String(body.clientId);
}

async function call(s: Session, method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${ACC}${path}`, {
    method,
    headers: await apiHeaders(s.accessToken, s.appVersion, s.clientId),
    body: body == null ? undefined : JSON.stringify(body),
  });
  return parse(res, path.split("?")[0]);
}

// Everything about one unit goes through this one proxy route.
function transfer(s: Session, apiName: string, requestMethod: "GET" | "POST", bodyParam?: unknown): Promise<any> {
  return call(s, "POST", "/remote/v1/app/common/transfer", { apiName, requestMethod, ...(bodyParam == null ? {} : { bodyParam }) });
}

export interface DeviceInfo {
  guid: string;
  name: string;
  type: string; // "2" is an Aquarea heat pump
}

export async function devices(s: Session): Promise<DeviceInfo[]> {
  const body = await call(s, "GET", "/device/group");
  const out: DeviceInfo[] = [];
  for (const g of body.groupList ?? []) {
    for (const d of g.deviceList ?? []) out.push({ guid: String(d.deviceGuid), name: String(d.deviceName ?? ""), type: String(d.deviceType ?? "") });
  }
  return out;
}

export interface ZoneStatus {
  zoneId: number;
  zoneName?: string;
  zoneSensor?: number;
  operationStatus?: number;
  temperatureNow?: number;
  heatSet?: number;
  heatMin?: number;
  heatMax?: number;
  coolSet?: number;
}

export interface TankStatus {
  operationStatus?: number;
  temperatureNow?: number;
  heatSet?: number;
  heatMin?: number;
  heatMax?: number;
}

// `status` of a unit as the cloud sends it. Only what the Worker reads is typed.
export interface DeviceStatus {
  operationMode?: number; // 1 heat, 2 cool, 3 auto (heating), 4 auto (cooling), 99 off
  coolMode?: number; // not 0: the unit can cool
  direction?: number; // 0 idle, 1 zones, 2 tank
  pumpDuty?: number;
  deiceStatus?: number;
  outdoorNow?: number;
  quietMode?: number;
  powerful?: number;
  specialStatus?: number; // 0 none, 1 eco, 2 comfort
  forceDHW?: number;
  forceHeater?: number;
  waterPressure?: number;
  holidayTimer?: number;
  serviceType?: string;
  zoneStatus?: ZoneStatus[];
  tankStatus?: TankStatus;
  faultStatus?: { errorCode?: string; errorMessage?: string }[];
}

// direct: true asks the unit itself, false gives the cloud's last copy (no
// waterPressure). The parameter is mandatory either way.
export async function deviceStatus(s: Session, guid: string, direct: boolean): Promise<{ name: string; status: DeviceStatus }> {
  const body = await transfer(s, `/remote/v1/api/devices?gwid=${encodeURIComponent(guid)}&deviceDirect=${direct ? 1 : 0}`, "GET");
  if (!body.status) throw new PanasonicError("status (empty)", 200, null);
  return { name: String(body.a2wName ?? ""), status: body.status as DeviceStatus };
}

// Changes settings of the unit. `change` is a partial status in the written
// form, which differs from the read one for some fields (see worker/control.ts).
export async function setDevice(s: Session, guid: string, change: Record<string, unknown>): Promise<void> {
  await transfer(s, "/remote/v1/api/devices", "POST", { gwid: guid, ...change });
}

export interface Bucket {
  dataTime: string; // "YYYYMMDD HH" (hours), "YYYYMMDD" (days), "YYYYMM" (months)
  heatConsumption?: number;
  coolConsumption?: number;
  tankConsumption?: number;
  outdoorTemp?: number; // missing: the bucket is in the future or before registration
}

// Energy as the unit estimates it, kWh. mode 0: the hours of `day`; 1: the days
// of its month; 2: twelve months ending with its month. `offset` is the local
// UTC offset such as "+01:00".
export async function consumption(s: Session, guid: string, mode: 0 | 1 | 2, day: string, offset: string): Promise<{ registered: string | null; buckets: Bucket[] }> {
  const date = mode === 0 ? day.replaceAll("-", "") : day.slice(0, 7).replace("-", "") + "01";
  const body = await transfer(s, "/remote/v1/api/consumption", "POST", { gwid: guid, dataMode: mode, date, osTimezone: offset });
  return { registered: body.deviceRegisterTime ?? null, buckets: (body.historyDataList ?? []) as Bucket[] };
}
