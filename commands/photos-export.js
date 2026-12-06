// Metadata-only Photos -> local photos.photos. Never uses MONGODB_URI or Atlas.
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MongoClient, BSON } from 'mongodb';
import { normalizePhoto, photoUpsert } from '../photos-cache.js';

export function parseOptions(args, dryRun = false) {
  const options = { library: join(homedir(), 'Pictures/Photos Library.photoslibrary'), out: resolve('output/photos-export'),
    since: null, reconcile: false, dryRun, full: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (['--library','--out','--since'].includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      if (flag === '--since') options.since = value;
      else options[flag.slice(2)] = resolve(value);
    } else if (flag === '--full') options.full = true;
    else if (flag === '--reconcile') options.reconcile = true;
    else if (flag === '--dryrun') options.dryRun = true;
    else throw new Error(`Unknown photos export option: ${flag}`);
  }
  if (options.since && (!/^\d{4}-\d\d-\d\d$/.test(options.since)
    || !Number.isFinite(Date.parse(options.since + 'T00:00:00Z'))
    || new Date(options.since + 'T00:00:00Z').toISOString().slice(0,10) !== options.since)) throw new Error('--since must be a valid YYYY-MM-DD');
  if (options.since && (options.full || options.reconcile)) throw new Error('--full/--reconcile cannot be combined with --since');
  return options;
}

export function queryArguments(library, { since = null, year = null, inventory = false } = {}) {
  const args = ['query', '--library', library, '--json', '--mute'];
  if (since) args.push('--from-date', since);
  if (year != null) args.push('--year', String(year));
  if (inventory) args.push('--field', 'uuid', '{uuid}', '--field', 'year', '{created.year}');
  return args;
}

export function inventoryMap(rows) {
  if (!Array.isArray(rows)) throw new Error('osxphotos inventory is not a JSON array');
  const map = new Map();
  for (const row of rows) {
    if (typeof row.uuid !== 'string' || !row.uuid.trim() || !/^\d{4}$/.test(String(row.year))) throw new Error('Invalid UUID/year in inventory');
    if (map.has(row.uuid)) throw new Error(`Duplicate UUID in source inventory: ${row.uuid}`);
    map.set(row.uuid, String(row.year));
  }
  return map;
}
const digest = inventory => createHash('sha256').update(JSON.stringify([...inventory].sort(([a],[b]) => a.localeCompare(b)))).digest('hex');
export function checkChunk(rows, expected) {
  if (!Array.isArray(rows)) throw new Error('osxphotos query is not a JSON array');
  const ids = new Set();
  for (const row of rows) {
    if (ids.has(row.uuid)) throw new Error(`Duplicate UUID in export chunk: ${row.uuid}`);
    if (!expected.has(row.uuid)) throw new Error('Export chunk differs from inventory; library may have changed. Rerun.');
    ids.add(row.uuid);
  }
  if (ids.size !== expected.size) throw new Error('Export chunk is incomplete or the library changed. Rerun.');
}

export function runOsxphotos(args) {
  return new Promise((resolveResult, reject) => {
    const child = spawn('osxphotos', args, { env: { ...process.env, OSXPHOTOS_NO_VERSION_CHECK: '1' }, stdio: ['ignore','pipe','pipe'] });
    const buffers = []; let size = 0, stderr = '', tooLarge = false;
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 768 * 1024 * 1024) { tooLarge = true; child.kill(); } else buffers.push(chunk); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.once('error', error => reject(new Error(`Cannot start osxphotos: ${error.message}. Run from Terminal with osxphotos installed.`)));
    child.once('close', code => {
      if (tooLarge) return reject(new Error('An osxphotos query exceeded the metadata buffer limit; no records from that chunk were imported.'));
      if (code !== 0) return reject(new Error(`osxphotos failed (${code}). Run from Terminal with Photos access enabled.\n${stderr.trim()}`));
      resolveResult(Buffer.concat(buffers).toString('utf8'));
    });
  });
}

