// projects segments — draw each opened project's section on the Projects map.
//
// For every opened project with a line and both endpoints, this finds the
// saved transit route for that line, locates both endpoint stations, and
// clips the saved route geometry between them. Results are written as
// separate routes tagged trips: ["projects"], linked to the project.
//
// Station coordinates come from, in order of preference:
//   1. Named OpenStreetMap stations near the line, fetched once per system from
//      Overpass and cached under output/project-segments/stations/.
//   2. Existing project pins: the project's own pin for its end, and the pin of
//      an earlier project on the same line whose end is this project's start.
// Every candidate must lie close to the matched line, so a wrong pin or a
// same-named station elsewhere is rejected rather than drawn.
//
// Read-only by default: writes output/project-segments/preview.json.
// --apply upserts accepted segments. It never replaces a segment it did not
// create (source.method !== "auto-clip"), such as the hand-made Zagreb one.
// Makes zero model calls.
//
// Usage: node andrewzc.js projects segments [SYSTEM ...] [--apply] [--refresh] [--world]

import { MongoClient } from "mongodb";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { simplify } from "../utilities.js";

const OUT_DIR = new URL("../output/project-segments/", import.meta.url);
const STATION_DIR = new URL("stations/", OUT_DIR);
const OVERPASS = process.env.OVERPASS_URL || "https://overpass-api.de/api/interpreter";
const ROUTE_MODES = ["metro", "tram", "light-rail", "monorail", "people-mover"];
const SNAP_LIMIT_M = 300;   // endpoint must be this close to the line
const MIN_SEGMENT_M = 150;
const METHOD = "auto-clip";

// Default scope: Europe (incl. Turkey and Russia) and the Americas. --world lifts it.
export const REGION = new Set([
  "AD","AL","AT","BA","BE","BG","BY","CH","CY","CZ","DE","DK","EE","ES","FI","FR","GB","GR","HR","HU",
  "IE","IS","IT","LI","LT","LU","LV","MC","MD","ME","MK","MT","NL","NO","PL","PT","RO","RS","RU","SE",
  "SI","SK","SM","TR","UA","VA","XK",
  "AR","BO","BR","CA","CL","CO","CR","CU","DO","EC","GT","HN","JM","MX","NI","PA","PE","PR","PY","SV",
  "TT","US","UY","VE",
]);
// Cities outside the region that are in scope anyway (Andrew has watched them being built).
export const EXTRA_SYSTEMS = new Set(["bengaluru", "lagos"]);

// ── Names ────────────────────────────────────────────────────────────────────

const SAN_SEBASTIAN = new Set(["donostia", "san sebastian", "donostia san sebastian", "san sebastian donostia"]);

// Project city spellings → saved route system names.
const SYSTEM_ALIASES = {
  "milano": "milan", "firenze": "florence", "geneve": "geneva", "lisboa": "lisbon", "bucuresti": "bucharest",
  "nurnberg": "nuremberg", "panama": "panama city", "santiago de chile": "santiago", "st etienne": "saint etienne",
  "st louis": "saint louis", "gorzow": "gorzow wielkopolski", "big circle": "moscow", "koln": "cologne",
  "torino": "turin", "napoli": "naples", "roma": "rome", "genova": "genoa", "wien": "vienna", "praha": "prague",
  "kyjiv": "kyiv", "kiev": "kyiv", "bengaluru": "bengaluru", "bangalore": "bengaluru", "goteborg": "gothenburg",
  "sankt peterburg": "saint petersburg", "st petersburg": "saint petersburg",
};

export function systemName(value) {
  const name = simplify(value).replaceAll("ł", "l").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (SAN_SEBASTIAN.has(name)) return "san sebastian";
  return SYSTEM_ALIASES[name] || name;
}

// "Lines 9/11/50", "Line 1/24", "Lines 9, 12 & 16" → ["9", "11", "50"] …
export function lineTokens(value) {
  const whole = lineToken(value);
  const pieces = String(value || "").replace(/^\s*lines?\s+/i, "").split(/\s*(?:\/|,|&|\band\b)\s*/i)
    .map(lineToken).filter(Boolean);
  return pieces.length > 1 ? [...new Set(pieces)] : whole ? [whole] : [];
}

// "Line 4", "M4", "U4", "L4", "Tram 4", "4" → "4"; "Line 1B" / "M1B" → "1b";
// "Green Line" / "Line Green" → "green".
export function lineToken(value) {
  let s = simplify(value).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  s = s.replace(/^(mrt|bts|lrt|srt|mtr)\s+/, "");
  s = s.replace(/\b(line|linea|linie|ligne|lijn|linka|linha|tram|tramway|metro|subway|route|light rail)\b/g, " ");
  s = s.replace(/\s+/g, "");
  return s.replace(/^(m|l|u|t|ml|lrt)(?=\d)/, "");
}

