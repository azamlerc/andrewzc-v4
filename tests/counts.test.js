import test from "node:test";
import assert from "node:assert/strict";
import { plan, validate, report, applyPlan, parseOptions } from "../commands/counts-update.js";
import { infoboxCounts, firstNumber, compare, metroTable } from "../commands/counts-check.js";

const entities = [
  { _id: 1, key: "a", name: "Alpha", size: 50 },
  { _id: 2, key: "b", name: "Beta", size: 60 },
  { _id: 3, key: "c", name: "Gamma" },
];
const src = "https://en.wikipedia.org/wiki/X";

test("increases rerank, and blank counts rank last", () => {
  const rows = plan(entities, { a: { size: 70, source: src } });
  assert.deepEqual(rows.map(r => [r.key, r.oldRank, r.newRank]), [["a", 2, 1], ["b", 1, 2], ["c", 3, 3]]);
});

test("decreases need a reason; bad entries are refused", () => {
  assert.match(validate(entities, { b: { size: 40, source: src } })[0], /decrease/);
  assert.deepEqual(validate(entities, { b: { size: 40, source: src, decrease: "Closure" } }), []);
  assert.equal(validate(entities, { z: { size: 1, source: src }, a: { size: 0, source: "x" } }).length, 4);
  assert.throws(() => plan(entities, { b: { size: 40, source: src } }), /decrease/);
});

test("report lists reviewed rows without mid-dots", () => {
  const text = report("metros", "2026-12-03", plan(entities, { a: { size: 70, source: src, note: "a|b" } }), "Preview.");
  assert.match(text, /^# Metros station counts, 2026-12-03/);
  assert.match(text, /\| Alpha \| 50 \| 70 \| 1 \| \+1 \| \[Source\]\(<https:\/\/en.wikipedia.org\/wiki\/X>\) a\\\|b \|/);
  assert.ok(!text.includes("·") && !text.includes("| Beta |"));
});

function fake(matched, stored) {
  return { ops: null,
    async bulkWrite(ops) { this.ops = ops; return { matchedCount: matched ?? ops.length }; },
    find() { return { toArray: async () => stored } } };
}

test("apply guards on the old size, drops the duplicate props and verifies", async () => {
  const rows = plan(entities, { a: { size: 70, source: src } });
  const c = fake(undefined, [{ key: "a", size: 70 }]);
  assert.equal(await applyPlan(c, rows), 1);
  assert.deepEqual(c.ops[0].updateOne, { filter: { _id: 1, size: 50 }, update: { $set: { size: 70 }, $unset: { "props.stations": "", "props.stops": "" } } });
  await assert.rejects(applyPlan(fake(0, []), rows), /matched/);
  await assert.rejects(applyPlan(fake(undefined, [{ key: "a", size: 50 }]), rows), /Verification/);
});

test("a link in the entry is written with the size", async () => {
  const rows = plan(entities, { b: { size: 60, source: src, link: "https://en.wikipedia.org/wiki/Y" } });
  const c = fake(undefined, [{ key: "b", size: 60 }]);
  assert.equal(await applyPlan(c, rows), 1);
  assert.deepEqual(c.ops[0].updateOne.update.$set, { size: 60, link: "https://en.wikipedia.org/wiki/Y" });
  assert.match(validate(entities, { a: { size: 60, source: src, link: "nope" } })[0], /link/);
});

test("options", () => {
  assert.equal(parseOptions(["trams", "c.json", "--apply"]).apply, true);
  assert.throws(() => parseOptions(["buses", "c.json"]), /Usage/);
});

test("infobox parsing", () => {
  const html = `<table class="infobox"><tr><th>Number of stations</th><td>472 (MTA total count)<sup class="reference">[1]</sup> 423 if complexes</td></tr>
    <tr><th>Line length</th><td>399 km</td></tr></table>`;
  assert.deepEqual(infoboxCounts(html), ["472 (MTA total count) 423 if complexes"]);
  assert.deepEqual(infoboxCounts(`<table class="infobox"><tr><th>Nombre de stations</th><td>60</td></tr></table>`), ["60"]);
  assert.equal(firstNumber("Operational: 1,046 Under construction: 26"), 1046);
  assert.equal(compare({ size: 46 }, "Operational: 46"), "same");
  assert.equal(compare({ size: 270 }, "284"), "higher");
  assert.equal(compare({ size: 541 }, "401 541"), "lower");
  assert.equal(compare({}, "none"), "missing");
});

test("metro table parsing follows row spans", () => {
  const html = `<table class="wikitable"><tr><th>Name</th><th>City</th><th>Country</th><th>Opened</th><th>Expanded</th><th>Stations</th><th>Length</th><th>Riders</th></tr>
    <tr><td><a href="/wiki/Tokyo_Metro">Tokyo Metro</a></td><td rowspan="2">Tokyo</td><td rowspan="2">Japan</td><td>1927</td><td>2020</td><td>142<sup>[a]</sup></td><td>195</td><td>1</td></tr>
    <tr><td><a href="/wiki/Toei_Subway">Toei Subway</a></td><td>1960</td><td>2002</td><td>99</td><td>109</td><td>1</td></tr></table>`;
  assert.deepEqual(metroTable(html), [{ title: "Tokyo Metro", stations: 142 }, { title: "Toei Subway", stations: 99 }]);
});
