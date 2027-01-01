# Comfort Cloud browser

A small, self-hosted history for a Panasonic Aquarea heat pump. A Cloudflare Worker reads the unit through Panasonic's Comfort Cloud every 5 minutes, keeps the readings in a D1 database and serves a few static pages: what the unit is doing now, a chart of each day and monthly totals of the energy it used, split into heating and hot water and by tariff zone.

It is a sibling of [deyecloud-browser](https://github.com/crustovsky/deyecloud-browser) (inverter) and [goe-browser](https://github.com/crustovsky/goe-browser) (car charger): same layout, same build, same Access gate, same D1 and cron pattern.

![Live](docs/live.png)

## Read this first

- **Unofficial.** Panasonic has no public API for this. The Worker talks to the cloud the way the Comfort Cloud phone app does, worked out from [aioaquarea](https://github.com/wpatrik14/aioaquarea). Panasonic can change or close this at any time, and has before.
- **Your Panasonic password never leaves your computer.** A script you run by hand logs in once and stores a refresh token in the Worker's database. When Panasonic stops accepting that token, the pages say so and keep showing the stored readings until you log in again.
- **Energy is the unit's own estimate**, not a meter reading.
- **It reads, and changes only what you change.** The Worker polls the unit and never touches a setting on its own. The Live page can change a few of them (targets, mode, quiet, powerful, forced hot water); nothing else is ever written.
- Needs the unit registered in the **Panasonic Comfort Cloud** app (network adapter CZ-TAW1 or built in).

## What you get

- **Live**: heating, hot water, defrost, idle, off or fault; zone and tank temperatures against their setpoints; the outdoor temperature; today's energy; quiet, powerful and preset settings.
- **Day**: the temperatures of one day with what the unit was doing behind them, and the energy of every hour.
- **Totals**: energy per month and for the last 30 days, heating and hot water apart, the share used in off-peak hours, the mean outdoor temperature. A month opens as its own summary, day by day.
- **Cost**, if you enter your prices: what the energy would have cost taken from the grid at each hour's price.
- Private by default: only visitors authenticated by [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) see anything.
- Light and dark mode, works on a phone.
- Fits in the free tiers of Workers and D1: about 320 calls to Panasonic and 300 D1 rows a day.

<details>
<summary>More screenshots</summary>

![Day](docs/day.png)

![Totals](docs/totals.png)

![Live, dark mode](docs/live-dark.png)

</details>

## Deploy

Needs Node.js 22.23 or newer (`.nvmrc` names a version that works).

```sh
git clone https://github.com/crustovsky/comfortcloud-browser && cd comfortcloud-browser
npm install
npx wrangler login
cp wrangler.jsonc wrangler.local.jsonc              # your copy, ignored by git: database id, title, domain, prices
npx wrangler d1 create comfortcloud-browser         # paste the database_id into wrangler.local.jsonc
npm run deploy
npm run login -- --remote                           # asks for your Panasonic ID and password, stores the token in D1
```

Then turn Access on: **Workers & Pages → comfortcloud-browser → Access → Protect this Worker behind Access → All traffic**, choose who may sign in, **Apply Access**. Until you do, the Worker only shows a "This dashboard is private" page. The first reading arrives within 5 minutes of the login.

`npm run login` must run in a real terminal. It does not echo, store or print the password, and it never prints the token: with `--remote` the token goes straight into the Worker's D1 database through wrangler. Panasonic sends an e-mail about every login. Accounts with two-factor authentication are not supported yet.

## Configuration

| Variable           | Default         | Meaning |
| ------------------ | --------------- | ------- |
| `ALLOW_PUBLIC`     | `false`         | `true` serves visitors without Cloudflare Access. |
| `SITE_TITLE`       | (empty)         | Name in the top bar. Empty uses the unit's name from the Panasonic app. |
| `DEVICE_NAME`      | (empty)         | Name of the unit in the Panasonic app. Empty takes the first heat pump of the account. |
| `APP_VERSIONS`     | `5.1.0,4.4.0`   | Versions of the phone app to announce, in order of preference. Panasonic refuses retired ones; the Worker tries the next and remembers what worked. `npm run probe -- version 5.2.0` tests one without logging in. |
| `TIMEZONE`         | `Europe/Warsaw` | IANA timezone. Day boundaries and tariff zones follow it. |
| `OFFPEAK_HOURS`    | `22-6,13-15`    | Cheap tariff hours in local time, `start-end` ranges separated by commas. Empty means a flat tariff. |
| `OFFPEAK_WEEKDAYS` | (empty)         | Days that are off-peak all day, e.g. `sat,sun`. |
| `OFFPEAK_DATES`    | (empty)         | Dates that are off-peak all day, `YYYY-MM-DD` separated by commas. |
| `TARIFF`           | (empty)         | Prices as JSON, the same block as in [goe-browser](https://github.com/crustovsky/goe-browser#prices-and-cost) and deyecloud-browser. Empty shows no cost anywhere. |
| `BATTERY_EFFICIENCY` | `0.9`         | With the `DEYE` binding: kWh that come out of the house battery per kWh put in. |

There are no secrets to set. After changing `OFFPEAK_HOURS`, `OFFPEAK_WEEKDAYS`, `OFFPEAK_DATES` or `TIMEZONE`, recompute the stored days with `POST /api/rollup?from=2026-01-01&to=2026-12-31`.

**Cost** without an inverter is the energy of each hour at that hour's price, as if all of it came from the grid.

**Where the energy came from**: with a deployed [deyecloud-browser](https://github.com/crustovsky/deyecloud-browser) in the same account (the `DEYE` service binding in `wrangler.jsonc`; remove the block if you do not run it), each hour's energy is split into grid, house battery and panels. The unit reports energy per hour, not its power, so it gets the same mix as the whole house had in that hour: of each 5 minute reading's load, the grid's part first, then the battery's, the rest from the panels. Cost is then the grid part at that hour's price plus what the grid energy cost that had been stored in the battery (the grid's share of what the battery charged in the 24 hours before, divided by `BATTERY_EFFICIENCY`, the rule goe-browser uses); energy from the panels counts as free. With a car charger on the same house, goe-browser gives the car the grid's part first, so in an hour with both the two can claim a little of the same grid energy.

### Checking what your unit reports

```sh
npm run login          # token into .panasonic.json, ignored by git
npm run probe          # devices, status, today's energy, with ids and names hidden
```

Each place a token lives (`.panasonic.json`, the local database, the deployed database) needs its own login, because Panasonic may replace a refresh token every time it is used.

## How it works

```
Panasonic Comfort Cloud  <--  Worker (cron every 5 minutes)  -->  D1 (samples, hourly, daily, meta)
                                       |
                    static Astro pages + /api/* on one hostname, behind Access
```

**Polling.** Every 5 minutes the Worker asks for the unit's status, read from the unit itself (`deviceDirect=1`), falling back to the cloud's last copy when the unit does not answer. Once per clock hour it reads the hourly energy of today, which overwrites the still growing current hour, and after midnight yesterday's once more. Each run makes one attempt. On 429 or 5xx the Worker pauses, from 5 minutes doubling up to an hour, honouring `Retry-After`: users of other clients were locked out for hours after hammering a failing cloud.

**Tokens.** The login gives a refresh token. The Worker trades it for an access token when the old one is about to run out, saves a replaced refresh token at once, and fetches the client id the API wants after every renewal. Only one poll runs at a time, so two can never renew together. If Panasonic refuses the refresh token, polling stops until `npm run login -- --remote` is run again. If Panasonic asks for new terms to be accepted, that has to be done in the phone app; the Worker looks again once an hour.

**State.** The status has no single "what are you doing" field. The pages derive it: a fault first, then off (no zone and no tank switched on), defrost, hot water (the unit works for the tank), heating or cooling (it works for the zones), otherwise idle.

**Energy.** Panasonic reports kWh per local clock hour for heating, cooling and hot water, with the mean outdoor temperature. Days are sums of those hours, split into the tariff's peak and off-peak hours. Hours before the first poll are not fetched.

**API** (same origin, behind Access): `GET /api/config`, `GET /api/status`, `GET /api/latest`, `GET /api/day?date=YYYY-MM-DD`, `GET /api/daily?from=&to=`, `GET /api/monthly`, `POST /api/poll` (at most once a minute), `POST /api/rollup?from=&to=`, `POST /api/set`.

**Settings**: the Live page can change the target of each zone (a temperature, or the shift of the heating curve), the hot water target, the mode (heat, cool, auto), quiet, powerful and forced hot water. `POST /api/set` takes one setting per request, such as `{ "quiet": 2 }` (keys `zone1`, `zone2`, `tank`, `mode`, `quiet`, `powerful`, `force_dhw`), checks it against the ranges the unit reported, sends it once and reads the unit again 8 seconds later, because the unit needs a moment to report a change. On the page, presses on − and + add up and go out as one change a second after the last press, and the value sent stays on screen until a reading agrees with it. Turning the unit, a zone or the tank on or off and the eco and comfort presets are not offered.

Other Workers in the account reach the read-only part over a service binding with `entrypoint = "Internal"`, which serves `GET /api/*` without the Access gate.

**Storage.** Four D1 tables: `samples` (one status read: mode, direction, defrost, outdoor, zone and tank temperatures and setpoints, settings, fault), `hourly` (kWh per local hour), `daily` (per local day, with the zone split), `meta` (latest status, tokens, last run, counters). `GET /api/status` never returns the tokens or the unit's id.

## Local development

```sh
npm install
npm run demo        # a made up heat pump in the local database
npm run dev         # builds the site, then wrangler dev with a local D1, at http://localhost:8787
```

With `npm run login -- --local` instead of the demo, Read now on the Live page polls the real unit into the local database.

`npm test` runs unit tests for the request signing, the state logic, the zone split, cost and day boundaries. `npm run check` type-checks the site and the Worker.

```
worker/      Cloudflare Worker: Access gate, cron, Panasonic client, poll, rollup, JSON API
site/        Astro pages and client-side chart code (uPlot and a small SVG bar chart)
test/        vitest unit tests
scripts/     login.mjs, the one-time login; probe.mjs, a raw dump of what the cloud says; demo.mjs, made up data
docs/        screenshots, taken from the demo data
```

## Limits

- The cloud has no COP, heat output, live electrical power, flow or return temperatures, flow rate or compressor frequency. Temperatures come in whole degrees.
- The adapter records no energy while it has no internet connection, and those hours cannot be fetched later.
- A status is a snapshot every 5 minutes: a short defrost or a quick burst of heating can fall between two of them.
- What "heating now" looks like in the status was worked out from another client's code and one idle unit. Run the probe while your unit is working and compare.

## License

[MIT](LICENSE). The Panasonic client follows [wpatrik14/aioaquarea](https://github.com/wpatrik14/aioaquarea) (MIT).