// Route names look like "Budapest Tram 62A" or "Madrid Line L10".
export function routeToken(route) {
  // Drop the leading city words ("Den Haag", "Zürich") and tokenise the rest.
  const words = String(route.name || "").trim().split(/\s+/);
  const cityWords = String(route.system || "").split(/[-\s]+/).filter(Boolean).length;
  const rest = words.length > cityWords ? words.slice(cityWords).join(" ") : words.at(-1);
  return lineToken(rest);
}

const STATION_WORDS = /\b(station|stacja|stanice|stanica|stazione|estacion|estacao|gare|bahnhof|bf|hbf|metro|tram|u bahn|s bahn|halt|stop|p r)\b/g;

export function stationName(value) {
  return simplify(value).replaceAll("ł", "l").replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(STATION_WORDS, " ").replace(/\s+/g, " ").trim();
}

function namesMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  // allow "Hala Orbita" ⊂ "Wejherowska Hala Orbita", but not tiny fragments
  return short.length >= 5 && ` ${long} `.includes(` ${short} `);
}

export function familyOf(mode) {
  return mode === "metro" ? "metro" : "light";
}

// ── Geometry ─────────────────────────────────────────────────────────────────

const R = 6371000, rad = x => x * Math.PI / 180;

export function distance(a, b) {
  const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), y = rad(b[1] - a[1]);
  return R * Math.hypot(x, y);
}

export function project(line, p) {
  let best = { d: Infinity };
  const k = Math.cos(rad(p[1]));
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const ax = (b[0] - a[0]) * k, ay = b[1] - a[1], px = (p[0] - a[0]) * k, py = p[1] - a[1];
    const L = ax * ax + ay * ay;
    const t = L ? Math.max(0, Math.min(1, (px * ax + py * ay) / L)) : 0;
    const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const d = distance(p, q);
    if (d < best.d) best = { d, i, t, pt: q };
  }
  return best;
}

export function slice(line, s, e) {
  let [A, B] = [s, e];
  if (A.i > B.i || (A.i === B.i && A.t > B.t)) [A, B] = [B, A];
  return [A.pt, ...line.slice(A.i + 1, B.i + 1), B.pt];
}

export const length = l => l.slice(1).reduce((sum, p, i) => sum + distance(l[i], p), 0);

const parts = g => g.type === "MultiLineString" ? g.coordinates : g.type === "LineString" ? [g.coordinates] : [];

function bbox(routes, padDeg = 0.02) {
  let [w, s, e, n] = [180, 90, -180, -90];
  for (const r of routes) for (const line of parts(r.geometry)) for (const [x, y] of line) {
    w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
  }
  return [s - padDeg, w - padDeg, n + padDeg, e + padDeg].map(v => +v.toFixed(4));
}

// ── Station cache (Overpass) ────────────────────────────────────────────────

const NAME_TAGS = ["name", "name:en", "name:latin", "name:pl", "int_name", "alt_name", "old_name", "official_name", "short_name"];

async function stations(system, routes, refresh) {
  const file = new URL(`${system.replace(/\s+/g, "-")}.json`, STATION_DIR);
  if (!refresh && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const [s, w, n, e] = bbox(routes);
  const b = `${s},${w},${n},${e}`;
  const query = `[out:json][timeout:120];(` +
    `node["railway"~"^(station|halt|tram_stop|stop)$"](${b});` +
    `node["public_transport"="stop_position"]["name"]["tram"="yes"](${b});` +
    `node["public_transport"="stop_position"]["name"]["subway"="yes"](${b});` +
    `node["public_transport"="stop_position"]["name"]["light_rail"="yes"](${b});` +
    `node["public_transport"="station"]["name"]["bus"!="yes"](${b});` +
    `);out body qt;`;
  let json;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(OVERPASS, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "andrewzc-v4-project-segments/1.0" },
      body: "data=" + encodeURIComponent(query),
    }).catch(err => ({ ok: false, status: err.cause?.code || err.message }));
    if (res.ok) { json = await res.json(); break; }
    if (attempt >= 4) throw new Error(`Overpass ${res.status} for ${system}`);
    await new Promise(r => setTimeout(r, 15000 * attempt));
  }
  const list = [];
  for (const el of json.elements || []) {
    const names = [...new Set(NAME_TAGS.flatMap(t => String(el.tags?.[t] || "").split(";")).map(stationName).filter(Boolean))];
    if (names.length) list.push({ id: el.id, names, coord: [el.lon, el.lat] });
  }
  const data = { system, bbox: [s, w, n, e], fetched: new Date().toISOString(), timestamp: json.osm3s?.timestamp_osm_base, stations: list };
  writeFileSync(file, JSON.stringify(data));
  return data;
}

