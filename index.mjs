#!/usr/bin/env node
// Hitmap MCP server — exposes the signed-in user's Hitmap data to any MCP-capable LLM and lets it
// plan trips (read trips/plans/flights/tracks/places; add/remove/change places).
//
// Config (stdio):
//   HITMAP_TOKEN  a narrowed `mcp`-scoped token (POST /v1/mcp-token with a full session). It only
//                 reaches state read/write + day reads — NOT Tesla, friends, live location or OAuth —
//                 so a leaked MCP client config can't take over the account. A full session token
//                 also works but is discouraged (full authority, ~1y, non-revocable).
//   HITMAP_API    base API url (default https://api.hitmap.io; staging: https://api.hitmap.dmdrll.com)
//   TESLAMATE_DB_URL  (optional) Postgres URL of a self-hosted TeslaMate, reachable from this host
//                 (e.g. over Tailscale): postgres://user:pass@host:5432/teslamate . Powers get_car_state
//                 (live SOC / rated range / car location). Standard PG* env vars work too if unset.
//   OCM_API_KEY   (optional) Open Charge Map key — richer charger data than the keyless OSM fallback.
//   NREL_API_KEY  (optional) NREL AFDC key for US charger coverage (Electrify America / EVgo / ChargePoint /
//                 Tesla). Defaults to DEMO_KEY (rate-limited); free key at https://developer.nrel.gov/signup/
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import pg from "pg";

const API = (process.env.HITMAP_API || "https://api.hitmap.io").replace(/\/$/, "");
const TOKEN = process.env.HITMAP_TOKEN || "";
if (!TOKEN) { console.error("[hitmap-mcp] HITMAP_TOKEN env is required (the app's session token)"); process.exit(1); }

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; e.body = parsed; throw e; }
  return parsed;
}

async function getState() {
  const r = await api("/v1/state");
  return { data: r?.data ?? {}, version: r?.version ?? 0 };
}

// Read-modify-write of the synced state blob, with one retry on a 409 stale-version conflict.
async function mutateState(mutator) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, version } = await getState();
    const next = mutator(structuredClone(data || {}));
    try {
      const r = await api("/v1/state", { method: "PUT", body: { data: next, version } });
      return { version: r?.version };
    } catch (e) {
      if (e.status === 409 && attempt === 0) continue;   // someone else wrote — re-read & retry
      throw e;
    }
  }
  throw new Error("state write failed after retry");
}

const ok = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });

// Great-circle metres + a nearest-neighbour visiting order (Tesla-style: avoids backtracking).
function haversineM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function optimizeOrder(places, start) {
  if (places.length <= 2) return places.slice();
  const remaining = places.slice(), out = [];
  let cur = start || places[0];
  while (remaining.length) {
    let bi = 0, bd = Infinity;
    remaining.forEach((p, i) => { const d = haversineM(cur, p); if (d < bd) { bd = d; bi = i; } });
    cur = remaining[bi]; out.push(cur); remaining.splice(bi, 1);
  }
  return out;
}

const server = new McpServer({ name: "hitmap", version: "0.1.0" });

// ── Reads ──────────────────────────────────────────────────────────────────
server.tool("hitmap_overview", "Identity + counts of the user's Hitmap data (trips, plans, flights, places, tracks).",
  {}, async () => {
    const { data } = await getState();
    const trips = data.trips || [];
    return ok({
      username: data.username, name: data.name,
      trips: trips.filter((t) => t.isPlan !== true).length,
      plans: trips.filter((t) => t.isPlan === true).length,
      flights: (data.flights || []).length,
      places: (data.places || []).length,
      tracks: (data.tracks || []).length,
      visitedParks: (data.visitedParks || []).length,
      visitedRegions: (data.visitedRegions || []).length,
    });
  });

server.tool("list_trips", "Past/ongoing trips (name, dates, flights, overnights, distance).",
  {}, async () => ok((await getState()).data.trips?.filter((t) => t.isPlan !== true) || []));

server.tool("list_plans", "Future trip plans.",
  {}, async () => ok((await getState()).data.trips?.filter((t) => t.isPlan === true) || []));

server.tool("list_flights", "All flights (from/to airports, date).",
  {}, async () => ok((await getState()).data.flights || []));

