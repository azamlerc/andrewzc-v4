// projects routes — import missing transit lines that opened projects need.
//
// Finds in-scope opened projects (Europe, the Americas, plus EXTRA_SYSTEMS)
// whose line has no saved metro/tram/light-rail route, then asks Overpass once
// per city for that city's tram, subway, light-rail and monorail route
// relations, with geometry. For each needed line it takes the longest
// matching relation, stitches its track ways into lines, simplifies, and
// saves a route in the same shape as the existing OpenStreetMap catalog
// (so it also appears on the Metros, Trams and Light Rail pages).
//
// The bounding box comes from the city's pinned projects. Overpass responses
// are cached under output/project-routes/overpass/. Read-only by default:
// writes output/project-routes/preview.json. --apply inserts new routes only;
// it never modifies an existing route key. Makes zero model calls.
//
// Usage: node andrewzc.js projects routes [SYSTEM ...] [--apply] [--refresh] [--world]

import { MongoClient } from "mongodb";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { simplify } from "../utilities.js";
import { REGION, EXTRA_SYSTEMS, systemName, lineTokens, lineToken, routeToken, familyOf, distance, length } from "./projects-segments.js";

const OUT_DIR = new URL("../output/project-routes/", import.meta.url);
const CACHE = new URL("overpass/", OUT_DIR);
const OVERPASS = process.env.OVERPASS_URL || "https://overpass-api.de/api/interpreter";
const ROUTE_MODES = ["metro", "tram", "light-rail", "monorail", "people-mover"];
const OSM_MODE = { subway: "metro", tram: "tram", light_rail: "light-rail", monorail: "monorail" };
const PROJECT_TYPES = new Set(["metro", "tram", "light-rail", "monorail", "people-mover", undefined, null]);
const PAD_DEG = 0.08;
// Lines OSM tags as light_rail that are really commuter rail; never import them.
const EXCLUDE_KEYS = new Set(["hamburg-light-rail-line-s1"]);

const slug = value => simplify(value).replaceAll("ł", "l").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ── Geometry ─────────────────────────────────────────────────────────────────

const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;

// Stitch way geometries into as few continuous lines as possible.
export function stitch(ways) {
  const pool = ways.filter(w => w.length > 1).map(w => w.slice());
  const lines = [];
  while (pool.length) {
    let line = pool.shift();
    for (let grew = true; grew;) {
      grew = false;
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i];
        if (same(line.at(-1), w[0])) line = line.concat(w.slice(1));
        else if (same(line.at(-1), w.at(-1))) line = line.concat(w.slice(0, -1).reverse());
        else if (same(line[0], w.at(-1))) line = w.concat(line.slice(1));
        else if (same(line[0], w[0])) line = w.slice().reverse().concat(line.slice(1));
        else continue;
        pool.splice(i, 1); grew = true; break;
      }
    }
    lines.push(line);
  }
  return lines.sort((a, b) => length(b) - length(a));
}

// Douglas–Peucker in metres.
export function simplifyLine(line, tol = 4) {
  if (line.length < 3) return line;
  const k = Math.cos(line[0][1] * Math.PI / 180), m = 111320;
  const xy = line.map(([x, y]) => [x * k * m, y * m]);
  const keep = new Uint8Array(line.length); keep[0] = keep[line.length - 1] = 1;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let max = 0, idx = -1;
    const [ax, ay] = xy[a], [bx, by] = xy[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * xy[i][0] - dx * xy[i][1] + bx * ay - by * ax) / L;
      if (d > max) { max = d; idx = i; }
    }
    if (max > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return line.filter((_, i) => keep[i]);
}

// ── Overpass ────────────────────────────────────────────────────────────────

export async function relations(system, bbox, refresh) {
  const file = new URL(`${system.replace(/\s+/g, "-")}.json`, CACHE);
  if (!refresh && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const b = bbox.join(",");
  const query = `[out:json][timeout:180];relation["type"="route"]["route"~"^(subway|tram|light_rail|monorail)$"](${b});out geom;`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(OVERPASS, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "andrewzc-v4-project-routes/1.0" },
      body: "data=" + encodeURIComponent(query),
    }).catch(err => ({ ok: false, status: err.cause?.code || err.message }));
    if (res.ok) {
      const json = await res.json();
      const data = {
        system, bbox, fetched: new Date().toISOString(), timestamp: json.osm3s?.timestamp_osm_base,
        relations: (json.elements || []).filter(e => e.type === "relation").map(e => ({
          id: e.id, tags: e.tags || {},
          ways: e.members.filter(m => m.type === "way" && (!m.role || /^(forward|backward)$/.test(m.role)) && m.geometry)
            .map(m => m.geometry.map(g => [g.lon, g.lat])),
        })),
      };
      writeFileSync(file, JSON.stringify(data));
      await new Promise(r => setTimeout(r, 2000));
      return data;
    }
    if (attempt >= 4) throw new Error(`Overpass ${res.status}`);
    await new Promise(r => setTimeout(r, 20000 * attempt));
  }
}