// ── Matching ─────────────────────────────────────────────────────────────────

function endpointCandidates(name, { stationList, pins, ownPin }) {
  const target = stationName(name);
  const out = [];
  if (ownPin) out.push({ coord: ownPin, source: { type: "project-pin" } });
  for (const p of pins.get(target) || []) out.push({ coord: p.coord, source: { type: "project-pin", key: p.key } });
  // exact names win; partial names ("Chamartín" ⊂ "Pinar de Chamartín") only if nothing exact
  const exact = stationList.filter(st => st.names.includes(target));
  for (const st of exact.length ? exact : stationList.filter(st => st.names.some(n => namesMatch(n, target))))
    out.push({ coord: st.coord, source: { type: "openstreetmap", node: st.id } });
  return out;
}

function best(line, candidates) {
  let pick = null;
  for (const c of candidates) {
    const p = project(line, c.coord);
    if (!pick || p.d < pick.p.d) pick = { ...c, p };
  }
  return pick;
}

export function matchProject(project, routes, endpoints) {
  const tokens = lineTokens(project.line);
  if (!tokens.length) return { reason: "no line token" };
  const fam = project.type ? familyOf(project.type) : null;
  let lineRoutes = routes.filter(r => tokens.includes(routeToken(r)) && (!fam || familyOf(r.mode) === fam));
  if (!lineRoutes.length && fam) lineRoutes = routes.filter(r => tokens.includes(routeToken(r)));
  if (!lineRoutes.length) return { reason: "no saved route for line" };
  const startC = endpointCandidates(project.start, endpoints.start);
  const endC = endpointCandidates(project.end, endpoints.end);
  if (!startC.length || !endC.length) {
    const reason = `no coordinates for ${!startC.length ? "start" : "end"} station`;
    // The end station alone is still enough to place or correct the pin.
    const osmEnd = endC.filter(c => c.source.type === "openstreetmap");
    let pin = null;
    for (const route of lineRoutes) for (const line of parts(route.geometry)) {
      const e = osmEnd.length ? best(line, osmEnd) : null;
      if (e && e.p.d <= SNAP_LIMIT_M && (!pin || e.p.d < pin.d)) pin = { d: e.p.d, coord: e.coord, source: e.source, route: route.key };
    }
    return pin ? { reason, pinOnly: true, route: pin.route, endSource: pin.source, endCoord: pin.coord } : { reason };
  }

  let result = null;
  for (const route of lineRoutes) for (const line of parts(route.geometry)) {
    const s = best(line, startC), e = best(line, endC);
    const score = Math.max(s.p.d, e.p.d);
    if (!result || score < result.score) result = { score, route, line, s, e };
  }
  const { route, line, s, e } = result;
  const base = { route: route.key, snapStart: Math.round(s.p.d), snapEnd: Math.round(e.p.d) };
  if (result.score > SNAP_LIMIT_M) return { ...base, reason: `endpoint ${Math.round(result.score)} m from line` };
  const seg = slice(line, s.p, e.p);
  const segM = length(seg), crow = distance(s.coord, e.coord);
  if (segM < MIN_SEGMENT_M) return { ...base, reason: "endpoints coincide on line" };
  if (segM > crow * 3 + 1000) return { ...base, segM: Math.round(segM), reason: "segment implausibly long" };
  return {
    ...base, ok: true, segM: Math.round(segM), routeDoc: route,
    geometry: { type: "LineString", coordinates: seg.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]) },
    startSource: s.source, endSource: e.source, endCoord: e.coord,
  };
}

// Every OSM route relation of the system's saved lines, as pseudo-routes keyed "<routeKey>#<relation>".
async function lineVariants(system, sysRoutes, refresh) {
  const { relations, relationTokens, stitch } = await import("./projects-routes.js");
  const [s, w, n, e] = bbox(sysRoutes);
  let data;
  try { data = await relations(system, [s, w, n, e], refresh); } catch { return []; }
  const out = [];
  for (const rel of data.relations) {
    const mode = { subway: "metro", tram: "tram", light_rail: "light-rail", monorail: "monorail" }[rel.tags.route];
    if (!mode || !rel.ways.length) continue;
    const toks = relationTokens(rel.tags);
    const saved = sysRoutes.find(r => toks.has(routeToken(r)) && familyOf(r.mode) === familyOf(mode));
    if (!saved) continue;
    const lines = stitch(rel.ways);
    out.push({ ...saved, key: `${saved.key}#${rel.id}`, geometry: { type: "MultiLineString", coordinates: lines } });
  }
  return out;
}

