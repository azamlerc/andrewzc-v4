// One-shot cleanup after the 2026-12-03 station-count run.
//
// `size` is the only station count. This removes the duplicate props.stations
// and props.stops copies, and the `order` field that run stored on every
// metros, light-rail and trams entity (the pages sort by -size; nothing reads it).
//
// Run:  node migrations/station-counts-cleanup.js [--dryrun]
import "dotenv/config";
import { MongoClient } from "mongodb";

const dryRun = process.argv.includes("--dryrun");
const filter = { list: { $in: ["metros", "light-rail", "trams"] },
  $or: [{ order: { $exists: true } }, { "props.stations": { $exists: true } }, { "props.stops": { $exists: true } }] };

const client = new MongoClient(process.env.MONGODB_URI);
try {
  const entities = client.db(process.env.MONGODB_DB || "andrewzc").collection("entities");
  const count = await entities.countDocuments(filter);
  console.log(`${count} entities have order, props.stations or props.stops`);
  if (!dryRun && count) {
    const result = await entities.updateMany(filter, { $unset: { order: "", "props.stations": "", "props.stops": "" } });
    console.log(`Updated ${result.modifiedCount}`);
  }
} finally {
  await client.close();
}
