// Adds an `area` (center + radius covering 90% of photos) to existing active spans.
//
// Starts from the spans in Atlas and looks back at the GPS in the local Photos
// cache by date (see timeline/areas.js). Never creates, retires or re-parents
// spans: it only $sets/$unsets `area` on spans that already exist.
// Preview unless --apply.
//
// Usage: node andrewzc.js timeline areas [--apply] [--out <dir>]
import { MongoClient } from 'mongodb';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { point } from '../timeline/locations.js';
import { photoIndex, spanPoints, spanArea, areaHash } from '../timeline/areas.js';

export function parseAreaOptions(args) {
  const options = { apply: false, out: resolve('output/timeline-areas') };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply') options.apply = true;
    else if (flag === '--dryrun') continue;
    else if (flag === '--out') { const value = args[++i]; if (!value || value.startsWith('--')) throw new Error('Missing value for --out'); options.out = resolve(value); }
    else throw new Error(`Unknown timeline areas option ${flag}`);
  }
  return options;
}

async function readAtlas(db) {
  const state = await db.collection('timeline').findOne({ _id: 'state:timeline', status: 'complete' });
  if (!state) throw new Error('Atlas timeline is not initialized');
  const generation = state.activeGeneration, active = { generation, recordStatus: 'active' };
  const [spans, exclusions, sourceExclusions, places] = await Promise.all([
    db.collection('spans').find(active, { projection: { _id: 1, key: 1, kind: 1, name: 1, location: 1, place: 1, countries: 1, childKeys: 1, homeRelationshipKey: 1,
      observedFirst: 1, observedLast: 1, photoCount: 1, area: 1 } }).toArray(),
    db.collection('timeline').find({ ...active, kind: 'batch-exclusion', reviewStatus: 'reviewed' }, { projection: { batchKey: 1 } }).toArray(),
    db.collection('timeline').find({ ...active, kind: 'source-exclusion', reviewStatus: 'reviewed', source: 'photos' }, { projection: { id: 1 } }).toArray(),
    db.collection('entities').find({ list: 'places' }, { projection: { _id: 0, key: 1, location: 1 } }).toArray(),
  ]);
  // Noise batches include every batch cleanup excluded; exclusions made on the
  // timeline page since the last cleanup run are still active batches.
  const blocked = await db.collection('batches').find({ generation, $or: [{ recordStatus: 'noise' }, { recordStatus: 'active', key: { $in: exclusions.map(row => row.batchKey) } }] },
    { projection: { _id: 0, first: 1, last: 1, 'location.country': 1 } }).toArray();
  return { generation, spans, places, blocked: blocked.map(b => ({ first: b.first, last: b.last, country: b.location?.country })),
    excludedPhotoIds: new Set(sourceExclusions.map(row => row.id)) };
}

// Same eligibility as the timeline (photos-cache PHOTO_ELIGIBILITY plus source exclusions), GPS only.
async function readPhotos(excludedPhotoIds) {
  const local = new MongoClient('mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 5000 });
  try {
    await local.connect();
    const rows = await local.db('photos').collection('photos').find(
      { timelineEligible: { $ne: false }, sourceMissing: { $ne: true }, 'location.coordinates': { $exists: true }, takenAt: { $type: 'date' } },
      { projection: { _id: 0, uuid: 1, takenAt: 1, country: 1, location: 1, exclusionReasons: 1 } }).toArray();
    return rows.filter(row => !(row.exclusionReasons || []).length && !excludedPhotoIds.has(row.uuid) && point(row.location))
      .map(row => ({ id: row.uuid, time: +row.takenAt, country: row.country || null, coordinates: point(row.location) }));
  } finally { await local.close(); }
}

export function buildAreaPlan(atlas, photos) {
  const index = photoIndex(photos, atlas.blocked);
  const pins = new Map(atlas.places.map(place => [place.key, point(place.location)]).filter(([, pin]) => pin));
  const points = spanPoints(atlas.spans, index, pins);
  const rows = [], writes = [];
  const counts = { spans: atlas.spans.length, gps: 0, mixed: 0, 'place-pin': 0, none: 0, unchanged: 0, set: 0, unset: 0 };
  for (const span of atlas.spans) {
    const area = spanArea(points.get(span.key));
    counts[area ? area.basis : 'none'] += 1;
    rows.push({ key: span.key, kind: span.kind, name: span.name, firstLocalDate: span.firstLocalDate, photoCount: span.photoCount, area });
    if (areaHash(area) === areaHash(span.area)) { counts.unchanged += 1; continue; }
    if (area) counts.set += 1; else counts.unset += 1;
    writes.push({ _id: span._id, key: span.key, area });
  }
  return { writes, rows, summary: { ...counts, gpsPhotos: photos.length, photosInBlockedBatches: index.blockedCount } };
}

export async function applyAreas(db, generation, writes) {
  let matched = 0;
  for (let i = 0; i < writes.length; i += 500) {
    const result = await db.collection('spans').bulkWrite(writes.slice(i, i + 500).map(({ _id, area }) => ({
      updateOne: { filter: { _id, generation, recordStatus: 'active' }, update: area ? { $set: { area } } : { $unset: { area: '' } }, upsert: false },
    })), { ordered: false });
    matched += result.matchedCount;
  }
  return { requested: writes.length, matched };
}

export async function run(args) {
  try {
    const options = parseAreaOptions(args);
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    try {
      await client.connect(); const db = client.db(process.env.MONGODB_DB || 'andrewzc');
      const atlas = await readAtlas(db);
      const photos = await readPhotos(atlas.excludedPhotoIds);
      console.log(`Read ${atlas.spans.length} spans, ${atlas.blocked.length} noise/excluded batches and ${photos.length} eligible GPS photos.`);
      const plan = buildAreaPlan(atlas, photos);
      const folder = join(options.out, new Date().toISOString().replaceAll(':', '-'));
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'summary.json'), JSON.stringify(plan.summary, null, 2) + '\n');
      await writeFile(join(folder, 'areas.json'), JSON.stringify(plan.rows, null, 2) + '\n');
      console.log(JSON.stringify({ ...plan.summary, folder }, null, 2));
      if (options.apply) {
        const result = await applyAreas(db, atlas.generation, plan.writes);
        await writeFile(join(folder, 'result.json'), JSON.stringify(result, null, 2) + '\n');
        console.log(JSON.stringify(result, null, 2));
      } else console.log('Preview only; rerun with --apply to write areas.');
    } finally { await client.close(); }
  } catch (error) { console.error(`Timeline areas failed: ${error.message}`); process.exitCode = 1; }
}