// City centre for systems with no pinned projects (Nominatim, cached, 1 request/second).
async function cityCentre(name, country) {
  const file = new URL("cities.json", OUT_DIR);
  const cache = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const id = `${name}|${country || ""}`;
  if (id in cache) return cache[id];
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({ q: name, format: "json", limit: "1", featureType: "city", ...(country ? { countrycodes: country.toLowerCase() } : {}) });
  await new Promise(r => setTimeout(r, 1100));
  const res = await fetch(url, { headers: { "user-agent": "andrewzc-v4-project-routes/1.0" } }).catch(() => null);
  if (!res) return null;   // network error: not cached, retried next run
  if (!res.ok) return null;
  const hit = (await res.json())[0];
  cache[id] = hit ? [+hit.lon, +hit.lat] : null;
  writeFileSync(file, JSON.stringify(cache, null, 1));
  return cache[id];
}

export function relationTokens(tags) {
  const out = new Set();
  if (tags.ref) for (const t of lineTokens(tags.ref)) out.add(t);
  // "Tram 4: A => B", "U6: …", "Línea 9 Sud" — use the part before a colon
  const head = String(tags.name || "").split(/[:：]/)[0];
  const m = head.match(/(?:line|linea|línea|linie|ligne|lijn|linka|linha|tram|metro|u|m|l|t)\s*([\p{L}\d]+)\s*$/iu);
  if (m) out.add(lineToken(m[1]));
  return out;
}

const titleWord = { metro: "Line", tram: "Tram", "light-rail": "Light Rail", monorail: "Monorail" };

// ── Main ─────────────────────────────────────────────────────────────────────

