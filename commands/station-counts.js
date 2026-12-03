// Run from the repository root. See andrewzc-context/station-counts-workflow.md.
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const countsAsSize = value => Number.isSafeInteger(value) && value > 0;
const collator = new Intl.Collator("en");

function rank(entities) {
  return [...entities].sort((a, b) =>
    (countsAsSize(b.size) ? b.size : 0) - (countsAsSize(a.size) ? a.size : 0) ||
    collator.compare(a.name, b.name) || collator.compare(a.key, b.key)
  ).map((entity, index) => ({ ...entity, order: index + 1 }));
}

function plan(entities, counts) {
  const keys = new Set(entities.map(({ key }) => key));
  if (keys.size !== entities.length) throw new Error("Duplicate entity keys");
  for (const [key, record] of Object.entries(counts)) {
    if (!keys.has(key) || !record || !countsAsSize(record.size) ||
        !/^https?:\/\//.test(record.source ?? "")) {
      throw new Error("Invalid sourced count for " + key);
    }
  }
  const baseline = rank(entities);
  const old = new Map(baseline.map(entity => [entity.key, entity]));
  const final = rank(entities.map(entity => ({
    ...entity,
    size: Object.hasOwn(counts, entity.key) ? counts[entity.key].size : entity.size
  })));
  const changes = final.filter(entity => {
    const before = old.get(entity.key);
    return before.order !== entity.order || before.size !== entity.size;
  }).map(entity => ({
    ...entity, oldSize: old.get(entity.key).size, oldOrder: old.get(entity.key).order
  }));
  return { baseline, final, changes };
}

const projection = { key: 1, name: 1, size: 1, order: 1, "props.stations": 1 };
const guard = value => value === undefined ? { $exists: false } : value;

async function writePhase(collection, filter, previous, next, refreshCounts) {
  const before = new Map(previous.map(entity => [entity.key, entity]));
  const ops = [];
  for (const target of next) {
    const old = before.get(target.key);
    const fields = {};
    if (old.order !== target.order) fields.order = target.order;
    if (refreshCounts && old.size !== target.size) fields.size = target.size;
    if (refreshCounts && Object.hasOwn(old.props ?? {}, "stations") &&
        countsAsSize(target.size) && old.props.stations !== target.size) {
      fields["props.stations"] = target.size;
    }
    if (Object.keys(fields).length) ops.push({ updateOne: {
      filter: { _id: old._id, size: guard(old.size), order: guard(old.order),
        "props.stations": guard(old.props?.stations) },
      update: { $set: fields }
    } });
  }
  if (ops.length) {
    const written = await collection.bulkWrite(ops, { ordered: false });
    if (written.matchedCount !== ops.length) {
      throw new Error("Some records changed during the write. Inspect the saved baseline and live data.");
    }
  }
  const expected = new Map(next.map(entity => [entity.key, entity]));
  const actual = await collection.find(filter, { projection }).toArray();
  if (actual.length !== expected.size || actual.some(entity => {
    const target = expected.get(entity.key);
    return !target || target.size !== entity.size || target.order !== entity.order ||
      (refreshCounts && Object.hasOwn(target.props ?? {}, "stations") &&
        countsAsSize(target.size) && entity.props?.stations !== target.size);
  })) throw new Error("Database verification failed. Inspect the saved baseline and live data.");
  return actual;
}

function markdown(list, date, result, counts, applied) {
  const lines = [
    "# Station counts for " + list + " on " + date, "",
    (applied ? "Verified database update." : "Preview.") +
      " Ranked " + result.final.length + " systems.", "",
    "| System | Old count | New count | Old rank | New rank | Rank change | Source |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |"
  ];
  for (const row of result.changes) {
    const change = row.oldOrder - row.order;
    const source = counts[row.key]?.source;
    lines.push("| " + [
      row.name.replaceAll("|", "\\|"), row.oldSize ?? "—", row.size ?? "—",
      row.oldOrder, row.order, change > 0 ? "+" + change : change,
      row.oldSize !== row.size && source ? "[Source](" + source + ")" : ""
    ].join(" | ") + " |");
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      counts: { type: "string" }, snapshot: { type: "string" },
      apply: { type: "boolean" }, output: { type: "string" }
    }
  });
  const [list] = positionals;
  if (positionals.length !== 1 || !["metros", "light-rail", "trams"].includes(list) ||
      (values.apply && (values.snapshot || !values.output))) {
    throw new Error("Usage: node commands/station-counts.js <metros|light-rail|trams> [--counts counts.json] [--snapshot entities.json] [--output report.md] [--apply]");
  }
  const readJson = async path => JSON.parse(await readFile(path, "utf8"));
  const counts = values.counts ? await readJson(values.counts) : {};
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Brussels" }).format();
  const filter = { list };
  let client;
  try {
    let entities, collection;
    if (values.snapshot) {
      entities = await readJson(values.snapshot);
    } else {
      await import("dotenv/config");
      const { MongoClient } = await import("mongodb");
      if (!process.env.MONGODB_URI) throw new Error("Set MONGODB_URI or supply --snapshot");
      client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
      collection = client.db(process.env.MONGODB_DB || "andrewzc").collection("entities");
      entities = await collection.find(filter, { projection }).toArray();
    }
    if (!entities.length) throw new Error("No records for " + list);
    const result = plan(entities, counts);
    if (values.apply) {
      await writeFile(values.output + ".before.json", JSON.stringify(entities, null, 2) + "\n", { flag: "wx" });
      const current = await writePhase(collection, filter, entities, result.baseline, false);
      await writePhase(collection, filter, current, result.final, true);
    }
    const report = markdown(list, date, result, counts, values.apply);
    if (values.output) await writeFile(values.output, report, { flag: "wx" });
    else process.stdout.write(report);
  } finally {
    await client?.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