// ── Main ─────────────────────────────────────────────────────────────────────

function openingLabel(prefix) {
  const d = new Date(`${prefix}T12:00:00Z`);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function segmentDoc(project, m) {
  const r = m.routeDoc;
  const line = String(project.line).trim();
  return {
    key: `projects-${project.key}`,
    name: `${project.reference || project.city} · ${/^\d/.test(line) ? `Line ${line}` : line} · ${project.start}–${project.end} · Opened ${openingLabel(project.prefix)}`,
    mode: r.mode,
    system: r.system,
    ...(project.country ? { country: project.country } : {}),
    trips: ["projects"],
    project: { list: "projects", key: project.key },
    openingDate: project.prefix,
    geometry: m.geometry,
    style: { ...(r.style?.color ? { color: r.style.color } : {}), weight: 4 },
    source: { type: "project-segment", method: METHOD, routeKey: r.key, ...(m.variant ? { relation: Number(m.variant.split("#")[1]) } : {}), start: m.startSource, end: m.endSource, generated: new Date().toISOString() },
  };
}

export async function run(args) {
  const apply = args.includes("--apply");
  const refresh = args.includes("--refresh");
  const world = args.includes("--world");
  const only = new Set(args.filter(a => !a.startsWith("--")).map(systemName));
  mkdirSync(STATION_DIR, { recursive: true });

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  try {
    const db = client.db(process.env.MONGODB_DB || "andrewzc");
    const today = new Date().toISOString().slice(0, 10);
    const [all, routes, existing] = await Promise.all([
      db.collection("entities").find({ list: "projects" },
        { projection: { _id: 0, key: 1, reference: 1, city: 1, type: 1, country: 1, prefix: 1, line: 1, start: 1, end: 1, location: 1, locationSource: 1 } }).toArray(),
      db.collection("routes").find({ mode: { $in: ROUTE_MODES }, geometry: { $exists: true }, trips: { $ne: "projects" } },
        { projection: { _id: 0, key: 1, name: 1, system: 1, mode: 1, style: 1, geometry: 1 } }).toArray(),
      db.collection("routes").find({ trips: "projects" }, { projection: { _id: 0, key: 1, "source.method": 1 } }).toArray(),
    ]);
    const existingBy = new Map(existing.map(r => [r.key, r]));

    const routesBy = new Map();
    for (const r of routes) {
      const k = systemName(r.system);
      if (!routesBy.has(k)) routesBy.set(k, []);
      routesBy.get(k).push(r);
    }
    // pinned project ends, by system → station name
    const pinsBy = new Map();
    for (const p of all) if (p.location?.coordinates && p.end) {
      const k = systemName(p.reference || p.city);
      if (!pinsBy.has(k)) pinsBy.set(k, new Map());
      const m = pinsBy.get(k), n = stationName(p.end);
      if (!m.has(n)) m.set(n, []);
      m.get(n).push({ key: p.key, coord: p.location.coordinates });
    }

    const eligible = all.filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p.prefix || "") && p.prefix <= today
      && p.line && p.start && p.end && (world || REGION.has(String(p.country || "").toUpperCase())
        || EXTRA_SYSTEMS.has(systemName(p.reference || p.city))));
    const bySystem = new Map();
    for (const p of eligible) {
      const k = systemName(p.reference || p.city);
      if (only.size && !only.has(k)) continue;
      if (!bySystem.has(k)) bySystem.set(k, []);
      bySystem.get(k).push(p);
    }

    const results = [];
    const systems = [...bySystem.keys()].sort();
    let fetched = 0;
    for (const system of systems) {
      const projects = bySystem.get(system);
      const sysRoutes = routesBy.get(system);
      if (!sysRoutes) { for (const p of projects) results.push({ key: p.key, system, reason: "no saved routes for system" }); continue; }
      const linesHere = new Set(sysRoutes.map(routeToken));
      if (!projects.some(p => lineTokens(p.line).some(t => linesHere.has(t)))) {
        for (const p of projects) results.push({ key: p.key, system, reason: "no saved route for line" });
        continue;
      }
      let stationList = [];
      try {
        const cached = existsSync(new URL(`${system.replace(/\s+/g, "-")}.json`, STATION_DIR));
        stationList = (await stations(system, sysRoutes, refresh)).stations;
        if (!cached || refresh) { fetched++; process.stderr.write(`  stations ${system}: ${stationList.length}\n`); await new Promise(r => setTimeout(r, 2000)); }
      } catch (err) {
        process.stderr.write(`  stations ${system}: ${err.message} (using pins only)\n`);
      }
      const pins = pinsBy.get(system) || new Map();
      let variants = null;
      for (const p of projects) {
        const endpoints = { start: { stationList, pins }, end: { stationList, pins, ownPin: p.location?.coordinates } };
        let m = matchProject(p, sysRoutes, endpoints);
        if (!m.ok && /from line|coincide/.test(m.reason || "")) {
          // The saved route may be one variant of the line; retry on every OSM variant.
          variants ??= await lineVariants(system, sysRoutes, refresh);
          const retry = variants.length ? matchProject(p, variants, endpoints) : null;
          if (retry?.ok) m = { ...retry, routeDoc: sysRoutes.find(r => r.key === retry.route.split("#")[0]) || retry.routeDoc, variant: retry.route, route: retry.route.split("#")[0] };
        }
        const own = p.location?.coordinates;
        if (m.pinOnly) {
          if (!own) m.pinFill = true;
          else if (!p.locationSource && distance(own, m.endCoord) > 1000) { m.pinSuspect = Math.round(distance(own, m.endCoord)); m.pinReplace = true; }
        }
        if (m.ok && own) {
          const off = distance(own, m.endCoord);
          if (off > 1000) m.pinSuspect = Math.round(off);   // existing pin far from the matched end station
        }
        if (m.ok && !own && m.endSource.type === "openstreetmap") m.pinFill = true;
        // Unsourced legacy pins far from the matched station are city-centre placeholders: replace them.
        if (m.ok && own && !p.locationSource && m.pinSuspect && m.endSource.type === "openstreetmap") m.pinReplace = true;
        results.push({ key: p.key, system, line: p.line, start: p.start, end: p.end, ...m });
      }
    }

    const accepted = results.filter(r => r.ok);
    const reasons = {};
    for (const r of results) if (!r.ok) reasons[r.reason.replace(/\d+ m/, "N m")] = (reasons[r.reason.replace(/\d+ m/, "N m")] || 0) + 1;

    let written = 0, skipped = 0, pinned = 0;
    const replacedPins = [];
    if (apply) {
      const col = db.collection("routes");
      const byKey = new Map(all.map(p => [p.key, p]));
      for (const r of results.filter(r => r.ok || r.pinFill || r.pinReplace)) {
        if (r.ok) {
          const doc = segmentDoc(byKey.get(r.key), r);
          const prior = existingBy.get(doc.key);
          if (prior && prior.source?.method !== METHOD) { skipped++; continue; }
          const filter = prior ? { key: doc.key, "source.method": METHOD } : { key: doc.key };
          await col.updateOne(filter, { $set: doc }, { upsert: !prior });
          written++;
        }
        if (r.pinFill || r.pinReplace) {
          const prior = byKey.get(r.key).location;
          if (prior) replacedPins.push({ key: r.key, location: prior });
          const res = await db.collection("entities").updateOne(
            r.pinFill ? { list: "projects", key: r.key, location: null }
                      : { list: "projects", key: r.key, locationSource: null, location: prior },
            { $set: {
                location: { type: "Point", coordinates: r.endCoord },
                locationSource: { type: "openstreetmap", node: r.endSource.node, routeKey: r.route, method: "project-segments", matched: new Date().toISOString().slice(0, 10) },
              }, $unset: { pinPending: "" } });
          pinned += res.modifiedCount;
        }
      }
    }

    if (replacedPins.length) writeFileSync(new URL(`replaced-pins-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, OUT_DIR), JSON.stringify(replacedPins, null, 1));
    const preview = results.map(({ routeDoc, geometry, endCoord, ...rest }) => rest);
    writeFileSync(new URL("preview.json", OUT_DIR), JSON.stringify(preview, null, 1));
    console.log(JSON.stringify({
      eligible: eligible.length, checked: results.length, systems: systems.length, stationFetches: fetched,
      accepted: accepted.length, pinFills: results.filter(r => r.pinFill).length,
      pinReplacements: results.filter(r => r.pinReplace).length, rejected: reasons,
      ...(apply ? { written, skippedHandMade: skipped, pinned } : { mode: "preview (no writes)" }),
    }, null, 2));
  } finally {
    await client.close();
  }
}
