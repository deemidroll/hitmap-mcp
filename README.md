# Hitmap MCP

Connect your [Hitmap](https://hitmap.io) data to an MCP-capable AI (Claude Desktop, Claude Code, …)
and let it help you plan trips — read your trips, plans, flights, tracks and places, and
add/remove/change places to visit.

> **Privacy:** the read tools send your Hitmap data (trips, flights, places, tracks = location
> history) to whatever LLM provider your MCP client uses.

## 1. Get your token

Sign in at **https://hitmap.io/mcp** and press **Generate MCP token**.

It's a narrowed, 90-day `mcp`-scoped token: it can read/write your synced state
(places/trips/flights) and read your days, but **cannot** send Tesla commands, manage friends, read
your live location, or touch OAuth connections — so even a leaked config can't take over your account.

## 2. Install

### Claude Desktop (one-click)

1. Download **[`hitmap.mcpb`](https://github.com/hitmap-io/hitmap-mcp/releases/latest/download/hitmap.mcpb)**
   (from the [latest release](https://github.com/hitmap-io/hitmap-mcp/releases/latest)).
2. Double-click it — or **Claude Desktop → Settings → Extensions → Install from file**.
3. Paste your token into the **Hitmap MCP token** field and enable it.

No Node, no `npm install`, no JSON editing — the bundle ships its own dependencies, and the token is
stored in your OS keychain (not a plaintext config file).

### Claude Code / other clients (manual stdio)

```sh
git clone https://github.com/hitmap-io/hitmap-mcp.git
cd hitmap-mcp
npm ci
```

Then register it (Claude Code: `claude mcp add`, or add to `.mcp.json` / your client's config):

```json
{
  "mcpServers": {
    "hitmap": {
      "type": "stdio",
      "command": "node",
      "args": ["/ABSOLUTE/PATH/hitmap-mcp/index.mjs"],
      "env": {
        "HITMAP_TOKEN": "<token from hitmap.io/mcp>",
        "HITMAP_API": "https://api.hitmap.io",
        "TESLAMATE_DB_URL": "postgres://user:pass@host:5432/teslamate",
        "NREL_API_KEY": "<optional NREL AFDC key>",
        "OCM_API_KEY": "<optional Open Charge Map key>"
      }
    }
  }
}
```

- `HITMAP_API` — `https://api.hitmap.io` (prod) or `https://api.hitmap.dmdrll.com` (staging).
- `TESLAMATE_DB_URL` — optional; a self-hosted [TeslaMate](https://github.com/teslamate-org/teslamate)
  Postgres URL reachable from this machine (e.g. over Tailscale). Powers `get_car_state` and the live
  defaults of `plan_charging_stops`. Standard `PG*` env vars work too if this is unset.
- `NREL_API_KEY` — optional; improves US charger coverage. Defaults to a rate-limited `DEMO_KEY`.
- `OCM_API_KEY` — optional; richer charger data via Open Charge Map.

## Tools

**Read:** `hitmap_overview`, `list_trips`, `list_plans`, `list_flights`, `list_places`,
`list_days`, `get_day_track`.
**Plan (write):** `add_place`, `remove_place`, `update_place` — read-modify-write of your synced
state with a 409-stale retry. Places sync to the Hitmap backend; the iOS app picks them up on the
next sync. `plan_route` builds an optimized driving route through your places (distance / drive
time / ETA via OSRM).

**Car & location:**
- `get_car_state()` — your car's live **battery %**, **rated / estimated range (km)**, whether it's
  **charging**, and its current **GPS location** + odometer, read directly from a self-hosted
  **TeslaMate** Postgres (`TESLAMATE_DB_URL`). This is the same data source the app's Tesla positions
  feed comes from; if TeslaMate isn't configured, the app can still read live state via the Tesla
  Fleet API. This is the natural starting point/charge for route + charging-stop planning.
- `get_user_location()` — your latest known location: your live phone point (Hitmap `/v1/live`) or,
  as a fallback, the car's GPS.

**Charging (public data, no token needed):**
- `find_chargers(lat, lon, radiusKm?, dcOnly?, minPowerKw?, operator?, includeNrel?, maxResults?)` —
  EV charging stations near a point across **many networks** (Tesla, Electrify America, EVgo,
  ChargePoint, Rivian, CCS/NACS…). Merges keyless OpenStreetMap/Overpass (or **Open Charge Map** with
  `OCM_API_KEY`) with **NREL AFDC** for US coverage (`NREL_API_KEY`). Returns operator/network,
  connector types, power (kW) and coords.
- `find_superchargers(lat, lon, radiusKm?, openOnly?, magicDockOnly?, maxResults?)` — Tesla
  Superchargers worldwide via [supercharge.info](https://supercharge.info): stall count, power,
  build status, and whether the site is open to non-Tesla EVs (Magic Dock / NACS).
- `plan_charging_stops(toLat, toLon, fromLat?, fromLon?, socPercent?, ratedRangeKm?, reservePercent?,
  chargeToPercent?, minPowerKw?, detourKm?)` — the trip-planning brain: routes to a destination
  (OSRM) and inserts **multi-network DC-fast charging stops** wherever range would drop below the
  reserve, returning the ordered stops (network, power, projected arrival SOC). `from`, `socPercent`
  and `ratedRangeKm` default to the car's **live TeslaMate state** when not given.

## Build the bundle (maintainers)

```sh
./pack.sh      # npm ci + `mcpb validate` + `mcpb pack` → hitmap.mcpb
```

Or just push a `vX.Y.Z` tag — GitHub Actions builds `hitmap.mcpb` and attaches it to the release.
Bump `version` in `manifest.json` and `package.json` on each release.

## License

[MIT](./LICENSE)
