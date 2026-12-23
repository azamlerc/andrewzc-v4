// Import whole transit systems' lines into `routes` from OpenStreetMap (Overpass).
//
// Unlike `projects routes`, which adds only the lines that opened projects need,
// this imports every line named in a scope file. Each line keeps its longest
// alignment plus any distinct branches; directions and short turns are merged
// (same method as normalize-metro-exports.mjs on surface-rail-routes).
//
// Usage:
//   node migrations/import-lines.mjs australia-rail-scopes.json [scope ...]            preview, no database
//   node migrations/import-lines.mjs australia-rail-scopes.json [scope ...] --apply    insert the saved preview
//   --refresh  ask Overpass again instead of using the cached response
//
// Preview writes output/line-routes/<scope>-routes.json and -report.json.
// --apply inserts exactly those files, and never changes an existing route key.

import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OUT = new URL("../output/line-routes/", import.meta.url);
const ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const M = 111195;

// ── Geometry ─────────────────────────────────────────────────────────────────

const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
const length = pts => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

// Join track ways end to end into as few lines as possible.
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
  return lines;
}

function segDist2(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = dx || dy ? Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy))) : 0;
  return (p[0] - a[0] - dx * t) ** 2 + (p[1] - a[1] - dy * t) ** 2;
}

// Douglas–Peucker, about 9 m.
function simplify(coords, pts, tol2 = 80) {
  const keep = new Set([0, coords.length - 1]), stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let max = tol2, idx = -1;
    for (let i = a + 1; i < b; i++) { const d = segDist2(pts[i], pts[a], pts[b]); if (d > max) { max = d; idx = i; } }
    if (idx > 0) { keep.add(idx); stack.push([a, idx], [idx, b]); }
  }
  const out = [];
  for (const i of [...keep].sort((x, y) => x - y)) {
    const p = coords[i].map(n => +n.toFixed(5));
    if (!out.length || !same(out.at(-1), p)) out.push(p);
  }
  return out;
}

// Longest line first; add only stretches over 250 m that are more than 70 m from what is already kept.
export function distinctParts(lines) {
  const SIZE = 120, NEAR = 70 ** 2, grid = new Map(), parts = [], used = new Set();
  const store = part => {
    parts.push(part); used.add(part.name);
    for (let i = 1; i < part.pts.length; i++) {
      const a = part.pts[i - 1], b = part.pts[i];
      for (let x = Math.floor(Math.min(a[0], b[0]) / SIZE); x <= Math.floor(Math.max(a[0], b[0]) / SIZE); x++)
        for (let y = Math.floor(Math.min(a[1], b[1]) / SIZE); y <= Math.floor(Math.max(a[1], b[1]) / SIZE); y++) {
          const k = `${x},${y}`; if (!grid.has(k)) grid.set(k, []); grid.get(k).push([a, b]);
        }
    }
  };
  const covered = p => {
    const x = Math.floor(p[0] / SIZE), y = Math.floor(p[1] / SIZE);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++)
      if ((grid.get(`${x + i},${y + j}`) || []).some(([a, b]) => segDist2(p, a, b) <= NEAR)) return true;
    return false;
  };
  for (const line of lines) {
    if (!parts.length) { store(line); continue; }
    const open = line.pts.map(p => !covered(p));
    for (let i = 0; i < open.length;) {
      if (!open[i]) { i++; continue; }
      let end = i + 1; while (end < open.length && open[end]) end++;
      const a = Math.max(0, i - 1), b = Math.min(open.length, end + 1), pts = line.pts.slice(a, b);
      if (pts.length > 1 && length(pts) >= 250) store({ name: line.name, coords: line.coords.slice(a, b), pts });
      i = end;
    }
  }
  return { parts, used: [...used] };
}

// ── Building routes ──────────────────────────────────────────────────────────

const hex = value => {
  const m = String(value || "").trim().toLowerCase().match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/);
  return m ? "#" + (m[1].length === 3 ? [...m[1]].map(c => c + c).join("") : m[1]) : null;
};
const matches = (sel, tags) => (sel.ref || []).includes(String(tags.ref || "").trim())
  || !!sel.name && new RegExp(sel.name, "i").test(tags.name || "");
const describe = r => `${r.tags.ref || "no ref"} | ${r.tags.name || "no name"} | ${r.tags.operator || r.tags.network || ""} | ${r.id}`;