export async function run(args) {
  const apply = args.includes("--apply");
  const refresh = args.includes("--refresh");
  const world = args.includes("--world");
  const only = new Set(args.filter(a => !a.startsWith("--")).map(systemName));
  mkdirSync(CACHE, { recursive: true });

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  try {
    const db = client.db(process.env.MONGODB_DB || "andrewzc");
    const today = new Date().toISOString().slice(0, 10);
    const [all, routes] = await Promise.all([
      db.collection("entities").find({ list: "projects" },
        { projection: { _id: 0, key: 1, reference: 1, city: 1, country: 1, type: 1, prefix: 1, line: 1, start: 1, end: 1, location: 1 } }).toArray(),
      db.collection("routes").find({ mode: { $in: ROUTE_MODES }, trips: { $ne: "projects" } },
        { projection: { _id: 0, key: 1, name: 1, system: 1, mode: 1 } }).toArray(),
    ]);
    const keys = new Set(routes.map(r => r.key));
    const have = new Map();   // system → Set of "family|token"
    const systemSlug = new Map();
    for (const r of routes) {
      const k = systemName(r.system);
      systemSlug.set(k, r.system);
      if (!have.has(k)) have.set(k, new Set());
      have.get(k).add(`${familyOf(r.mode)}|${routeToken(r)}`);
    }
    const inScope = p => world || REGION.has(String(p.country || "").toUpperCase()) || EXTRA_SYSTEMS.has(systemName(p.reference || p.city));

    // needed lines per system
    const need = new Map();
    for (const p of all) {
      if (!(/^\d{4}-\d{2}-\d{2}$/.test(p.prefix || "") && p.prefix <= today && p.line && p.start && p.end && inScope(p))) continue;
      if (!PROJECT_TYPES.has(p.type)) continue;     // suburban/commuter rail is out of scope here
      const sys = systemName(p.reference || p.city);
      if (only.size && !only.has(sys)) continue;
      const fam = p.type ? familyOf(p.type) : null;
      const got = have.get(sys) || new Set();
      const tokens = lineTokens(p.line);
      if (tokens.some(t => got.has(`metro|${t}`) && fam !== "light" || got.has(`light|${t}`) && fam !== "metro")) continue;
      if (!need.has(sys)) need.set(sys, { projects: [], name: p.reference || p.city });
      need.get(sys).projects.push({ key: p.key, tokens, fam, coord: p.location?.coordinates });
    }

    // bbox from all pinned projects in the system
    const pinsBy = new Map();
    for (const p of all) if (p.location?.coordinates) {
      const s = systemName(p.reference || p.city);
      if (!pinsBy.has(s)) pinsBy.set(s, []);
      pinsBy.get(s).push(p.location.coordinates);
    }

    const preview = [], docs = [];
    for (const [sys, { projects, name }] of [...need].sort()) {
      let pins = pinsBy.get(sys) || [];
      if (!pins.length) {
        const centre = await cityCentre(name, all.find(p => systemName(p.reference || p.city) === sys)?.country);
        if (centre) pins = [centre];
      }
      if (!pins.length) { preview.push({ system: sys, projects: projects.map(p => p.key), reason: "could not locate the city" }); continue; }
      // ignore outlier pins (wrong-town geocodes): keep those within 40 km of the median pin
      const med = a => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
      const centre = [med(pins.map(p => p[0])), med(pins.map(p => p[1]))];
      const near = pins.filter(p => distance(p, centre) < 40000);
      const xs = near.map(p => p[0]), ys = near.map(p => p[1]);
      const bbox = [Math.min(...ys) - PAD_DEG, Math.min(...xs) - PAD_DEG, Math.max(...ys) + PAD_DEG, Math.max(...xs) + PAD_DEG].map(v => +v.toFixed(4));
      if (bbox[2] - bbox[0] > 1.5 || bbox[3] - bbox[1] > 2) { preview.push({ system: sys, reason: "pins spread too widely (check for a bad pin)", bbox }); continue; }
      let data;
      try { data = await relations(sys, bbox, refresh); process.stderr.write(`  ${sys}: ${data.relations.length} relations\n`); }
      catch (err) { preview.push({ system: sys, reason: err.message }); continue; }

      const wanted = new Map();   // "family|token" → projects
      for (const p of projects) for (const t of p.tokens) {
        for (const fam of p.fam ? [p.fam] : ["metro", "light"]) {
          const k = `${fam}|${t}`;
          if (!wanted.has(k)) wanted.set(k, []);
          wanted.get(k).push(p.key);
        }
      }
      const slugBase = systemSlug.get(sys) || slug(name);
      const found = new Set();
      for (const [wk, projectKeys] of wanted) {
        const [fam, token] = wk.split("|");
        const rels = data.relations.filter(r => OSM_MODE[r.tags.route] && familyOf(OSM_MODE[r.tags.route]) === fam && relationTokens(r.tags).has(token) && r.ways.length
          && !/s-bahn/i.test(`${r.tags.network || ""} ${r.tags.name || ""}`));   // commuter rail tagged light_rail
        if (!rels.length) continue;
        // pick the relation with the most track, then build its geometry
        const scored = rels.map(r => ({ r, lines: stitch(r.ways) })).map(x => ({ ...x, len: x.lines.reduce((s, l) => s + length(l), 0) }))
          .sort((a, b) => b.len - a.len);
        const { r, lines } = scored[0];
        const parts = lines.filter(l => length(l) > 50).map(l => simplifyLine(l).map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]));
        if (!parts.length) continue;
        const mode = OSM_MODE[r.tags.route];
        const refLabel = String(r.tags.ref || token).trim();
        const key = `${slugBase}-${mode === "metro" ? "line" : `${mode}-line`}-${slug(refLabel) || token}`;
        if (EXCLUDE_KEYS.has(key)) { found.add(wk); continue; }
        if (keys.has(key)) { preview.push({ system: sys, key, reason: "route key already exists (line token mismatch?)", projects: projectKeys }); found.add(wk); continue; }
        keys.add(key);
        found.add(wk);
        const colour = r.tags.colour && /^#?[0-9a-f]{3,6}$/i.test(r.tags.colour) ? (r.tags.colour.startsWith("#") ? r.tags.colour : `#${r.tags.colour}`) : null;
        const doc = {
          key, name: `${name} ${titleWord[mode]} ${refLabel}`, mode, system: slugBase,
          ...(colour ? { style: { color: colour.toLowerCase() } } : {}),
          geometry: parts.length === 1 ? { type: "LineString", coordinates: parts[0] } : { type: "MultiLineString", coordinates: parts },
          source: {
            type: "openstreetmap", export: OVERPASS, relations: [r.id], method: "projects-routes",
            included: [r.tags.name || refLabel], alternatives: rels.map(x => x.tags.name || x.tags.ref).filter(Boolean),
            timestamp: data.timestamp || null,
          },
        };
        docs.push(doc);
        preview.push({ system: sys, key, name: doc.name, relation: r.id, parts: parts.length, km: +(scored[0].len / 1000).toFixed(1), projects: [...new Set(projectKeys)] });
      }
      const missing = new Map();
      for (const [wk, projectKeys] of wanted) {
        const t = wk.split("|")[1];
        if ([...found].some(f => f.endsWith(`|${t}`))) continue;
        missing.set(t, [...(missing.get(t) || []), ...projectKeys]);
      }
      for (const [t, projectKeys] of missing) preview.push({ system: sys, line: t, reason: "no OSM relation for line", projects: [...new Set(projectKeys)] });
    }

    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(new URL("preview.json", OUT_DIR), JSON.stringify(preview, null, 1));
    let inserted = 0;
    if (apply && docs.length) {
      const res = await db.collection("routes").bulkWrite(docs.map(doc => ({
        updateOne: { filter: { key: doc.key }, update: { $setOnInsert: doc }, upsert: true },
      })));
      inserted = res.upsertedCount;
    }
    const reasons = {};
    for (const p of preview) if (p.reason) reasons[p.reason] = (reasons[p.reason] || 0) + 1;
    console.log(JSON.stringify({ systems: need.size, newRoutes: docs.length, misses: reasons,
      ...(apply ? { inserted } : { mode: "preview (no writes)" }) }, null, 2));
  } finally {
    await client.close();
  }
}
