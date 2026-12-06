import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

function buildMetroRoutes(snapshot, scope) {
  function equal(a, b) { return a[0] === b[0] && a[1] === b[1]; }
  function trackMember(member) {
    return member.type === "way" && ["", "forward", "backward"].includes(member.role || "")
      && Array.isArray(member.geometry) && member.geometry.length > 1;
  }
  function trackParts(relation) {
    const parts = [];
    for (const member of (relation.members || []).filter(trackMember)) {
      const points = [];
      for (const p of member.geometry) {
        if (!p || !Number.isFinite(p.lon) || !Number.isFinite(p.lat)) {
          throw new Error("Missing geometry in relation " + relation.id);
        }
        const point = [Number(p.lon.toFixed(5)), Number(p.lat.toFixed(5))];
        if (!points.length || !equal(points.at(-1), point)) points.push(point);
      }
      if (points.length < 2) continue;
      const previous = parts.at(-1);
      if (!previous) { parts.push(points); continue; }
      if (equal(previous.at(-1), points[0])) previous.push(...points.slice(1));
      else if (equal(previous.at(-1), points.at(-1))) previous.push(...points.reverse().slice(1));
      else if (equal(previous[0], points.at(-1))) previous.unshift(...points.slice(0, -1));
      else if (equal(previous[0], points[0])) previous.unshift(...points.reverse().slice(0, -1));
      else parts.push(points);
    }
    return parts;
  }
  function meters(a, b) {
    const scale = 111195 * Math.cos((a[1] + b[1]) * Math.PI / 360);
    return Math.hypot((b[0] - a[0]) * scale, (b[1] - a[1]) * 111195);
  }
  function length(parts) {
    return parts.reduce((sum, p) => sum + p.slice(1).reduce((n, b, i) => n + meters(p[i], b), 0), 0);
  }
  function stops(relation) {
    return [...new Set((relation.members || []).filter(x => /^stop(?:_|$)/.test(x.role || ""))
      .map(x => x.type + "/" + x.ref))];
  }
  function color(value) {
    const hex = typeof value === "string" ? value.trim().toLowerCase().replace(/^#/, "") : "";
    if (/^[0-9a-f]{6}$/.test(hex)) return "#" + hex;
    if (/^[0-9a-f]{3}$/.test(hex)) return "#" + [...hex].map(c => c.repeat(2)).join("");
    return null;
  }
  function normalize(value) {
    return (value || "").normalize("NFKD").toLowerCase().replace(/\p{Diacritic}/gu, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  }
  const operator = new RegExp(scope.operator, "i");
  const elements = snapshot.elements || [];
  const masters = elements.filter(x => x.type === "relation" && x.tags?.type === "route_master"
    && scope.modes.includes(x.tags.route_master) && operator.test(x.tags.operator || ""));
  const masterByChild = new Map(masters.flatMap(m => (m.members || [])
    .filter(x => x.type === "relation").map(x => [x.ref, m])));
  const variants = elements.filter(x => x.type === "relation" && x.tags?.type === "route"
    && scope.modes.includes(x.tags.route)
    && (operator.test(x.tags.operator || "") || masterByChild.has(x.id)));
  const routes = [], report = [];
  for (const [ref, expectation] of Object.entries(scope.lines)) {
    const candidates = variants.filter(r => (masterByChild.get(r.id)?.tags.ref || r.tags.ref) === ref)
      .map(r => {
        const parts = trackParts(r);
        const endpoints = [r.tags.from, r.tags.to].map(normalize);
        const expected = expectation.terminals.map(normalize);
        const terminalMatch = expected.every(e => endpoints.some(v => v.includes(e)));
        return {r, parts, km: length(parts) / 1000, stops: stops(r), terminalMatch};
      }).filter(c => c.parts.length);
    candidates.sort((a, b) => Number(b.terminalMatch) - Number(a.terminalMatch) || b.km - a.km || a.r.id - b.r.id);
    const chosen = candidates[0];
    const masterId = chosen && masterByChild.get(chosen.r.id)?.id;
    const listedColors = [...new Set(candidates.flatMap(({r}) => [
      color(masterByChild.get(r.id)?.tags.colour), color(r.tags.colour),
    ]).filter(Boolean))];
    const routeColor = expectation.color || (listedColors.length === 1 ? listedColors[0] : null);
    const issues = [];
    if (!chosen) issues.push("missing mapped track");
    if (chosen && !chosen.terminalMatch) issues.push("advertised terminals not found");
    if (chosen && chosen.parts.length > 1) issues.push("disconnected track parts");
    if (!routeColor) issues.push(listedColors.length ? "conflicting OSM colors" : "missing OSM color");
    report.push({ref, candidates: candidates.map(({r,parts,km,stops,terminalMatch}) => ({
      id:r.id, from:r.tags.from, to:r.tags.to, color:r.tags.colour, km, parts:parts.length,
      stations:stops.length, terminalMatch,
    })), chosen:chosen?.r.id, sourceColors:listedColors, color:routeColor, issues});
    if (issues.length) continue;
    routes.push({
      key: scope.system + "-line-" + ref.toLowerCase(), mode:"metro", system:scope.system,
      name:scope.name + " Line " + ref, style:{color:routeColor},
      geometry:{type:"LineString", coordinates:chosen.parts[0]},
      source:{type:"openstreetmap", relation:chosen.r.id, ...(masterId ? { routeMaster:masterId } : {}),
        timestamp:snapshot.osm3s?.timestamp_osm_base || null, stops:chosen.stops,
        terminals:[chosen.r.tags.from, chosen.r.tags.to]},
    });
  }
  return {routes, report};
}

const {values, positionals} = parseArgs({
  allowPositionals:true, options:{input:{type:"string"},out:{type:"string",default:"output/metro-routes"},apply:{type:"boolean"}},
});
if (positionals.length !== 1) throw Error("Usage: node migrations/import-metro-routes.mjs <system> [--input <overpass.json>] [--out <dir>] [--apply]");
const scopes = JSON.parse(await readFile(new URL("metro-sources.json", import.meta.url), "utf8"));
const system = positionals[0];
if (!Object.hasOwn(scopes, system)) throw Error("Unknown metro system: " + system);
const scope = {...scopes[system], system};
const bbox = scope.bbox.join(",");
const modes = "^(" + scope.modes.join("|") + ")$";
const query = '[out:json][timeout:60];(relation["type"="route"]["route"~"' + modes + '"](' + bbox + ');relation["type"="route_master"]["route_master"~"' + modes + '"](' + bbox + '););out geom;';
let snapshot;
if (values.input) snapshot = JSON.parse(await readFile(values.input, "utf8"));
else {
  const errors = [];
  for (const endpoint of ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"]) {
    try {
      const url = new URL(endpoint);
      url.searchParams.set("data", query);
      const response = await fetch(url, {
        headers:{Accept:"application/json", "User-Agent":"andrewzc-v4 metro routes importer"},
        signal:AbortSignal.timeout(45000),
      });
      if (!response.ok) {
        const sample = (await response.text()).replace(/\s+/g," ").slice(0,200);
        throw Error("HTTP " + response.status + " " + sample);
      }
      const payload = await response.json();
      if (!Array.isArray(payload.elements) || payload.remark) {
        throw Error("incomplete response: " + (payload.remark || "missing elements"));
      }
      snapshot = payload;
      break;
    } catch (error) {
      errors.push(endpoint + " " + error.message);
    }
  }
  if (!snapshot) throw Error("No Overpass snapshot received. " + errors.join(" | "));
}
if (!Array.isArray(snapshot.elements) || snapshot.remark) throw Error("Incomplete Overpass response: " + (snapshot.remark || "missing elements"));
const {routes, report} = buildMetroRoutes(snapshot, scope);
await mkdir(values.out, {recursive:true});
await writeFile(join(values.out, system + "-osm.json"), JSON.stringify(snapshot));
await writeFile(join(values.out, system + "-routes.json"), JSON.stringify(routes));
await writeFile(join(values.out, system + "-report.json"), JSON.stringify(report,null,2));
const features = routes.map(route => ({type:"Feature",geometry:route.geometry,
  properties:{name:route.name,color:route.style.color}}));
await writeFile(join(values.out, system + ".html"), `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Metro routes preview</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>body {margin:0;background:#111b26;color:#f5f8fc;font:16px system-ui}
header {padding:16px 24px} h1 {margin:0 0 8px} label {display:inline-block;margin:4px 14px 0 0}
#map {height:calc(100vh - 110px);min-height:320px;background:#1f2937}</style>
<header><h1 id="title"></h1><div id="legend"></div></header><main id="map"></main>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script><script>
const features = ${JSON.stringify(features).replace(/</g,"\\u003c")};
document.querySelector("#title").textContent = ${JSON.stringify(scope.name).replace(/</g,"\\u003c")};
const map = L.map("map").setView([${(scope.bbox[0]+scope.bbox[2])/2},${(scope.bbox[1]+scope.bbox[3])/2}],10);
L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",{
  maxZoom:19, attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; CARTO'
}).addTo(map);
const all = L.featureGroup();
for (const feature of features) {
  const layer = L.geoJSON(feature,{style:{weight:2.5,color:feature.properties.color}}).addTo(map);
  const name = document.createElement("span"); name.textContent = feature.properties.name;
  layer.bindTooltip(name);
  all.addLayer(layer);
  const label = document.createElement("label");
  const check = document.createElement("input"); check.type = "checkbox"; check.checked = true;
  check.addEventListener("change",()=>{ if(check.checked) layer.addTo(map); else map.removeLayer(layer); });
  const swatch = document.createElement("span");
  swatch.textContent = "━ "; swatch.style.color = feature.properties.color;
  label.append(check, swatch, feature.properties.name);
  document.querySelector("#legend").append(label);
}
if(all.getBounds().isValid()) map.fitBounds(all.getBounds().pad(0.08));
</script></html>`);
console.log(JSON.stringify({system, report},null,2));
if (routes.length !== Object.keys(scope.lines).length) process.exitCode = 1;
if (!values.apply || process.exitCode) process.exit();
await import("dotenv/config");
const {MongoClient} = await import("mongodb");
const client = new MongoClient(process.env.MONGODB_URI);
try {
  const db = client.db(process.env.MONGODB_DB || "andrewzc");
  const entry = await db.collection("entities").findOne({list:"metros",key:system,section:"done"});
  if (!entry) throw Error("Metro is not marked done: " + system);
  const collection = db.collection("routes");
  const existing = await collection.find({key:{$in:routes.map(r=>r.key)}}).toArray();
  if (existing.some(d=>d.mode!=="metro" || d.system!==system || d.source?.type!=="openstreetmap")) {
    throw Error("A proposed route key already belongs to a different source");
  }
  const result = await collection.bulkWrite(routes.map(route=>({updateOne:{
    filter:{key:route.key,mode:"metro",system,"source.type":"openstreetmap"},
    update:{$set:route},upsert:true,
  }})));
  console.log("Inserted " + result.upsertedCount + ", updated " + result.modifiedCount);
} finally { await client.close(); }