export function build(scope, data) {
  const live = data.relations.filter(r => r.ways.length
    && !/^(proposed|construction|disused|abandoned|razed)$/.test(r.tags.state || "")
    && !(scope.exclude && new RegExp(scope.exclude, "i").test(`${r.tags.name || ""} ${r.tags.operator || ""} ${r.tags.network || ""}`)));
  const taken = new Set(), routes = [], lines = [], issues = [];
  for (const [id, sel] of Object.entries(scope.lines)) {
    const rels = live.filter(r => matches(sel, r.tags));
    if (!rels.length) { issues.push({ line: id, issue: "no relation found" }); continue; }
    const pieces = [];
    for (const r of rels) {
      if (taken.has(r.id)) throw new Error(`Relation ${r.id} matches two lines`);
      taken.add(r.id);
      for (const coords of stitch(r.ways)) {
        const k = Math.cos(scope.bbox[0] * Math.PI / 180) * M;
        const pts = coords.map(([x, y]) => [(x - scope.bbox[1]) * k, (y - scope.bbox[0]) * M]);
        pieces.push({ name: r.tags.name || r.tags.ref, coords, pts, len: length(pts) });
      }
    }
    pieces.sort((a, b) => b.len - a.len || a.name.localeCompare(b.name));
    const { parts, used } = distinctParts(pieces);
    const geo = parts.map(p => simplify(p.coords, p.pts)).filter(p => p.length > 1);
    const colours = [...new Set(rels.map(r => hex(r.tags.colour || r.tags.color)).filter(Boolean))];
    const color = sel.color || scope.color || (colours.length === 1 ? colours[0] : null);
    if (!color) issues.push({ line: id, issue: colours.length ? "conflicting colours" : "no colour", colours });
    const prefix = scope.mode === "metro" ? scope.system : `${scope.system}-${scope.mode}`;
    const doc = {
      key: `${prefix}-line-${id}`, name: `${scope.name} ${sel.label || id.toUpperCase()}`, mode: scope.mode, system: scope.system,
      ...(color ? { style: { color } } : {}),
      geometry: geo.length === 1 ? { type: "LineString", coordinates: geo[0] } : { type: "MultiLineString", coordinates: geo },
      source: { type: "openstreetmap", export: data.endpoint, relations: rels.map(r => r.id), method: "import-lines",
        included: used, alternatives: [...new Set(rels.map(r => r.tags.name || r.tags.ref))], timestamp: data.timestamp },
    };
    routes.push(doc);
    lines.push({ key: doc.key, name: doc.name, color, relations: rels.length, parts: geo.length, points: geo.flat().length,
      km: +(parts.reduce((s, p) => s + length(p.pts), 0) / 1000).toFixed(1), partKm: parts.map(p => +(length(p.pts) / 1000).toFixed(1)), included: used });
  }
  return { routes, report: { scope: scope.id, timestamp: data.timestamp, lines, issues, unmatched: live.filter(r => !taken.has(r.id)).map(describe) } };
}

// ── Overpass ─────────────────────────────────────────────────────────────────

async function fetchRelations(scope, refresh) {
  const file = new URL(`${scope.id}-overpass.json`, OUT);
  if (!refresh && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const query = `[out:json][timeout:180];relation["type"="route"]["route"~"^(subway|tram|light_rail)$"](${scope.bbox.join(",")});out geom;`;
  let last;
  for (let attempt = 0; attempt < 6; attempt++) {
    const endpoint = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(200000),
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "andrewzc-v4-import-lines/1.0" },
        body: "data=" + encodeURIComponent(query) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpoint}`);
      const json = await res.json();
      if (json.remark && /error|timed out/i.test(json.remark)) throw new Error(json.remark);
      const data = { endpoint, timestamp: json.osm3s?.timestamp_osm_base || null,
        relations: json.elements.filter(e => e.type === "relation").map(e => ({ id: e.id, tags: e.tags || {},
          ways: e.members.filter(m => m.type === "way" && (!m.role || /^(forward|backward)$/.test(m.role)) && m.geometry)
            .map(m => m.geometry.filter(Boolean).map(g => [g.lon, g.lat])) })) };
      writeFileSync(file, JSON.stringify(data));
      return data;
    } catch (err) { last = err; console.error(`  ${scope.id}: ${err.message}; retrying`); await new Promise(r => setTimeout(r, 8000 * (attempt + 1))); }
  }
  throw last;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2), names = args.filter(a => !a.startsWith("--"));
  const file = names.shift();
  if (!file) throw new Error("Usage: node migrations/import-lines.mjs <scopes.json> [scope ...] [--apply] [--refresh]");
  const scopes = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
  const ids = names.length ? names : Object.keys(scopes);
  for (const id of ids) if (!scopes[id]) throw new Error(`Unknown scope ${id}`);
  mkdirSync(OUT, { recursive: true });

  if (args.includes("--apply")) {
    const docs = ids.flatMap(id => JSON.parse(readFileSync(new URL(`${id}-routes.json`, OUT), "utf8")));
    const plain = docs.filter(d => !d.style?.color);
    if (plain.length) throw new Error(`No colour for ${plain.map(d => d.key).join(", ")}; add "color" to the scope and preview again`);
    const { MongoClient } = await import("mongodb");
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    try {
      const col = client.db(process.env.MONGODB_DB || "andrewzc").collection("routes");
      const res = await col.bulkWrite(docs.map(d => ({ updateOne: { filter: { key: d.key }, update: { $setOnInsert: d }, upsert: true } })));
      console.log(`Inserted ${res.upsertedCount} of ${docs.length} routes; ${res.matchedCount} already existed and were left alone.`);
    } finally { await client.close(); }
    return;
  }

  for (const id of ids) {
    const scope = { ...scopes[id], id };
    const { routes, report } = build(scope, await fetchRelations(scope, args.includes("--refresh")));
    writeFileSync(new URL(`${id}-routes.json`, OUT), JSON.stringify(routes));
    writeFileSync(new URL(`${id}-report.json`, OUT), JSON.stringify(report, null, 1));
    console.log(`${id}: ${routes.length} of ${Object.keys(scope.lines).length} lines, ${report.issues.length} issues, ${report.unmatched.length} unmatched relations`);
    for (const i of report.issues) console.log(`  ! ${i.line}: ${i.issue}`);
  }
  console.log("Preview only, nothing written to the database.");
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch(err => { console.error(err.message); process.exitCode = 1; });
