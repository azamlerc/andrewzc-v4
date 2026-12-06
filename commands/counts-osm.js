// Measure tram stop counts from OpenStreetMap: one count per stop name.
//
// For each system it asks Overpass for the tram route relations, the stop
// points on tram track (railway=tram_stop) and platforms tagged tram=yes
// within 25 m of tram track, so bus-only stops are never counted. Stops are
// then grouped: same stop_area relation, same IFOPT stop id, or the same name
// within 300 m (or consecutive on a route within 800 m) count once. Same-named
// stops further apart count separately (New York's 86 St rule). Platform
// suffixes, direction suffixes and depots are dropped.
//
// Validated 2026-12-04 against Toruń 61, Olsztyn 33, Gdańsk 123, Kraków 178:
// all within 2. Preview unless --apply; --apply writes size, guarded on the
// current value, for the keys given.
//
// Usage: node andrewzc.js counts osm <list> <scopes.json> [--report <file.md>] [--apply]
// scopes.json: { "<key>": { "area": "Wrocław" } | { "around": [lon, lat, km] } | { "bbox": [s, w, n, e] } }
//   optional: "lr": true (also light_rail), "refs": "^T\\d" (only routes whose ref matches),
//   "near"/"far" (merge distances in metres), "note" (appended to the stored source).
// --apply also sets `source`, so every count says where it came from.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MongoClient } from "mongodb";

const ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const DEPOT = /\b(zajezdnia|depot|betriebshof|remiza|depou)\b/i;
const GENERIC = /^(peron|platform|bahnsteig|gleis|quai|steig)\s*\w{0,3}$|^(direction|voies?|quai)\b/i;

export const normName = name => (name ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/\s*stop\s*\(=>.*$/, "")
  .replace(/\s*\((plattform|bahnsteig|gleis|peron|platform|nz|na zadanie|petla)[^)]*\)$/, "")
  .replace(/[,\s]+(bahnsteig|gleis|steig|platform|peron)\s*\w*$/, "")
  .replace(/(?<!\b(nr|no|n))\s+(0\d|\d{1,2}|[a-h])(\s+\d{2})?$/, "")
  .replace(/[.\-–,'’]/g, " ").replace(/\s+/g, " ").trim();

export function distance(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}

export function bbox(scope) {
  if (scope.bbox) return scope.bbox;
  const [lon, lat, km] = scope.around, dLat = km / 111, dLon = km / (111 * Math.cos(lat * Math.PI / 180));
  return [lat - dLat, lon - dLon, lat + dLat, lon + dLon].map(x => +x.toFixed(4));
}

export function query(scope) {
  const where = scope.area ? "(area.a)" : `(${bbox(scope).join(",")})`;
  const area = scope.area ? `area["name"="${scope.area}"]["boundary"="administrative"]->.a;` : "";
  const route = scope.lr ? '["route"~"^(tram|light_rail)$"]' : '["route"="tram"]';
  const track = scope.lr ? '["railway"~"^(tram|light_rail)$"]' : '["railway"="tram"]';
  return `[out:json][timeout:400];${area}rel${route}${where}->.r;node["railway"="tram_stop"]${where}->.t;way${track}${where}->.tr;` +
    `nwr["public_transport"="platform"]["tram"="yes"](around.tr:25)->.p;.r out body;node(r.r)->.n;way(r.r)["public_transport"="platform"]->.w;` +
    `(.n;.w;.t;.p;)->.m;.m out tags center;(rel(bn.m)["public_transport"="stop_area"];rel(bw.m)["public_transport"="stop_area"];);out body;`;
}

export function countStops(data, { near = 300, far = 800, refs = null } = {}) {
  if (refs) data = onlyRoutes(data, new RegExp(refs));
  const elements = new Map(data.elements.map(e => [e.type + e.id, e]));
  const routes = data.elements.filter(e => e.type === "relation" && /^(tram|light_rail)$/.test(e.tags?.route ?? ""));
  const areaOf = new Map();
  for (const a of data.elements.filter(e => e.type === "relation" && e.tags?.public_transport === "stop_area")) {
    for (const m of a.members) areaOf.set(m.type + m.ref, a);
  }
  const stops = new Map(), sequences = [];
  const add = key => {
    const e = elements.get(key);
    if (!e) return null;
    const tags = e.tags ?? {};
    const name = (tags.name && !GENERIC.test(tags.name) ? tags.name : null) ?? areaOf.get(key)?.tags?.name;
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (!name || DEPOT.test(name) || lat == null) return null;
    if (!stops.has(key)) {
      stops.set(key, { key, name, nn: normName(name), lat, lon, area: areaOf.get(key)?.id ?? null,
        ifopt: (tags["ref:IFOPT"] ?? "").split(":").slice(0, 3).join(":") || null });
    }
    return key;
  };
  for (const r of routes) {
    sequences.push(r.members.filter(m => /^(stop|platform)/.test(m.role ?? "")).map(m => add(m.type + m.ref)).filter(Boolean));
  }
  for (const e of data.elements) {
    if (e.type !== "relation" && (e.tags?.railway === "tram_stop" || (e.tags?.public_transport === "platform" && e.tags?.tram === "yes"))) add(e.type + e.id);
  }
  const parent = new Map([...stops.keys()].map(k => [k, k]));
  const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const join = (a, b) => parent.set(find(a), find(b));
  const byName = {};
  for (const s of stops.values()) (byName[s.nn] ??= []).push(s);
  const review = new Set();
  for (const group of Object.values(byName)) {
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i], b = group[j], d = distance(a, b);
      if ((a.area && a.area === b.area) || (a.ifopt && a.ifopt === b.ifopt) || d <= near) join(a.key, b.key);
      else if (d <= far) review.add(`${a.name} (${Math.round(d)} m)`);
    }
  }
  for (const seq of sequences) for (let i = 1; i < seq.length; i++) {
    const a = stops.get(seq[i - 1]), b = stops.get(seq[i]);
    if (a.nn === b.nn && distance(a, b) <= far) join(a.key, b.key);
  }
  const groups = {};
  for (const s of stops.values()) (groups[find(s.key)] ??= []).push(s);
  const perName = {};
  for (const g of Object.values(groups)) perName[g[0].nn] = (perName[g[0].nn] ?? 0) + 1;
  return {
    count: Object.keys(groups).length, routes: routes.length,
    repeatedNames: Object.entries(perName).filter(([, n]) => n > 1).map(([n, c]) => `${n} ×${c}`),
    review: [...review],
  };
}

