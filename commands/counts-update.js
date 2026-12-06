// Apply researched station or stop counts to metros, light-rail or trams.
//
// `size` is the single source of truth for a system's station count. The page
// sorts by it and ranks are derived from it, so nothing else is stored.
// Counts never go down unless the entry says why (a closure, for example).
// Preview unless --apply.
//
// Usage: node andrewzc.js counts update <list> <counts.json> [--report <file.md>] [--apply]
//
// counts.json is keyed by entity key:
//   { "xian": { "size": 285, "source": "https://en.wikipedia.org/wiki/Xi%27an_Metro", "note": "Infobox" },
//     "washington": { "size": 7, "source": "https://…", "decrease": "Line closed in 2026" } }
// An optional "link" replaces the entity's link, for when it pointed at the wrong page.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { MongoClient } from "mongodb";

export const LISTS = { metros: "Metros", "light-rail": "Light rail", trams: "Trams" };
const collator = new Intl.Collator("en");
const isCount = value => Number.isSafeInteger(value) && value > 0;

export function parseOptions(args) {
  const [list, file, ...rest] = args;
  const options = { list, file, apply: false, report: null };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--apply") options.apply = true;
    else if (flag === "--dryrun") continue;
    else if (flag === "--report") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --report");
      options.report = resolve(value);
    } else throw new Error(`Unknown counts update option ${flag}`);
  }
  if (!LISTS[list] || !file) throw new Error("Usage: andrewzc counts update <metros|light-rail|trams> <counts.json> [--report <file.md>] [--apply]");
  return options;
}

// Rank 1 is the largest system; systems without a count go last.
export function rank(entities) {
  const sorted = [...entities].sort((a, b) =>
    (isCount(b.size) ? b.size : 0) - (isCount(a.size) ? a.size : 0) ||
    collator.compare(a.name ?? "", b.name ?? "") || collator.compare(a.key, b.key));
  return new Map(sorted.map(({ key }, i) => [key, i + 1]));
}

export function validate(entities, counts) {
  const byKey = new Map(entities.map(entity => [entity.key, entity]));
  const errors = [];
  for (const [key, entry] of Object.entries(counts)) {
    const entity = byKey.get(key);
    if (!entity) { errors.push(`${key}: not in the list`); continue; }
    if (!isCount(entry?.size)) errors.push(`${key}: size must be a positive integer`);
    if (!/^https?:\/\/\S+$/.test(entry?.source ?? "")) errors.push(`${key}: source must be a URL`);
    if (entry?.link !== undefined && !/^https?:\/\/\S+$/.test(entry.link)) errors.push(`${key}: link must be a URL`);
    if (isCount(entity.size) && entry?.size < entity.size && !entry.decrease) {
      errors.push(`${key}: ${entity.size} → ${entry.size} is a decrease; add "decrease" with the reason (a closure, for example)`);
    }
  }
  return errors;
}

export function plan(entities, counts) {
  if (new Set(entities.map(e => e.key)).size !== entities.length) throw new Error("Duplicate entity keys");
  const errors = validate(entities, counts);
  if (errors.length) throw new Error(`Invalid counts:\n  ${errors.join("\n  ")}`);
  const before = rank(entities);
  const updated = entities.map(entity => ({ ...entity, oldSize: entity.size, size: counts[entity.key]?.size ?? entity.size }));
  const after = rank(updated);
  return updated
    .map(row => ({ ...row, oldRank: before.get(row.key), newRank: after.get(row.key), entry: counts[row.key] }))
    .sort((a, b) => a.newRank - b.newRank);
}

const cell = value => String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
const shown = value => (value == null ? "—" : String(value));
const signed = n => (n > 0 ? `+${n}` : String(n));

export function report(list, date, rows, status) {
  const changed = rows.filter(row => row.oldSize !== row.size);
  const reviewed = rows.filter(row => row.entry);
  const lines = [
    `# ${LISTS[list]} station counts, ${date}`, "",
    status, "",
    `Reviewed ${reviewed.length} of ${rows.length} systems. ${changed.length} counts changed. Positive movement means the system moved up the list.`, "",
    "| System | Before | After | Rank | Movement | Source |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    ...reviewed.map(row => {
      const { source, note, decrease } = row.entry;
      const text = [`[Source](<${source}>)`, note && cell(note), decrease && `Decrease: ${cell(decrease)}`].filter(Boolean).join(" ");
      return `| ${cell(row.name)} | ${shown(row.oldSize)} | ${shown(row.size)} | ${row.newRank} | ${signed(row.oldRank - row.newRank)} | ${text} |`;
    }),
  ];
  return lines.join("\n") + "\n";
}

export async function applyPlan(collection, rows) {
  const changed = rows.filter(row => row.oldSize !== row.size || (row.entry?.link && row.entry.link !== row.link));
  if (!changed.length) return 0;
  const result = await collection.bulkWrite(changed.map(row => ({
    updateOne: {
      // Guard on the old size so a concurrent edit is never overwritten.
      filter: { _id: row._id, size: row.oldSize ?? { $exists: false } },
      update: { $set: { size: row.size, ...(row.entry?.link && { link: row.entry.link }) }, $unset: { "props.stations": "", "props.stops": "" } },
    },
  })), { ordered: false });
  if (result.matchedCount !== changed.length) {
    throw new Error(`Only ${result.matchedCount} of ${changed.length} rows matched. Something changed during the run; re-run the preview.`);
  }
  const keys = changed.map(row => row.key);
  const stored = new Map((await collection.find({ _id: { $in: changed.map(row => row._id) } }, { projection: { key: 1, size: 1 } }).toArray()).map(row => [row.key, row.size]));
  const wrong = changed.filter(row => stored.get(row.key) !== row.size).map(row => row.key);
  if (wrong.length) throw new Error(`Verification failed for ${wrong.join(", ")} (of ${keys.length})`);
  return changed.length;
}

export async function run(args) {
  const options = parseOptions(args);
  const counts = JSON.parse(await readFile(resolve(options.file), "utf8"));
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    const collection = client.db(process.env.MONGODB_DB || "andrewzc").collection("entities");
    const entities = await collection.find({ list: options.list }, { projection: { key: 1, name: 1, size: 1, link: 1 } }).toArray();
    if (!entities.length) throw new Error(`No entities for ${options.list}`);
    const rows = plan(entities, counts);
    const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Brussels" }).format();
    let status = "Preview. Nothing was written.";
    if (options.apply) {
      if (options.report) {
        await mkdir(dirname(options.report), { recursive: true });
        await writeFile(`${options.report}.before.json`, JSON.stringify(entities, null, 2) + "\n", { flag: "wx" });
      }
      const n = await applyPlan(collection, rows);
      status = `Applied ${n} changes and verified them in Atlas.`;
    }
    const text = report(options.list, date, rows, status);
    if (options.report) {
      await mkdir(dirname(options.report), { recursive: true });
      await writeFile(options.report, text, { flag: options.apply ? "wx" : "w" });
      console.log(`${status} Report: ${options.report}`);
    } else process.stdout.write(text);
  } finally {
    await client.close();
  }
}