async function snapshotCache(collection, path) {
  const stream = createWriteStream(path, { flags: 'wx' });
  // Keep an error listener installed even when not waiting for drain.
  let streamError;
  stream.on('error', error => { streamError = error; });
  let count = 0;
  try {
    for await (const doc of collection.find({})) {
      if (streamError) throw streamError;
      const encoded = BSON.EJSON.serialize(doc, { relaxed: false });
      const roundTrip = BSON.EJSON.serialize(BSON.EJSON.deserialize(encoded), { relaxed: false });
      if (JSON.stringify(encoded) !== JSON.stringify(roundTrip)) throw new Error('Cache snapshot BSON round-trip failed');
      if (!stream.write(JSON.stringify(encoded) + '\n')) await once(stream, 'drain');
      count++;
    }
    const finished = once(stream, 'finish');
    stream.end();
    await finished;
    if (streamError) throw streamError;
    return count;
  } catch (error) { stream.destroy(); throw error; }
}

async function ensureIndexes(collection) {
  const duplicate = await collection.aggregate([
    { $group: { _id: '$uuid', count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 1 },
  ]).next();
  const invalid = await collection.countDocuments({ $or: [{ uuid: { $not: { $type: 'string' } } }, { uuid: '' }] });
  if (duplicate || invalid) throw new Error('Existing photo cache has duplicate/missing UUIDs. No photo import performed; resolve those records first.');
  let indexes;
  try { indexes = await collection.indexes(); } catch (error) { if (error.code !== 26) throw error; indexes = []; }
  const has = (field, value, unique = false) => indexes.some(index => Object.keys(index.key).length === 1
    && index.key[field] === value && (!unique || index.unique));
  if (!has('uuid', 1, true)) await collection.createIndex({ uuid: 1 }, { unique: true, name: 'photos_uuid_unique' });
  if (!has('location', '2dsphere')) await collection.createIndex({ location: '2dsphere' });
  if (!has('takenAt', 1)) await collection.createIndex({ takenAt: 1 });
}

// Dependency injection enables fixture + isolated MongoDB testing without Photos access.
export async function refreshPhotos({ db, query, options, log = console.log }) {
  const runId = randomUUID(), startedAt = new Date();
  const folder = join(options.out, startedAt.toISOString().replaceAll(':','-') + '-' + runId.slice(0,8));
  await mkdir(folder, { recursive: true });
  const collection = db.collection('photos'), runs = db.collection('runs');
  const run = { _id: runId, source: 'apple-photos', library: options.library, mode: options.since ? 'recent' : 'full',
    since: options.since, reconcile: options.reconcile, startedAt, complete: false, status: 'running', folder,
    processed: 0, inserted: 0, modified: 0, matched: 0, noCoordinates: 0, ineligible: 0, markedMissing: 0, years: [] };
  if (!options.dryRun) await runs.insertOne(run);
  try {
    const otherLibrary = await collection.findOne({ sourceLibrary: { $exists: true, $ne: options.library } }, { projection: { _id: 1 } });
    if (otherLibrary) throw new Error('This cache already contains a different Photos library. Use the same library as the earlier export.');
    log(`Reading Photos inventory${options.since ? ` from ${options.since} (capture dates)` : ' for the whole library'}…`);
    const inventory = inventoryMap(await query(queryArguments(options.library, { since: options.since, inventory: true })));
    if (options.reconcile && !inventory.size && await collection.countDocuments()) throw new Error('Refusing to mark a nonempty cache missing from an empty inventory. Check the selected library.');
    await writeFile(join(folder, 'inventory.json'), JSON.stringify([...inventory]) + '\n');
    const years = [...new Set(inventory.values())].sort();
    run.inventoryCount = inventory.size; run.inventoryDigest = digest(inventory);
    if (!options.dryRun) {
      log('Saving the previous local cache before updating…');
      run.snapshotCount = await snapshotCache(collection, join(folder, 'before.ejson.ndjson'));
      await ensureIndexes(collection);
    }
    for (const year of years) {
      log(`${year}: reading metadata…`);
      const rows = await query(queryArguments(options.library, { since: options.since, year }));
      const expected = new Set([...inventory].filter(([, value]) => value === year).map(([uuid]) => uuid));
      checkChunk(rows, expected);
      const photos = rows.map(photo => normalizePhoto(photo, options.library, startedAt));
      await writeFile(join(folder, `${year}.ndjson`), photos.map(photo => JSON.stringify(photo)).join('\n') + (photos.length ? '\n' : ''));
      if (!options.dryRun) {
        for (let i = 0; i < photos.length; i += 1000) {
          const result = await collection.bulkWrite(photos.slice(i, i + 1000).map(photoUpsert));
          run.inserted += result.upsertedCount; run.modified += result.modifiedCount; run.matched += result.matchedCount;
        }
      }
      run.processed += photos.length;
      run.noCoordinates += photos.filter(photo => !photo.location).length;
      run.ineligible += photos.filter(photo => !photo.timelineEligible).length;
      run.years.push(year);
      if (!options.dryRun) await runs.updateOne({ _id: runId }, { $set: { processed: run.processed, years: run.years } });
      log(`${year}: ${photos.length.toLocaleString()} photos${options.dryRun ? ' previewed' : ' cached'}.`);
    }
    log('Checking the final inventory…');
    const finalInventory = inventoryMap(await query(queryArguments(options.library, { since: options.since, inventory: true })));
    if (digest(finalInventory) !== run.inventoryDigest || run.processed !== inventory.size) throw new Error('Library changed during export. Run is incomplete; rerun safely. No missing records marked.');
    if (options.reconcile && !options.dryRun) {
      const missing = [];
      for await (const cached of collection.find({ sourceMissing: { $ne: true } }, { projection: { uuid: 1 } })) {
        if (!inventory.has(cached.uuid)) missing.push(cached.uuid);
      }
      for (let i = 0; i < missing.length; i += 1000) {
        const result = await collection.updateMany({ uuid: { $in: missing.slice(i, i + 1000) }, sourceMissing: { $ne: true } }, { $set: { sourceMissing: true } });
        run.markedMissing += result.modifiedCount;
      }
    }
    run.finishedAt = new Date(); run.complete = true; run.status = options.dryRun ? 'preview' : 'complete';
    if (!options.dryRun) {
      const { _id, ...saved } = run;
      await runs.updateOne({ _id }, { $set: saved });
    }
    await writeFile(join(folder, 'run.json'), JSON.stringify(run, null, 2) + '\n');
    log(`${options.dryRun ? 'Preview' : 'Refresh'} complete: ${run.processed.toLocaleString()} photos, ${run.noCoordinates.toLocaleString()} without coordinates, ${run.ineligible.toLocaleString()} flagged. Inserted ${run.inserted}, updated ${run.modified}; marked missing ${run.markedMissing}.`);
    log(`Local output: ${folder}`);
    return run;
  } catch (error) {
    run.finishedAt = new Date(); run.complete = false; run.status = 'failed'; run.error = error.message;
    if (!options.dryRun) {
      const { _id, ...saved } = run;
      await runs.updateOne({ _id }, { $set: saved });
    }
    await writeFile(join(folder, 'run.json'), JSON.stringify(run, null, 2) + '\n');
    throw error;
  }
}

export async function run(args, { dryRun = false } = {}) {
  const options = parseOptions(args, dryRun);
  try {
    const version = await runOsxphotos(['version']);
    const match = version.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
    if (!match || (Number(match[1]) === 0 && Number(match[2]) < 77)) throw new Error('This command requires osxphotos 0.77 or later.');
    const client = new MongoClient('mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 5000 });
    try {
      await client.connect();
      await refreshPhotos({ db: client.db('photos'), options, query: async arguments_ => JSON.parse(await runOsxphotos(arguments_)) });
    } finally { await client.close(); }
  } catch (error) {
    console.error(`Photos refresh failed: ${error.message}`);
    process.exitCode = 1;
  }
}
