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
        "HITMAP_API": "https://api.hitmap.io"
      }
    }
  }
}
```

- `HITMAP_API` — `https://api.hitmap.io` (prod) or `https://api.hitmap.dmdrll.com` (staging).

## Tools

**Read:** `hitmap_overview`, `list_trips`, `list_plans`, `list_flights`, `list_places`,
`list_days`, `get_day_track`.
**Plan (write):** `add_place`, `remove_place`, `update_place` — read-modify-write of your synced
state with a 409-stale retry. Places sync to the Hitmap backend; the iOS app picks them up on the
next sync. `plan_route` builds an optimized driving route through your places (distance / drive
time / ETA via OSRM).

**Charging (public data, no token needed):**
- `find_chargers(lat, lon, radiusKm?, dcOnly?, minPowerKw?, operator?, maxResults?)` — EV charging
  stations near a point across **every** network (Tesla, Rivian, CCS/NACS…). Keyless via
  OpenStreetMap/Overpass. Set **`OCM_API_KEY`** (free key from
  [openchargemap.org](https://openchargemap.org/site/develop/api)) to use Open Charge Map instead
  for richer operator/power/cost/status data.
- `find_superchargers(lat, lon, radiusKm?, openOnly?, magicDockOnly?, maxResults?)` — Tesla
  Superchargers worldwide via [supercharge.info](https://supercharge.info): stall count, power,
  build status, and whether the site is open to non-Tesla EVs (Magic Dock / NACS).

## Build the bundle (maintainers)

```sh
./pack.sh      # npm ci + `mcpb validate` + `mcpb pack` → hitmap.mcpb
```

Or just push a `vX.Y.Z` tag — GitHub Actions builds `hitmap.mcpb` and attaches it to the release.
Bump `version` in `manifest.json` and `package.json` on each release.

## License

[MIT](./LICENSE)