server.tool("list_places", "Places to visit (the wishlist).",
  {}, async () => ok((await getState()).data.places || []));

server.tool("list_days", "Days that have a recorded/processed track.",
  {}, async () => ok(await api("/v1/days")));

server.tool("get_day_track", "Processed track + name for one day.",
  { day: z.string().describe("yyyy-MM-dd") },
  async ({ day }) => ok(await api(`/v1/days/${encodeURIComponent(day)}`)));

server.tool("plan_route",
  "Build an optimized driving route through places-to-visit and return distance, drive time, stop time (sum of each place's timeToSpendMin) and a projected finish time (ETA). Optionally limit to one day (dayKey) and/or start from a coordinate.",
  { dayKey: z.string().optional().describe("yyyy-MM-dd — limit to that day's places"),
    fromLat: z.number().optional().describe("start latitude (e.g. current location)"),
    fromLon: z.number().optional().describe("start longitude"),
    startTime: z.string().optional().describe("ISO8601 start; default now") },
  async ({ dayKey, fromLat, fromLon, startTime }) => {
    const { data } = await getState();
    let places = (data.places || []).filter((p) => (p.status ?? "planned") !== "visited"
      && typeof p.lat === "number" && typeof p.lon === "number");
    if (dayKey) places = places.filter((p) => p.dayKey === dayKey);
    if (places.length < 1) return ok({ error: "no places to route" });
    const start = (typeof fromLat === "number" && typeof fromLon === "number") ? { lat: fromLat, lon: fromLon } : null;
    const ordered = optimizeOrder(places, start);
    const pts = start ? [start, ...ordered] : ordered;
    if (pts.length < 2) return ok({ error: "need ≥2 points — add a start coordinate or another place" });
    let distanceM = null, durationS = null;
    try {
      const coords = pts.map((p) => `${p.lon},${p.lat}`).join(";");
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=false`);
      const route = (await r.json())?.routes?.[0];
      if (route) { distanceM = route.distance; durationS = route.duration; }
    } catch { /* routing unavailable → return order + stop time only */ }
    const stopMin = ordered.reduce((s, p) => s + (p.timeToSpendMin || 0), 0);
    const base = startTime ? new Date(startTime) : new Date();
    const eta = durationS != null ? new Date(base.getTime() + (durationS + stopMin * 60) * 1000).toISOString() : null;
    return ok({
      order: ordered.map((p) => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, timeToSpendMin: p.timeToSpendMin || 0 })),
      distanceKm: distanceM != null ? +(distanceM / 1000).toFixed(1) : null,
      driveMinutes: durationS != null ? Math.round(durationS / 60) : null,
      stopMinutes: stopMin,
      eta,
      note: distanceM == null ? "OSRM routing unavailable; order is nearest-neighbour, distances/ETA omitted" : undefined,
    });
  });

// ── Car state (self-hosted TeslaMate Postgres; mirrors how the TeslaMate MCP reads it) ───────
// The `mcp`-scoped Hitmap token deliberately can't reach the app's Tesla endpoints, so we read the
// car directly from TeslaMate — the same source the app's positions feed comes from. Latest SOC,
// rated/estimated/ideal range and last GPS come from the newest `positions` row; if a charge session
// is newer (car parked & charging updates `charges`, not `positions`) we prefer that reading.
const TESLAMATE_DB_URL = process.env.TESLAMATE_DB_URL || "";
const teslamateConfigured = !!(TESLAMATE_DB_URL || process.env.PGHOST || process.env.PGDATABASE);

async function teslamateQuery(text, params = []) {
  const client = new pg.Client(TESLAMATE_DB_URL ? { connectionString: TESLAMATE_DB_URL } : {});
  try { await client.connect(); return (await client.query(text, params)).rows; }
  finally { try { await client.end(); } catch { /* ignore */ } }
}

async function getCarState() {
  // Newest position per car (positions carries SOC + range + GPS while the car is awake/driving).
  const positions = await teslamateQuery(`
    SELECT c.id AS car_id, c.name, c.model,
           p.date, p.latitude, p.longitude, p.odometer, p.speed,
           p.battery_level, p.usable_battery_level,
           p.rated_battery_range_km, p.est_battery_range_km, p.ideal_battery_range_km
      FROM cars c
      LEFT JOIN LATERAL (SELECT * FROM positions WHERE car_id = c.id ORDER BY date DESC LIMIT 1) p ON TRUE
     ORDER BY p.date DESC NULLS LAST`);
  // Any in-progress charge session (end_date NULL) with its latest reading — newer & authoritative for SOC.
  let charging = [];
  try {
    charging = await teslamateQuery(`
      SELECT cp.car_id, cp.start_date, cp.charge_energy_added,
             ch.date, ch.battery_level, ch.usable_battery_level,
             ch.rated_battery_range_km, ch.est_battery_range_km, ch.ideal_battery_range_km, ch.charger_power
        FROM charging_processes cp
        LEFT JOIN LATERAL (SELECT * FROM charges WHERE charging_process_id = cp.id ORDER BY date DESC LIMIT 1) ch ON TRUE
       WHERE cp.end_date IS NULL`);
  } catch { /* older TeslaMate schemas — positions alone are fine */ }

  return positions.map((p) => {
    const c = charging.find((x) => x.car_id === p.car_id);
    // Prefer the charge reading when it is newer than the last position.
    const useCharge = c && p.date && c.date && new Date(c.date) > new Date(p.date);
    const src = useCharge ? c : p;
    const soc = src.usable_battery_level ?? src.battery_level ?? null;
    const ratedKm = src.rated_battery_range_km != null ? +(+src.rated_battery_range_km).toFixed(1) : null;
    const estKm = src.est_battery_range_km != null ? +(+src.est_battery_range_km).toFixed(1) : null;
    const idealKm = src.ideal_battery_range_km != null ? +(+src.ideal_battery_range_km).toFixed(1) : null;
    // Range at 100% pack ≈ rated range / current SOC (used to size charge targets in trip planning).
    const fullPackRangeKm = ratedKm != null && soc ? +(ratedKm / (soc / 100)).toFixed(1) : null;
    return {
      car: p.name, model: p.model,
      batteryPercent: soc,
      ratedRangeKm: ratedKm, estRangeKm: estKm, idealRangeKm: idealKm, fullPackRangeKm,
      charging: !!useCharge || !!c,
      chargerPowerKw: c?.charger_power ?? undefined,
      lat: p.latitude != null ? +p.latitude : null,
      lon: p.longitude != null ? +p.longitude : null,
      odometerKm: p.odometer != null ? +(+p.odometer).toFixed(1) : null,
      speedKmh: p.speed ?? undefined,
      asOf: (useCharge ? c.date : p.date) || null,
    };
  });
}

server.tool("get_car_state",
  "The car's live state from TeslaMate: battery %, rated/estimated range (km), whether it's charging, and its current GPS location + odometer. Use this as the starting point/charge for route + charging-stop planning. Needs TESLAMATE_DB_URL configured.",
  {}, async () => {
    if (!teslamateConfigured)
      return ok({ error: "TeslaMate not configured",
        note: "Set TESLAMATE_DB_URL (or PG* env) to a reachable TeslaMate Postgres. Without it, live car state is unavailable here — the app itself can read it via the Tesla Fleet API (/v1/tesla/route drive_state)." });
    try {
      const cars = await getCarState();
      return ok(cars.length === 1 ? cars[0] : { cars });
    } catch (e) {
      return ok({ error: String(e.message || e), source: "teslamate",
        note: "Could not reach TeslaMate Postgres. Check TESLAMATE_DB_URL / network (Tailscale)." });
    }
  });

// ── User location (own live point, via the Hitmap backend) ───────────────────
// The app pushes the signed-in user's live location to PUT /v1/live; GET /v1/live returns the
// caller's OWN latest point (needs backend deploy of that endpoint). Falls back to the car's GPS.
async function getUserLocation() {
  try {
    const r = await api("/v1/live");
    if (r && r.live && typeof r.live.lat === "number") {
      return { lat: r.live.lat, lon: r.live.lon, at: r.live.at, source: "live" };
    }
  } catch { /* endpoint may be unavailable on this API build — fall through to the car */ }
  if (teslamateConfigured) {
    try {
      const cars = await getCarState();
      const c = cars.find((x) => x.lat != null);
      if (c) return { lat: c.lat, lon: c.lon, at: c.asOf, source: "car", note: "no live phone point; using car GPS" };
    } catch { /* ignore */ }
  }
  return null;
}

server.tool("get_user_location",
  "The user's latest known location — their live phone point (Hitmap /v1/live), or the car's GPS as a fallback. Use it as the 'from' when planning a route or charging stops if none is given.",
  {}, async () => {
    const loc = await getUserLocation();
    return ok(loc ?? { error: "no known location",
      note: "No live point (turn on Share live location, or deploy the /v1/live GET endpoint) and no TeslaMate car GPS available." });
  });

// ── Charging (public data; no Hitmap token needed) ──────────────────────────
// Keyless by default via OpenStreetMap/Overpass (global, every network). Set OCM_API_KEY to use
// Open Charge Map instead — richer operator/power/cost/status data (free key at openchargemap.org).
const OCM_KEY = process.env.OCM_API_KEY || "";
const UA = "hitmap-mcp (+https://hitmap.io)";

// DC-fast connector hints, matched against OSM socket:* keys and OCM/plain connector titles.
const DC_HINTS = ["ccs", "combo", "chademo", "nacs", "tesla_supercharger", "supercharger", "type2_combo"];
const isDcName = (s) => { const l = String(s || "").toLowerCase(); return DC_HINTS.some((h) => l.includes(h)); };

async function findChargersOSM(lat, lon, radiusKm) {
  const q = `[out:json][timeout:25];nwr["amenity"="charging_station"](around:${Math.round(radiusKm * 1000)},${lat},${lon});out center tags;`;
  const r = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA },
    body: "data=" + encodeURIComponent(q),
  });
  if (!r.ok) throw new Error(`Overpass HTTP ${r.status}`);
  const els = (await r.json()).elements || [];
  return els.map((el) => {
    const t = el.tags || {};
    const plat = el.lat ?? el.center?.lat, plon = el.lon ?? el.center?.lon;
    const connectors = Object.entries(t)
      .filter(([k, v]) => k.startsWith("socket:") && !k.includes(":output") && v !== "no")
      .map(([k, v]) => ({ type: k.slice(7), count: /^\d+$/.test(v) ? +v : undefined,
        powerKw: t[`${k}:output`] ? parseFloat(t[`${k}:output`]) : undefined }));
    const maxPow = parseFloat(t["charging_station:output"] || t.maxpower || "") || undefined;
    return {
      name: t.name || t.operator || t.brand || "Charging station",
      operator: t.operator || t.brand || t.network || null,
      lat: plat, lon: plon,
      distanceKm: +(haversineM({ lat, lon }, { lat: plat, lon: plon }) / 1000).toFixed(2),
      capacity: t.capacity ? +t.capacity : undefined,
      connectors: connectors.length ? connectors : undefined,
      maxPowerKw: maxPow,
      dcFast: connectors.some((c) => isDcName(c.type)) || (maxPow != null && maxPow >= 43),
      access: t.access, fee: t.fee, source: "osm",
    };
  }).filter((c) => typeof c.lat === "number");
}

async function findChargersOCM(lat, lon, radiusKm, maxResults) {
  const u = new URL("https://api.openchargemap.io/v3/poi/");
  u.search = new URLSearchParams({ output: "json", latitude: lat, longitude: lon,
    distance: radiusKm, distanceunit: "KM", maxresults: maxResults, compact: "true", verbose: "false",
    key: OCM_KEY }).toString();
  const r = await fetch(u, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`OCM HTTP ${r.status}`);
  const pois = await r.json();
  return (Array.isArray(pois) ? pois : []).map((p) => {
    const ai = p.AddressInfo || {};
    const connectors = (p.Connections || []).map((c) => ({
      type: c.ConnectionType?.Title, count: c.Quantity || undefined,
      powerKw: c.PowerKW || undefined, level: c.Level?.Title }));
    return {
      name: ai.Title, operator: p.OperatorInfo?.Title || null,
      lat: ai.Latitude, lon: ai.Longitude,
      distanceKm: ai.Distance != null ? +ai.Distance.toFixed(2)
        : +(haversineM({ lat, lon }, { lat: ai.Latitude, lon: ai.Longitude }) / 1000).toFixed(2),
      connectors: connectors.length ? connectors : undefined,
      maxPowerKw: connectors.reduce((m, c) => Math.max(m, c.powerKw || 0), 0) || undefined,
      dcFast: connectors.some((c) => (c.level ? /dc/i.test(c.level) : isDcName(c.type))),
      cost: p.UsageCost || undefined, status: p.StatusType?.Title, source: "ocm",
    };
  });
}

// NREL Alternative Fuel Stations (US only, excellent network coverage: Tesla, Electrify America, EVgo,
// ChargePoint, Rivian…). DEMO_KEY works but is rate-limited — set NREL_API_KEY for real use.
const NREL_KEY = process.env.NREL_API_KEY || "DEMO_KEY";
async function findChargersNREL(lat, lon, radiusKm, maxResults) {
  const u = new URL("https://developer.nrel.gov/api/alt-fuel-stations/v1/nearest.json");
  u.search = new URLSearchParams({ api_key: NREL_KEY, fuel_type: "ELEC",
    latitude: lat, longitude: lon, radius: (radiusKm * 0.621371).toFixed(1), // API wants miles
    limit: String(maxResults), status: "E" }).toString();
  const r = await fetch(u, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`NREL HTTP ${r.status}`);
  const stations = (await r.json())?.fuel_stations || [];
  return stations.map((s) => {
    const connectors = (s.ev_connector_types || []).map((t) => ({ type: t }));
    const dc = (s.ev_dc_fast_num || 0) > 0;
    return {
      name: s.station_name, operator: s.ev_network || null,
      lat: s.latitude, lon: s.longitude,
      distanceKm: s.distance != null ? +(s.distance * 1.60934).toFixed(2)
        : +(haversineM({ lat, lon }, { lat: s.latitude, lon: s.longitude }) / 1000).toFixed(2),
      connectors: connectors.length ? connectors : undefined,
      maxPowerKw: dc ? (s.ev_connector_types?.includes("TESLA") ? 250 : undefined) : undefined,
      dcFast: dc, level2Ports: s.ev_level2_evse_num || undefined, dcFastPorts: s.ev_dc_fast_num || undefined,
      access: s.access_code, cost: s.ev_pricing || undefined, source: "nrel",
    };
  });
}

// Merge charger lists from several sources, deduping stations within ~60 m of each other
// (keeping the one with the most detail), then sort by distance.
function mergeChargers(lists) {
  const out = [];
  for (const c of lists.flat()) {
    if (typeof c.lat !== "number" || typeof c.lon !== "number") continue;
    const near = out.find((e) => haversineM(e, c) < 60);
    if (!near) { out.push(c); continue; }
    // Prefer the record that knows power/connectors/operator.
    const score = (x) => (x.maxPowerKw ? 2 : 0) + (x.connectors ? 1 : 0) + (x.operator ? 1 : 0);
    if (score(c) > score(near)) Object.assign(near, c);
  }
  return out.sort((a, b) => a.distanceKm - b.distanceKm);
}

server.tool("find_chargers",
  "Find EV charging stations near a coordinate across MANY networks (Tesla, Electrify America, EVgo, ChargePoint, Rivian, CCS/NACS…). Merges keyless OpenStreetMap (or Open Charge Map if OCM_API_KEY set) with NREL AFDC for US coverage. Returns network/operator, connector types, power (kW) and coords.",
  { lat: z.number(), lon: z.number(),
    radiusKm: z.number().optional().describe("search radius in km (default 10)"),
    dcOnly: z.boolean().optional().describe("only DC-fast chargers"),
    minPowerKw: z.number().optional().describe("drop stations below this kW where power is known"),
    operator: z.string().optional().describe("case-insensitive substring on operator/network (e.g. 'tesla', 'rivian', 'electrify')"),
    includeNrel: z.boolean().optional().describe("also query NREL AFDC (US only); default true in the US"),
    maxResults: z.number().optional().describe("default 15") },
  async ({ lat, lon, radiusKm = 10, dcOnly, minPowerKw, operator, includeNrel, maxResults = 15 }) => {
    const want = Math.max(maxResults * 3, 30);
    const sources = [];
    const primary = (OCM_KEY
      ? findChargersOCM(lat, lon, radiusKm, want)
      : findChargersOSM(lat, lon, radiusKm)).catch((e) => ({ __err: `${OCM_KEY ? "ocm" : "osm"}: ${e.message || e}` }));
    sources.push(primary);
    // NREL is US-only — include it there by default (bounding box covers CONUS/AK/HI).
    const inUS = lat > 17 && lat < 72 && lon > -180 && lon < -64;
    if (includeNrel ?? inUS) sources.push(findChargersNREL(lat, lon, radiusKm, want).catch((e) => ({ __err: `nrel: ${e.message || e}` })));
    const settled = await Promise.all(sources);
    const errors = settled.filter((s) => s && s.__err).map((s) => s.__err);
    let list = mergeChargers(settled.filter((s) => Array.isArray(s)));
    if (!list.length && errors.length) return ok({ error: errors.join("; ") });
    if (dcOnly) list = list.filter((c) => c.dcFast);
    if (operator) { const q = operator.toLowerCase(); list = list.filter((c) => (c.operator || "").toLowerCase().includes(q)); }
    if (minPowerKw != null) list = list.filter((c) => c.maxPowerKw == null || c.maxPowerKw >= minPowerKw);
    list = list.filter((c) => c.distanceKm <= radiusKm);
    return ok({ count: Math.min(list.length, maxResults),
      sources: [OCM_KEY ? "ocm" : "osm", ...((includeNrel ?? inUS) ? ["nrel"] : [])],
      warnings: errors.length ? errors : undefined,
      chargers: list.slice(0, maxResults) });
  });

// Tesla Superchargers worldwide via supercharge.info — stall count, power, build status, and whether
// the site is open to non-Tesla EVs (Magic Dock / NACS partners). Site list cached per process.
let scSitesCache = null;
async function scSites() {
  if (scSitesCache) return scSitesCache;
  const r = await fetch("https://supercharge.info/service/supercharge/allSites", { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`supercharge.info HTTP ${r.status}`);
  scSitesCache = await r.json();
  return scSitesCache;
}

server.tool("find_superchargers",
  "Find Tesla Superchargers near a coordinate (worldwide, via supercharge.info): stall count, power, status, and Magic Dock / non-Tesla access.",
  { lat: z.number(), lon: z.number(),
    radiusKm: z.number().optional().describe("default 50"),
    openOnly: z.boolean().optional().describe("only status OPEN (default true)"),
    magicDockOnly: z.boolean().optional().describe("only sites open to non-Tesla EVs"),
    maxResults: z.number().optional().describe("default 15") },
  async ({ lat, lon, radiusKm = 50, openOnly = true, magicDockOnly, maxResults = 15 }) => {
    let sites;
    try { sites = await scSites(); } catch (e) { return ok({ error: String(e.message || e), source: "supercharge.info" }); }
    const out = sites
      .filter((s) => s.gps && (!openOnly || s.status === "OPEN") && (!magicDockOnly || s.otherEVs === true))
      .map((s) => ({
        name: s.name, status: s.status,
        lat: s.gps.latitude, lon: s.gps.longitude,
        distanceKm: +(haversineM({ lat, lon }, { lat: s.gps.latitude, lon: s.gps.longitude }) / 1000).toFixed(2),
        stalls: s.stallCount, powerKw: s.powerKilowatt || undefined,
        openToOtherEVs: s.otherEVs === true,
        address: [s.address?.street, s.address?.city, s.address?.state].filter(Boolean).join(", ") || undefined,
      }))
      .filter((s) => s.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);
    return ok({ count: Math.min(out.length, maxResults), source: "supercharge.info",
      superchargers: out.slice(0, maxResults) });
  });

// ── Route charging planner (the trip-planning brain) ─────────────────────────
// Merge every network's DC-fast chargers near a point (primary source + NREL + Superchargers).
async function dcChargersNear(lat, lon, radiusKm, minPowerKw) {
  const want = 40;
  const inUS = lat > 17 && lat < 72 && lon > -180 && lon < -64;
  const jobs = [
    (OCM_KEY ? findChargersOCM(lat, lon, radiusKm, want) : findChargersOSM(lat, lon, radiusKm)).catch(() => []),
    scSites().then((sites) => sites.filter((s) => s.gps && s.status === "OPEN").map((s) => ({
      name: s.name, operator: "Tesla Supercharger", lat: s.gps.latitude, lon: s.gps.longitude,
      distanceKm: +(haversineM({ lat, lon }, { lat: s.gps.latitude, lon: s.gps.longitude }) / 1000).toFixed(2),
      maxPowerKw: s.powerKilowatt || undefined, stalls: s.stallCount,
      openToOtherEVs: s.otherEVs === true, dcFast: true, source: "supercharge.info",
    }))).catch(() => []),
  ];
  if (inUS) jobs.push(findChargersNREL(lat, lon, radiusKm, want).catch(() => []));
  let list = mergeChargers(await Promise.all(jobs)).filter((c) => c.dcFast);
  if (minPowerKw != null) list = list.filter((c) => c.maxPowerKw == null || c.maxPowerKw >= minPowerKw);
  return list;
}

server.tool("plan_charging_stops",
  "Plan DC-fast charging stops along a drive. Given a destination and (optionally) the current charge, rated range and start — defaulting to the car's live TeslaMate state — it routes with OSRM, walks the polyline, and inserts multi-network fast-charger stops (Tesla/EA/EVgo/ChargePoint…) wherever range would drop below the reserve. Returns the ordered stops with network, power and the projected arrival SOC at each.",
  { toLat: z.number().describe("destination latitude"),
    toLon: z.number().describe("destination longitude"),
    fromLat: z.number().optional().describe("start latitude; default = car's current GPS"),
    fromLon: z.number().optional().describe("start longitude"),
    socPercent: z.number().optional().describe("current battery %; default = car's live SOC"),
    ratedRangeKm: z.number().optional().describe("range at current SOC; default = car's rated range"),
    reservePercent: z.number().optional().describe("arrive at each charger with ≥ this % (default 10)"),
    chargeToPercent: z.number().optional().describe("assume you charge back up to this % at each stop (default 80)"),
    minPowerKw: z.number().optional().describe("only consider chargers at/above this kW (default 50)"),
    detourKm: z.number().optional().describe("max charger distance from the route point (default 8)") },
  async (args) => {
    let { toLat, toLon, fromLat, fromLon, socPercent, ratedRangeKm,
          reservePercent = 10, chargeToPercent = 80, minPowerKw = 50, detourKm = 8 } = args;
    // Default start + charge from the live car state.
    let carNote;
    if (fromLat == null || fromLon == null || socPercent == null || ratedRangeKm == null) {
      if (teslamateConfigured) {
        try {
          const car = (await getCarState()).find((c) => c.lat != null) || {};
          fromLat ??= car.lat; fromLon ??= car.lon;
          socPercent ??= car.batteryPercent; ratedRangeKm ??= car.ratedRangeKm;
          carNote = `defaults from car: ${car.batteryPercent}% / ${car.ratedRangeKm} km rated`;
        } catch { /* keep whatever was passed */ }
      }
    }
    if (fromLat == null || fromLon == null) return ok({ error: "no start — pass fromLat/fromLon or configure TeslaMate" });
    if (socPercent == null || ratedRangeKm == null)
      return ok({ error: "no charge info — pass socPercent + ratedRangeKm or configure TeslaMate" });

    // Range now, and range at 100% pack (to size how far a charge-to-% top-up gets you).
    const fullPackRangeKm = ratedRangeKm / (socPercent / 100);
    const reserveKm = fullPackRangeKm * (reservePercent / 100);
    // Usable km from a given SOC, keeping the reserve in the pack.
    const usableFromPct = (pct) => fullPackRangeKm * (pct / 100) - reserveKm;

    // OSRM route geometry (the polyline we walk).
    let route;
    try {
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${fromLon},${fromLat};${toLon},${toLat}?overview=full&geometries=geojson`);
      route = (await r.json())?.routes?.[0];
    } catch { /* handled below */ }
    if (!route?.geometry?.coordinates?.length) return ok({ error: "OSRM routing unavailable — cannot plan stops" });
    const coords = route.geometry.coordinates.map(([lo, la]) => ({ lat: la, lon: lo }));
    const totalKm = route.distance / 1000;

    // Cumulative distance along the polyline (km at each vertex).
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum[i] = cum[i - 1] + haversineM(coords[i - 1], coords[i]) / 1000;

    const stops = [];
    let usableKm = usableFromPct(socPercent);
    let travelled = 0;              // km from origin already covered
    let socAtStop = socPercent;
    const cap = 8;                  // safety cap on number of stops
    while (totalKm - travelled > usableKm && stops.length < cap) {
      // Farthest reachable point on the route with the current usable range.
      const target = travelled + usableKm;
      let idx = cum.findIndex((d) => d >= target);
      if (idx < 0) idx = coords.length - 1;
      // Search a little before the max-reach point so we don't cut it too fine.
      let placed = null;
      for (const back of [0, 15, 30, 50]) {
        const probeKm = Math.max(travelled + 5, target - back);
        let pj = cum.findIndex((d) => d >= probeKm); if (pj < 0) pj = coords.length - 1;
        const near = await dcChargersNear(coords[pj].lat, coords[pj].lon, detourKm, minPowerKw);
        if (near.length) {
          const pick = near.sort((a, b) => (b.maxPowerKw || 0) - (a.maxPowerKw || 0) || a.distanceKm - b.distanceKm)[0];
          const atKm = cum[pj];
          placed = {
            stop: stops.length + 1, name: pick.name, network: pick.operator || "unknown",
            lat: pick.lat, lon: pick.lon, powerKw: pick.maxPowerKw ?? null, source: pick.source,
            alongRouteKm: +atKm.toFixed(1),
            arriveSocPercent: Math.max(0, Math.round(socAtStop - (atKm - travelled) / fullPackRangeKm * 100)),
            connectors: pick.connectors?.map((c) => c.type).filter(Boolean),
          };
          travelled = atKm;
          break;
        }
      }
      if (!placed) return ok({
        totalKm: +totalKm.toFixed(1), note: carNote,
        error: `no fast charger (≥${minPowerKw} kW) found within ${detourKm} km of the route near ${Math.round(target)} km — widen detourKm or lower minPowerKw`,
        stopsSoFar: stops });
      stops.push(placed);
      socAtStop = chargeToPercent;                     // assume topped up here
      usableKm = usableFromPct(chargeToPercent);
    }

    const arriveSoc = Math.max(0, Math.round(socAtStop - (totalKm - travelled) / fullPackRangeKm * 100));
    return ok({
      from: { lat: fromLat, lon: fromLon }, to: { lat: toLat, lon: toLon },
      note: carNote,
      totalKm: +totalKm.toFixed(1),
      driveMinutes: Math.round(route.duration / 60),
      startSocPercent: socPercent, ratedRangeKm, fullPackRangeKm: +fullPackRangeKm.toFixed(0),
      reservePercent, chargeToPercent, minPowerKw,
      chargingStops: stops,
      stopsNeeded: stops.length,
      projectedArrivalSocPercent: stops.length ? arriveSoc : Math.round(socPercent - totalKm / fullPackRangeKm * 100),
      feasibleWithoutCharging: totalKm <= (fullPackRangeKm * (socPercent / 100) - reserveKm),
    });
  });

