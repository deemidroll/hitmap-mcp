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
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";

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
