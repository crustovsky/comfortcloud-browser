#!/usr/bin/env node
// Logs in to Panasonic once, by hand, the way the phone app does, and stores
// the refresh token the Worker lives on. Run it in a real terminal: it asks for
// the e-mail and the password (not echoed, not stored, not printed).
//
//   npm run login                 token into .panasonic.json, for `npm run probe`
//   npm run login -- --remote     token into the deployed Worker's D1
//   npm run login -- --local      token into the local D1 of `npm run dev`
//
// Each target needs its own login: a refresh token may be replaced every time
// it is used, so two holders of one token would lock each other out. Panasonic
// sends an e-mail about every login; do not run this in a loop.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { APP_USER_AGENT, AUDIENCE, AUTH, AUTH0_CLIENT, CLIENT_ID, REDIRECT_URI, SCOPE, exchangeCode } from "../worker/panasonic.ts";

const BROWSER_USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/113.0.0.0 Mobile Safari/537.36";
export const TOKEN_FILE = ".panasonic.json";

const target = process.argv.includes("--remote") ? "remote" : process.argv.includes("--local") ? "local" : "file";

function ask(question, hidden = false) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    if (hidden) rl._writeToOutput = (s) => rl.output.write(s.startsWith(question) ? question : "");
    rl.question(question, (answer) => {
      if (hidden) rl.output.write("\n");
      rl.close();
      resolve(answer.trim());
    });
  });
}

// A minimal cookie jar for the one host the login talks to.
const jar = new Map();
async function step(what, expect, path, init = {}) {
  const url = new URL(path, AUTH + "/");
  const res = await fetch(url, {
    redirect: "manual",
    ...init,
    headers: { ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...init.headers },
  });
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  if (res.status !== expect) {
    // The body may say why, and never contains the password.
    const hint = what === "password" && [400, 401, 403].includes(res.status) ? " (e-mail or password refused)" : "";
    throw new Error(`${what}: expected HTTP ${expect}, got ${res.status}${hint}`);
  }
  return res;
}

const unescape = (s) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function hiddenInputs(html) {
  const out = {};
  for (const tag of html.match(/<input[^>]*>/gi) ?? []) {
    if (!/type=["']?hidden/i.test(tag)) continue;
    const name = tag.match(/name=["']([^"']*)["']/i)?.[1];
    const value = tag.match(/value=["']([^"']*)["']/i)?.[1] ?? "";
    if (name) out[name] = unescape(value);
  }
  return out;
}

async function login(username, password) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(15).toString("base64url");

  const query = new URLSearchParams({
    scope: SCOPE,
    audience: AUDIENCE,
    protocol: "oauth2",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    auth0Client: AUTH0_CLIENT,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state,
  });
  let res = await step("authorize", 302, `/authorize?${query}`, { headers: { "user-agent": APP_USER_AGENT } });
  let location = res.headers.get("location");
  const loginState = new URL(location, AUTH + "/").searchParams.get("state");

  await step("login page", 200, location);
  const csrf = jar.get("_csrf");
  if (!csrf) throw new Error("login page: no _csrf cookie");

  res = await step("password", 200, "/usernamepassword/login", {
    method: "POST",
    headers: { "content-type": "application/json", "Auth0-Client": AUTH0_CLIENT, "user-agent": APP_USER_AGENT },
    body: JSON.stringify({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      tenant: "pdpauthglb-a1",
      response_type: "code",
      scope: SCOPE,
      audience: AUDIENCE,
      _csrf: csrf,
      state: loginState,
      _intstate: "deprecated",
      username,
      password,
      lang: "en",
      connection: "PanasonicID-Authentication",
    }),
  });
  const fields = hiddenInputs(await res.text());

  res = await step("callback", 302, "/login/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": BROWSER_USER_AGENT },
    body: new URLSearchParams(fields),
  });
  location = res.headers.get("location");

  res = await step("redirect", 302, location);
  location = res.headers.get("location") ?? "";
  // The last address is the app's own scheme: read it, never follow it.
  const code = new URL(location, AUTH + "/").searchParams.get("code");
  if (!code) {
    const path = location.split("?")[0];
    if (/^\/?mf/.test(path)) throw new Error("this account asks for a second factor (MFA), which this script does not handle yet");
    throw new Error(`redirect: no authorization code (went to ${path})`);
  }
  return exchangeCode(code, verifier);
}

// Puts the token into D1 through wrangler, from a file that is deleted right
// after, so it never shows in the shell history or the process list.
function storeInD1(refreshToken, remote) {
  const dir = mkdtempSync(join(tmpdir(), "panasonic-"));
  const file = join(dir, "token.sql");
  const q = (s) => `'${s.replaceAll("'", "''")}'`;
  writeFileSync(
    file,
    [
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);",
      "DELETE FROM meta WHERE key IN ('auth', 'access_token', 'client_id', 'token_expires', 'backoff_until', 'backoff_s', 'lock');",
      `INSERT INTO meta (key, value) VALUES ('refresh_token', ${q(refreshToken)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    ].join("\n"),
    { mode: 0o600 },
  );
  try {
    const res = spawnSync("node", ["scripts/wrangler.mjs", "d1", "execute", "DB", remote ? "--remote" : "--local", "--yes", "--file", file], { stdio: ["ignore", "ignore", "inherit"] });
    if (res.status !== 0) throw new Error("wrangler could not write to D1 (see above)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (!process.stdin.isTTY) {
  console.error("Run this in a terminal: it has to ask for the password.");
  process.exit(2);
}
console.log(`Panasonic login. The refresh token goes to ${target === "file" ? TOKEN_FILE : `the ${target} D1 database`}.`);
const username = await ask("Panasonic ID (e-mail): ");
const password = await ask("Password: ", true);
try {
  const tokens = await login(username, password);
  if (!tokens.refreshToken) throw new Error("Panasonic gave no refresh token");
  if (target === "file") {
    writeFileSync(TOKEN_FILE, JSON.stringify({ refreshToken: tokens.refreshToken }), { mode: 0o600 });
    chmodSync(TOKEN_FILE, 0o600);
  } else storeInD1(tokens.refreshToken, target === "remote");
  console.log("Logged in. The token is stored; nothing else was kept.");
} catch (e) {
  console.error(`Login failed: ${e.message}`);
  process.exit(1);
}