// ── Planning (writes via the synced state) ───────────────────────────────────
server.tool("add_place", "Add a place to visit. lat/lon required; optionally pin it to a day (yyyy-MM-dd) or trip.",
  { name: z.string(), lat: z.number(), lon: z.number(),
    status: z.string().optional(), dayKey: z.string().optional().describe("yyyy-MM-dd"),
    tripId: z.string().optional(), address: z.string().optional() },
  async (p) => {
    // Minimal client-decodable shape — the iOS app fills createdAt/order on sync.
    const place = { id: randomUUID(), status: "planned", ...p };
    const r = await mutateState((d) => { d.places = [...(d.places || []), place]; return d; });
    return ok({ added: place, version: r.version });
  });

server.tool("remove_place", "Remove a place to visit by id.",
  { id: z.string() },
  async ({ id }) => {
    const r = await mutateState((d) => { d.places = (d.places || []).filter((p) => p.id !== id); return d; });
    return ok({ removed: id, version: r.version });
  });

server.tool("update_place", "Change a place to visit (any field: name, lat, lon, status, dayKey, tripId).",
  { id: z.string(), name: z.string().optional(), lat: z.number().optional(), lon: z.number().optional(),
    status: z.string().optional(), dayKey: z.string().optional(), tripId: z.string().optional() },
  async ({ id, ...patch }) => {
    const r = await mutateState((d) => {
      d.places = (d.places || []).map((p) => (p.id === id ? { ...p, ...patch } : p));
      return d;
    });
    return ok({ updated: id, version: r.version });
  });

await server.connect(new StdioServerTransport());
console.error(`[hitmap-mcp] connected to ${API}`);
