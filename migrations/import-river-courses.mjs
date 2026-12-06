#!/usr/bin/env node
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    apply: { type: "boolean" },
    river: { type: "string", multiple: true },
    tolerance: { type: "string", default: "500" },
  },
});
const tolerance = Number(values.tolerance);
if (positionals.length !== 1 || !values.river?.length || !Number.isFinite(tolerance) || tolerance <= 0) {
  throw new Error("Usage: node migrations/import-river-courses.mjs <layer.shp> --river <key:QID> [--river <key:QID> ...] [--tolerance <meters>] [--apply]");
}

const selection = new Map();
for (const value of values.river) {
  const match = /^([a-z0-9][a-z0-9-]*):(Q[1-9]\d*)$/.exec(value);
  if (!match || selection.has(match[1])) throw new Error(`Invalid or duplicate --river value: ${value}`);
  selection.set(match[1], match[2]);
}
const worker = fileURLToPath(new URL("river-courses.py", import.meta.url));
const courses = JSON.parse(execFileSync("python3", [worker, positionals[0], String(tolerance)], {
  input: JSON.stringify(Object.fromEntries(selection)),
  encoding: "utf8",
}));

if (!process.env.MONGODB_URI) throw new Error("Missing MONGODB_URI in environment");
const client = new MongoClient(process.env.MONGODB_URI);
try {
  const db = client.db(process.env.MONGODB_DB || "andrewzc");
  const entities = await db.collection("entities").find(
    { list: "rivers", key: { $in: [...selection.keys()] } },
    { projection: { _id: 0, key: 1, name: 1, been: 1, wikidata: 1 } },
  ).toArray();
  const routes = [...selection].map(([key, qid]) => {
    const matches = entities.filter(entity => entity.key === key);
    const [entity] = matches;
    if (matches.length !== 1 || !entity.name || typeof entity.been !== "boolean") {
      throw new Error(`Expected one named river entry with a boolean been field for ${key}`);
    }
    if (entity.wikidata && entity.wikidata !== qid) throw new Error(`Wikidata ID differs for ${key}`);
    return { key: `river-${key}`, mode: "river", name: entity.name, been: entity.been,
      entity: { list: "rivers", key }, ...courses[key] };
  });
  const collection = db.collection("routes");
  const existing = await collection.find({ key: { $in: routes.map(route => route.key) } }).toArray();
  for (const route of routes) {
    const matches = existing.filter(current => current.key === route.key);
    if (matches.length > 1 || matches.some(current =>
      current.mode !== "river" || current.source?.name !== "Natural Earth" ||
      !isDeepStrictEqual(current.entity, route.entity))) {
      throw new Error(`Route key ${route.key} already belongs to a different record`);
    }
  }
  const pending = routes.filter(route => {
    const current = existing.find(doc => doc.key === route.key);
    return !current || Object.entries(route).some(([field, value]) => !isDeepStrictEqual(current[field], value));
  });
  console.log(`${routes.length} selected, ${pending.length} to insert or update.`);
  if (values.apply && pending.length) {
    const result = await collection.bulkWrite(pending.map(route => ({ updateOne: {
      filter: { key: route.key, mode: "river", "source.name": "Natural Earth",
        "entity.list": "rivers", "entity.key": route.entity.key },
      update: { $set: route }, upsert: true,
    } })));
    console.log(`Inserted ${result.upsertedCount}, updated ${result.modifiedCount}.`);
  } else if (!values.apply) {
    for (const route of pending) console.log(route.key, route.source.wikidata, `been=${route.been}`);
  }
} finally {
  await client.close();
}
