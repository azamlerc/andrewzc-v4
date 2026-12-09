// andrewzc props cleanup <canonical-page> [--dryrun]

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BSON, MongoClient } from "mongodb";
import { computeKey, countryCodesFromIcons, simplify } from "../utilities.js";

const identityFields = { key: 1, name: 1, reference: 1, city: 1, link: 1, country: 1, icons: 1, props: 1 };
const encode = (doc) => BSON.EJSON.stringify(doc, { relaxed: false });
const legacyIdHash = (id) => createHash("sha256").update(String(id)).digest("hex");

function countryOf({ country, icons }) {
  return country || (Array.isArray(icons) ? countryCodesFromIcons(icons)[0] : undefined);
}

function hasVariant(prop, variant, prefixProp) {
  const entries = Array.isArray(prop) ? prop : prop?.[prefixProp];
  return Array.isArray(entries) && entries.some(item => simplify(item?.name) === simplify(variant));
}

async function loadReviewedMatches(canonicalKey) {
  const filename = encodeURIComponent(canonicalKey).replaceAll(".", "%2E");
  let contents;
  try {
    contents = await readFile(new URL(`./data/props-cleanup/${filename}.json`, import.meta.url), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  const matches = new Map();
  for (const [idHash, list, key, targetKey, variant] of JSON.parse(contents)) {
    if (!/^[0-9a-f]{64}$/.test(idHash) || !list || !key || !targetKey || matches.has(idHash)) {
      throw new Error(`Invalid reviewed match for ${list}/${key}`);
    }
    matches.set(idHash, { list, key, targetKey, variant });
  }
  return matches;
}

function findCanonical(row, pageKey, byName, tags, prefixProp) {
  const name = simplify(row.name);
  const variant = typeof row.name === "string" && row.name.match(/^(.+?)\s*\((.+?)\)$/);
  const baseName = variant ? simplify(variant[1]) : null;
  const names = new Set([name, baseName].filter(Boolean));
  const contexts = [row.reference, row.city].filter(Boolean).map(simplify);
  const country = countryOf(row);
  const matches = [];

  for (const candidateName of names) {
    const sharedName = candidateName === name;
    const keyFields = { ...row, name: sharedName ? row.name : variant[1] };
    const expectedKeys = new Set(
      [...new Set([row.reference, row.city])].map(reference => computeKey({ ...keyFields, reference }, tags))
    );
    for (const target of byName.get(candidateName) || []) {
      const targetCountry = countryOf(target);
      if (country && targetCountry && country !== targetCountry) continue;

      const targetContexts = [target.reference, target.city].filter(Boolean).map(simplify);
      const sameContext = targetContexts.some(context => contexts.includes(context));
      const sameLink = Boolean(row.link && row.link === target.link);
      const sameKey = (sharedName && target.key === row.key) || expectedKeys.has(target.key);
      // On reference-key pages a key made from a name alone does not disambiguate places.
      const nameOnlyKey = tags.includes("reference-key") && target.key === candidateName;
      const conflictingContext = contexts.length && targetContexts.length && !sameContext;
      if (!sameContext && !sameLink && (!sameKey || nameOnlyKey || conflictingContext)) continue;

      const prop = target.props?.[pageKey];
      const hasProp = sharedName ? prop != null : hasVariant(prop, variant[2], prefixProp);
      matches.push({ target, hasProp });
    }
  }

  if (!matches.length) return { status: "missing" };
  if (matches.length > 1) return { status: "ambiguous", keys: matches.map(({ target }) => target.key) };
  const [{ target, hasProp }] = matches;
  return hasProp ? { status: "eligible", target } : { status: "missing prop", keys: [target.key] };
}

function findReviewed(row, reviewed, byKey, prefixProp) {
  const { targetKey, variant } = reviewed;
  if (row.list !== reviewed.list || row.key !== reviewed.key) return { status: "reviewed source changed" };
  const targets = byKey.get(targetKey) || [];
  if (!targets.length) return { status: "missing", keys: [targetKey] };
  if (targets.length > 1) return { status: "ambiguous", keys: [targetKey] };
  const [target] = targets;
  const prop = target.props?.[row.list];
  const hasProp = variant ? hasVariant(prop, variant, prefixProp) : prop != null;
  return hasProp ? { status: "eligible", target } : { status: "missing prop", keys: [targetKey] };
}

export async function inspect(db, canonicalKey, session, reviewedMatches) {
  reviewedMatches ??= await loadReviewedMatches(canonicalKey);
  const pages = db.collection("pages");
  const entities = db.collection("entities");
  const canonical = await pages.findOne({ key: canonicalKey }, { session });
  if (!canonical || canonical.propertyOf) throw new Error(`Expected a canonical page: ${canonicalKey}`);

  const details = await pages.find({ propertyOf: canonicalKey, key: { $ne: canonicalKey } }, { session })
    .sort({ key: 1 }).toArray();
  const pageKeys = [...new Set(details.map(({ key }) => key))];
  if (pageKeys.some(key => typeof key !== "string" || !key)) throw new Error("A detail page has no valid key");
  if (!pageKeys.length) return new Map();

  const byPage = new Map(pageKeys.map(key => [key, []]));
  const pagesByKey = new Map(details.map(page => [page.key, page]));
  const tags = canonical.tags || [];
  const byName = new Map();
  const byKey = new Map();
  for await (const row of entities.find({ list: canonicalKey }, { projection: identityFields, session })) {
    const name = simplify(row.name);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(row);
    if (!byKey.has(row.key)) byKey.set(row.key, []);
    byKey.get(row.key).push(row);
  }

  const childParents = new Set(await pages.distinct("propertyOf", { propertyOf: { $in: pageKeys } }, { session }));
  const routeRefs = new Set();
  const routes = db.collection("routes");
  for await (const { stops } of routes.find({ "stops.list": { $in: pageKeys } }, { projection: { stops: 1 }, session })) {
    for (const stop of stops) routeRefs.add(JSON.stringify([stop.list, stop.key]));
  }

  const legacy = entities.find({ list: { $in: pageKeys } }, { promoteValues: false, session }).sort({ list: 1, key: 1, _id: 1 });
  for await (const row of legacy) {
    if (!byPage.has(row.list)) throw new Error(`Invalid legacy list on entity ${row._id}`);
    const reviewed = reviewedMatches.size ? reviewedMatches.get(legacyIdHash(row._id)) : undefined;
    const { prefixProp } = pagesByKey.get(row.list);
    const match = reviewed
      ? findReviewed(row, reviewed, byKey, prefixProp)
      : findCanonical(row, row.list, byName, tags, prefixProp);
    const inUse = childParents.has(row.list) || routeRefs.has(JSON.stringify([row.list, row.key]));
    byPage.get(row.list).push({ row, match, inUse });
  }
  return byPage;
}

async function saveBackups(byPage, root, canonicalKey) {
  const parent = resolve(root, encodeURIComponent(canonicalKey).replaceAll(".", "%2E"));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const directory = await mkdtemp(join(parent, `${timestamp}-`));

  for (const [pageKey, entries] of byPage) {
    const path = join(directory, `${encodeURIComponent(pageKey)}.json`);
    const json = entries.map(({ row }) => `${encode(row)}\n`).join("");
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(json);
      await file.sync();
    } finally {
      await file.close();
    }
    if (await readFile(path, "utf8") !== json) throw new Error(`Could not verify backup: ${path}`);
  }
  return directory;
}

function report(byPage, dryRun) {
  const eligibleByPage = new Map();
  let total = 0;
  let eligibleCount = 0;
  for (const [key, entries] of byPage) {
    const eligible = entries.filter(({ match, inUse }) => match.status === "eligible" && !inUse);
    total += entries.length;
    eligibleCount += eligible.length;
    if (eligible.length) eligibleByPage.set(key, eligible);
    console.log(`${key}: ${entries.length} legacy, ${eligible.length} eligible, ${entries.length - eligible.length} retained`);
    for (const { row, match, inUse } of entries) {
      if (match.status === "eligible" && !inUse) continue;
      const reasons = [match.status === "eligible" ? null : match.status, inUse ? "still referenced" : null].filter(Boolean);
      const candidates = match.keys?.length ? ` (${match.keys.join(", ")})` : "";
      console.log(`  ${row.key || row._id}: ${reasons.join(", ")}${candidates}`);
    }
  }
  const action = dryRun ? "would delete" : "eligible for deletion";
  console.log(`Total: ${total} legacy across ${byPage.size} detail pages, ${eligibleCount} ${action}, ${total - eligibleCount} retained`);
  return eligibleByPage;
}

async function deleteVerified(client, db, canonicalKey, eligibleByPage, reviewedMatches) {
  return client.withSession(session => session.withTransaction(async () => {
    const current = await inspect(db, canonicalKey, session, reviewedMatches);
    const entities = db.collection("entities");
    let deleted = 0;
    for (const [key, eligible] of eligibleByPage) {
      const currentById = new Map((current.get(key) || []).map(entry => [encode(entry.row._id), entry]));
      for (const { row, match } of eligible) {
        const live = currentById.get(encode(row._id));
        if (!live || live.inUse || live.match.status !== "eligible" ||
            encode(live.match.target._id) !== encode(match.target._id) || encode(live.row) !== encode(row)) {
          throw new Error(`Cleanup changed after backup for ${key}/${row.key}. Re-run the preview.`);
        }
      }

      const result = await entities.deleteMany({ list: key, _id: { $in: eligible.map(({ row }) => row._id) } }, { session });
      if (result.deletedCount !== eligible.length) throw new Error(`Unexpected deletion count for ${key}`);
      deleted += result.deletedCount;
    }
    return deleted;
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }));
}

export async function cleanup(client, db, canonicalKey, { dryRun, backupRoot = "backup" }) {
  const reviewedMatches = await loadReviewedMatches(canonicalKey);
  const byPage = await inspect(db, canonicalKey, undefined, reviewedMatches);
  const eligible = report(byPage, dryRun);
  if (!byPage.size) return;

  const directory = await saveBackups(byPage, backupRoot, canonicalKey);
  console.log(`Backup: ${directory}`);
  if (dryRun || !eligible.size) return;

  const deleted = await deleteVerified(client, db, canonicalKey, eligible, reviewedMatches);
  console.log(`Deleted ${deleted} backed-up entities`);
}

export async function run(args) {
  const positional = args.filter(arg => !arg.startsWith("--"));
  if (positional.length !== 1 || args.some(arg => arg.startsWith("--") && arg !== "--dryrun")) {
    throw new Error("Usage: node andrewzc.js props cleanup <canonical-page> [--dryrun]");
  }
  if (!process.env.MONGODB_URI) throw new Error("Missing MONGODB_URI in environment");

  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await cleanup(client, client.db(process.env.MONGODB_DB || "andrewzc"), positional[0], {
      dryRun: args.includes("--dryrun"),
    });
  } finally {
    await client.close();
  }
}
