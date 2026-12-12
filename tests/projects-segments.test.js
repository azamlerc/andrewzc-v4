import { test } from "node:test";
import assert from "node:assert/strict";

process.env.MONGODB_URI ||= "mongodb://localhost:27017";
const seg = await import("../commands/projects-segments.js");
const routes = await import("../commands/projects-routes.js");

test("line tokens normalise prefixes, colours and multi-line labels", () => {
  assert.deepEqual(seg.lineTokens("Line 4"), ["4"]);
  assert.deepEqual(seg.lineTokens("M1B"), ["1b"]);
  assert.deepEqual(seg.lineTokens("Green Line"), ["green"]);
  assert.deepEqual(seg.lineTokens("MRT Blue Line"), ["blue"]);
  assert.deepEqual(seg.lineTokens("Lines 9/11/50"), ["9", "11", "50"]);
  assert.deepEqual(seg.lineTokens("Lines 9, 12 & 16"), ["9", "12", "16"]);
});

test("route tokens drop multi-word city names", () => {
  assert.equal(seg.routeToken({ name: "Den Haag Tram 1", system: "den-haag" }), "1");
  assert.equal(seg.routeToken({ name: "Zürich Tram 4", system: "zurich" }), "4");
  assert.equal(seg.routeToken({ name: "Bengaluru Line Purple", system: "bengaluru" }), "purple");
});

test("system aliases map city spellings to route systems", () => {
  assert.equal(seg.systemName("Milano"), "milan");
  assert.equal(seg.systemName("Donostia/San Sebastián"), "san sebastian");
  assert.equal(seg.systemName("Wrocław"), "wroclaw");
});

const line = [[0, 0], [0.01, 0], [0.02, 0], [0.03, 0]];

test("slice clips between projected endpoints in either order", () => {
  const a = seg.project(line, [0.005, 0.0001]), b = seg.project(line, [0.025, -0.0001]);
  const forward = seg.slice(line, a, b), backward = seg.slice(line, b, a);
  assert.deepEqual(forward, backward);
  assert.equal(forward.length, 4);
  assert.ok(Math.abs(seg.length(forward) - seg.distance([0.005, 0], [0.025, 0])) < 1);
});

test("matchProject rejects a pin far from the line and accepts nearby stations", () => {
  const route = { key: "x-tram-line-1", name: "X Tram 1", system: "x", mode: "tram", geometry: { type: "LineString", coordinates: line } };
  const project = { line: "Tram 1", type: "tram", start: "Alpha", end: "Omega" };
  const stationList = [{ id: 1, names: ["alpha"], coord: [0.005, 0.0002] }, { id: 2, names: ["omega"], coord: [0.025, 0.0002] }];
  const ok = seg.matchProject(project, [route], { start: { stationList, pins: new Map() }, end: { stationList, pins: new Map() } });
  assert.equal(ok.ok, true);
  const far = seg.matchProject(project, [route], { start: { stationList: [], pins: new Map([["alpha", [{ coord: [0.005, 0.05] }]]]) }, end: { stationList, pins: new Map() } });
  assert.match(far.reason, /from line/);
});

test("stitch joins reversed and out-of-order ways", () => {
  const ways = [[[1, 0], [2, 0]], [[3, 0], [2, 0]], [[0, 0], [1, 0]]];
  assert.deepEqual(routes.stitch(ways), [[[0, 0], [1, 0], [2, 0], [3, 0]]]);
});

test("simplifyLine keeps endpoints and drops collinear points", () => {
  assert.deepEqual(routes.simplifyLine([[0, 0], [0.001, 0], [0.002, 0]]), [[0, 0], [0.002, 0]]);
});
