import test from "node:test";
import assert from "node:assert/strict";
import { normName, countStops, bbox, query } from "../commands/counts-osm.js";

test("names drop platform, direction and request-stop suffixes but keep numbered stops", () => {
  assert.equal(normName("Rondo Starołęka 01"), "rondo starołeka");
  assert.equal(normName("Plac Wolności B"), "plac wolnosci");
  assert.equal(normName("Brama nr 4"), "brama nr 4");
  assert.equal(normName("Hauptbahnhof, Bahnsteig 2"), "hauptbahnhof");
  assert.equal(normName("IREG stop (=> Piața Energiei)"), "ireg");
});

const node = (id, name, lat, lon, tags = {}) => ({ type: "node", id, lat, lon, tags: { railway: "tram_stop", name, ...tags } });

test("a roundabout of same-named stops counts once; distant namesakes count twice; bus stops never count", () => {
  const data = { elements: [
    node(1, "Rondo Starołęka", 52.3800, 16.9600), node(2, "Rondo Starołęka", 52.3805, 16.9610),
    node(3, "Rondo Starołęka", 52.3795, 16.9612), node(4, "Rondo Starołęka", 52.3802, 16.9590),
    node(5, "86 St", 52.40, 16.90), node(6, "86 St", 52.45, 16.95),
    { type: "node", id: 7, lat: 52.38, lon: 16.96, tags: { highway: "bus_stop", name: "Bus only" } },
    { type: "node", id: 8, lat: 52.39, lon: 16.97, tags: { railway: "tram_stop", name: "Zajezdnia Głogowska" } },
  ] };
  const r = countStops(data);
  assert.equal(r.count, 3);
  assert.deepEqual(r.repeatedNames, ["86 st ×2"]);
});

test("stop areas and IFOPT ids merge platforms beyond 300 m", () => {
  const data = { elements: [
    node(1, "Hbf", 50.0, 8.0, { "ref:IFOPT": "de:06412:10:1:1" }), node(2, "Hbf", 50.004, 8.0, { "ref:IFOPT": "de:06412:10:2:1" }),
  ] };
  assert.equal(countStops(data).count, 1);
});

test("generic platform names take the stop area name; refs keep only matching lines", () => {
  const data = { elements: [
    { type: "node", id: 1, lat: 48.8, lon: 2.3, tags: { railway: "tram_stop", name: "Direction Porte de Versailles" } },
    { type: "node", id: 2, lat: 48.8001, lon: 2.3, tags: { railway: "tram_stop", name: "Voie 2TT" } },
    { type: "relation", id: 9, tags: { public_transport: "stop_area", name: "Desnouettes" }, members: [{ type: "node", ref: 1 }, { type: "node", ref: 2 }] },
    { type: "relation", id: 10, tags: { route: "tram", ref: "T3a" }, members: [{ type: "node", ref: 1, role: "stop" }] },
    { type: "relation", id: 11, tags: { route: "tram", name: "Horse-Drawn Streetcars" }, members: [{ type: "node", ref: 3, role: "stop" }] },
    { type: "node", id: 3, lat: 48.87, lon: 2.78, tags: { railway: "tram_stop", name: "Town Square" } },
  ] };
  assert.equal(countStops(data).count, 2);
  assert.equal(countStops(data, { refs: "^T\\d" }).count, 1);
});

test("scopes", () => {
  assert.deepEqual(bbox({ bbox: [1, 2, 3, 4] }), [1, 2, 3, 4]);
  assert.match(query({ area: "Toruń" }), /area\["name"="Toruń"\]/);
  assert.match(query({ around: [16.9, 52.4, 10], lr: true }), /light_rail/);
});
