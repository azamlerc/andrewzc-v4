// Read-only preview using local OpenStreetMap PBF extracts and saved route IDs.
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { simplify } from "../utilities.js";

const SAN_SEBASTIAN_SYSTEMS = new Set(["donostia", "san sebastian", "donostia san sebastian", "san sebastian donostia"]);
const supportedModes = ["metro", "tram", "light-rail", "suburban", "monorail", "people-mover"];

function systemName(value) {
  const name = simplify(value).replaceAll("ł", "l").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return SAN_SEBASTIAN_SYSTEMS.has(name) ? "san sebastian" : name;
}

function extractPaths(args) {
  const paths = new Map();
  const systems = new Set();
  if (!args.length) throw new Error("Usage: node andrewzc.js projects gis-preview SYSTEM=EXTRACT.osm.pbf [...]");
  for (const arg of args) {
    const match = /^([^=]+)=(.+\.pbf)$/i.exec(arg);
    if (!match) throw new Error(`Expected SYSTEM=EXTRACT.osm.pbf, got ${arg}`);
    const system = systemName(match[1]);
    if (!system || systems.has(system)) throw new Error(`Invalid or repeated system: ${match[1]}`);
    const path = realpathSync(match[2]);
    if (!statSync(path).isFile()) throw new Error(`Not an extract file: ${path}`);
    systems.add(system);
    if (!paths.has(path)) paths.set(path, []);
    paths.get(path).push(system);
  }
  return paths;
}

async function preview(paths) {
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    const db = client.db(process.env.MONGODB_DB || "andrewzc");
    const today = new Date().toISOString().slice(0, 10);
    const [projects, routes] = await Promise.all([
      db.collection("entities").find({
        list: "projects", location: null, start: { $type: "string" }, end: { $type: "string" },
        line: { $type: "string" }, prefix: { $regex: /^\d{4}-\d{2}-\d{2}$/, $lte: today },
      }, { projection: { _id: 0, key: 1, reference: 1, city: 1, type: 1, start: 1, end: 1, line: 1, prefix: 1 } }).toArray(),
      db.collection("routes").find({ "source.type": "openstreetmap", mode: { $in: supportedModes } },
        { projection: { _id: 0, key: 1, system: 1, mode: 1, "source.relations": 1, "source.relation": 1 } }).toArray(),
    ]);
    const extracts = [...paths].map(([path, systems]) => ({ path, systems: systems.map(system => ({
      system,
      projects: projects.filter(project => systemName(project.reference || project.city) === system
        && project.start.trim() && project.end.trim() && project.line.trim()),
      routes: routes.filter(route => systemName(route.system) === system).flatMap(route =>
        [...new Set([...(Array.isArray(route.source.relations) ? route.source.relations : []), route.source.relation])]
          .filter(id => Number.isSafeInteger(id) && id > 0)
          .map(id => ({ id, key: route.key, mode: route.mode }))),
    })) }));
    const parser = fileURLToPath(new URL("./read-project-gis-extracts.py", import.meta.url));
    const run = spawnSync(process.env.PROJECT_GIS_PYTHON || "python3", [parser], {
      input: JSON.stringify(extracts), encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      env: { PATH: process.env.PATH, PYTHONPATH: process.env.PYTHONPATH },
    });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(run.stderr.trim() || "OSM extract reader failed");
    process.stdout.write(run.stdout);
  } finally {
    await client.close();
  }
}

export async function run(args) {
  try {
    await preview(extractPaths(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