// Keep only the routes whose ref matches (Paris: "^T\\d"), their members, and stops within 150 m of them.
function onlyRoutes(data, pattern) {
  const isRoute = e => e.type === "relation" && /^(tram|light_rail)$/.test(e.tags?.route ?? "");
  const routes = data.elements.filter(e => isRoute(e) && pattern.test(e.tags?.ref ?? ""));
  const members = new Set(routes.flatMap(r => r.members.map(m => m.type + m.ref)));
  const points = data.elements.filter(e => members.has(e.type + e.id) && (e.lat ?? e.center?.lat) != null)
    .map(e => ({ lat: e.lat ?? e.center.lat, lon: e.lon ?? e.center.lon }));
  const near = e => { const lat = e.lat ?? e.center?.lat; return lat != null && points.some(p => distance(p, { lat, lon: e.lon ?? e.center.lon }) < 150); };
  return { elements: data.elements.filter(e => e.type === "relation" ? !isRoute(e) || routes.includes(e) : members.has(e.type + e.id) || near(e)) };
}

async function overpass(q) {
  for (let attempt = 0; attempt < 3; attempt++) for (const url of ENDPOINTS) {
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "andrewzc-v4 station counts" }, body: "data=" + encodeURIComponent(q) });
      const text = await response.text();
      if (text.startsWith("{")) return JSON.parse(text);
    } catch { /* try the next endpoint */ }
    await new Promise(done => setTimeout(done, 5000 * (attempt + 1)));
  }
  return null;
}

export async function run(args) {
  const [list, file, ...rest] = args;
  if (!list || !file) throw new Error("Usage: andrewzc counts osm <list> <scopes.json> [--report <file.md>] [--apply]");
  const apply = rest.includes("--apply");
  const reportIndex = rest.indexOf("--report");
  const scopes = JSON.parse(await readFile(resolve(file), "utf8"));
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    const entities = client.db(process.env.MONGODB_DB || "andrewzc").collection("entities");
    const current = new Map((await entities.find({ list, key: { $in: Object.keys(scopes) } }, { projection: { key: 1, name: 1, size: 1 } }).toArray()).map(e => [e.key, e]));
    const lines = ["| System | Current | OSM | Notes |", "| --- | ---: | ---: | --- |"];
    for (const [key, scope] of Object.entries(scopes)) {
      const entity = current.get(key);
      if (!entity) { lines.push(`| ${key} | — | — | not in ${list} |`); continue; }
      const data = await overpass(query(scope));
      if (!data) { lines.push(`| ${entity.name} | ${entity.size ?? "—"} | — | Overpass failed |`); continue; }
      const result = countStops(data, { near: scope.near, far: scope.far, refs: scope.refs });
      const notes = [result.repeatedNames.length && `repeated names: ${result.repeatedNames.join(", ")}`, result.review.length && `check: ${result.review.slice(0, 5).join(", ")}`].filter(Boolean).join("; ");
      lines.push(`| ${entity.name} | ${entity.size ?? "—"} | ${result.count} | ${notes} |`);
      if (apply && result.count > 0 && result.count !== entity.size) {
        const date = new Date().toISOString().slice(0, 10);
        await entities.updateOne({ _id: entity._id, size: entity.size ?? null },
          { $set: { size: result.count, source: `OpenStreetMap stop names, each counted once (counts osm), ${date}${scope.note ? `; ${scope.note}` : ""}` } });
      }
      console.log(`${key}: ${entity.size ?? "—"} → ${result.count}`);
    }
    const text = lines.join("\n") + "\n";
    if (reportIndex >= 0) await writeFile(resolve(rest[reportIndex + 1]), text);
    else process.stdout.write(text);
  } finally {
    await client.close();
  }
}
