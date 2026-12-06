// Atlas is authoritative after bootstrap. Local photo caches remain raw inputs.
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BSON } from 'mongodb';
import { countryRuns, SPAN_POLICY } from './spans.js';

export const TIMELINE_COLLECTIONS = ['batches', 'spans', 'journeys', 'timeline'];
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const temporalFields = new Set(['first', 'last', 'evidenceWindowEnd', 'observedFirst', 'observedLast',
  'observedAwayFirst', 'observedAwayLast', 'contextFirst', 'contextLast', 'coreObservedFirst', 'coreObservedLast',
  'start', 'end', 'after', 'by', 'createdAt', 'asOf', 'reviewedAt']);

export function bsonDates(value, field = '') {
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(item => bsonDates(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bsonDates(item, key)]));
  }
  if (typeof value === 'string' && temporalFields.has(field) && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const result = new Date(value);
    if (!Number.isFinite(+result)) throw new Error(`Invalid date in ${field}`);
    return result;
  }
  return value;
}

export async function buildAtlasPlan({ input, drafts = [], decisions = [] }) {
  const json = async (directory, name) => JSON.parse(await readFile(join(directory, name), 'utf8'));
  const manifest = await json(input, 'manifest.json');
  if (!manifest.complete || manifest.from || manifest.to) throw new Error('Bootstrap requires a completed full-history batch run');
  const text = await readFile(join(input, 'batches.ndjson'), 'utf8');
  const batches = text.trim().split('\n').filter(Boolean).map(JSON.parse);
  const digest = hash(text);
  const policy = await json(input, 'policy.json');
  const summary = await json(input, 'summary.json');
  if (summary.allBatches !== batches.length || summary.selectedBatches !== batches.length) throw new Error('Batch count does not match manifest summary');
  const keys = new Set();
  for (const batch of batches) {
    if (!batch.key || keys.has(batch.key) || !Number.isFinite(Date.parse(batch.first))
      || !Number.isFinite(Date.parse(batch.last)) || Date.parse(batch.last) < Date.parse(batch.first)) {
      throw new Error('Invalid or duplicate batch input');
    }
    keys.add(batch.key);
  }
  const spans = new Map(), metadata = new Map();
  function meta(kind, data, id = `${kind}:${hash(data)}`) {
    const document = { ...data, _id: id, kind };
    const existing = metadata.get(id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(document)) throw new Error(`Conflicting metadata ID: ${id}`);
    metadata.set(id, document);
  }
  for (const [file, kind] of [
    ['matches.json', 'duplicate-match'], ['duplicate-candidates.json', 'duplicate-candidate'],
    ['issues.json', 'chronology-issue'], ['catalog-issues.json', 'catalog-issue'],
    ['return-candidates.json', 'return-candidate'],
  ]) {
    for (const row of await json(input, file)) meta(kind, row);
  }
  for (const row of countryRuns(batches)) meta('country-observation-run', row);
  for (const row of policy.reviewedExclusions || []) {
    meta('source-exclusion', { ...row, reviewStatus: 'reviewed', reviewedBy: 'andrewzc' }, `exclusion:${row.source}:${row.id}`);
  }
  for (const decision of decisions) {
    if (!decision._id || !decision.kind || !decision.reason || decision.reviewStatus !== 'reviewed') {
      throw new Error('Review decisions require _id, kind, reason and reviewed status');
    }
    meta(decision.kind, decision, decision._id);
  }
  for (const directory of drafts) {
    const draftManifest = await json(directory, 'manifest.json');
    if (!draftManifest.complete || draftManifest.inputBatchSha256 !== digest) throw new Error('Draft input hash does not match batch run');
    for (const row of await json(directory, 'stays.json')) {
      if (!row.key || row.kind !== 'stay' || row.reviewStatus !== 'draft' || !row.place?.key) throw new Error('Invalid span proposal');
      const prior = spans.get(row.key);
      if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw new Error('Conflicting versions of a span proposal');
      spans.set(row.key, row);
    }
    for (const [file, kind] of [['return-windows.json', 'stay-return-window'], ['movement-review.json', 'movement-review']]) {
      for (const row of await json(directory, file)) meta(kind, row);
    }
  }
  meta('configuration', { batchPolicy: policy, spanPolicy: SPAN_POLICY,
    sourceSummary: summary, sourceManifest: manifest,
    canonicalSource: 'Atlas', rawPhotoSources: 'local caches', visibility: 'private',
  }, 'config:timeline');
  const documents = {
    batches: batches.map(row => ({ ...row, _id: row.key, kind: 'photo-batch', visibility: 'private' })),
    spans: [...spans.values()].map(row => ({ ...row, _id: row.key, visibility: 'private', boundaryStatus: 'observations-only' })),
    journeys: [], // No dated physical journeys have been established by the prototype.
    timeline: [...metadata.values()],
  };
  const planHash = hash(documents);
  for (const rows of Object.values(documents)) {
    for (let i = 0; i < rows.length; i++) rows[i] = bsonDates({ ...rows[i], generation: planHash, recordStatus: 'active' });
  }
  return { planHash, inputHash: digest, documents, counts: Object.fromEntries(Object.entries(documents).map(([key, rows]) => [key, rows.length])) };
}

export async function snapshotTimeline(db, directory) {
  await mkdir(directory, { recursive: true });
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  const existing = new Set(collections.map(row => row.name));
  const manifest = { complete: false, collections: {} };
  for (const name of TIMELINE_COLLECTIONS) {
    const rows = existing.has(name) ? await db.collection(name).find({}).toArray() : [];
    const serialized = BSON.EJSON.stringify(rows, { relaxed: false });
    await writeFile(join(directory, `${name}.ejson`), serialized + '\n');
    const restored = BSON.EJSON.parse(await readFile(join(directory, `${name}.ejson`), 'utf8'), { relaxed: false });
    if (restored.length !== rows.length || BSON.EJSON.stringify(restored, { relaxed: false }) !== serialized) {
      throw new Error(`Snapshot verification failed for ${name}`);
    }
    manifest.collections[name] = { existed: existing.has(name), count: rows.length,
      indexes: existing.has(name) ? await db.collection(name).listIndexes().toArray() : [] };
  }
  manifest.complete = true;
  await writeFile(join(directory, 'manifest.ejson'), BSON.EJSON.stringify(manifest, { relaxed: false }) + '\n');
  return manifest;
}

export async function importAtlasPlan(db, plan, { backupDirectory }) {
  // Bootstrap only. A later different generation must reconcile authoritative
  // edits rather than treating local outputs as a replacement database.
  const state = await db.collection('timeline').findOne({ _id: 'state:timeline' });
  if (state && state.activeGeneration !== plan.planHash) {
    throw new Error('Atlas is already authoritative for a different generation; reconcile there instead of bootstrapping again');
  }
  if (state) return { alreadyImported: true, generation: state.activeGeneration, counts: state.counts };
  for (const name of TIMELINE_COLLECTIONS) {
    if (await db.collection(name).countDocuments({}) > 0) throw new Error(`Existing ${name} records require reconciliation; refusing a blind bootstrap`);
  }
  await snapshotTimeline(db, backupDirectory);
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(row => row.name));
  for (const name of TIMELINE_COLLECTIONS) if (!existing.has(name)) await db.createCollection(name);
  for (const name of ['batches', 'spans', 'journeys']) {
    await db.collection(name).createIndex({ key: 1 }, { unique: true });
    await db.collection(name).createIndex({ generation: 1, recordStatus: 1 });
  }
  await db.collection('batches').createIndex({ 'location.place.key': 1, first: 1 });
  await db.collection('batches').createIndex({ first: 1, last: 1 });
  await db.collection('spans').createIndex({ 'place.key': 1, observedFirst: 1 });
  await db.collection('spans').createIndex({ reviewStatus: 1, kind: 1 });
  await db.collection('journeys').createIndex({ departAfter: 1, arriveBefore: 1 });
  await db.collection('timeline').createIndex({ kind: 1, reviewStatus: 1 });
  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await db.collection('timeline').findOne({ _id: 'state:timeline' }, { session });
      if (current) throw new Error('Timeline bootstrap state changed concurrently');
      for (const [name, rows] of Object.entries(plan.documents)) {
        for (let i = 0; i < rows.length; i += 250) {
          await db.collection(name).insertMany(rows.slice(i, i + 250), { session, ordered: true });
        }
        const actual = await db.collection(name).countDocuments({ generation: plan.planHash }, { session });
        if (actual !== rows.length) throw new Error(`Imported count mismatch for ${name}`);
      }
      await db.collection('timeline').insertOne({ _id: 'state:timeline', kind: 'state',
        activeGeneration: plan.planHash, status: 'complete', canonicalSource: 'Atlas',
        counts: plan.counts, createdAt: new Date(), sourceInputHash: plan.inputHash,
        note: 'Draft and unresolved records are intentionally included; source photo caches remain local.',
      }, { session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally { await session.endSession(); }
  return { alreadyImported: false, generation: plan.planHash, counts: plan.counts, backupDirectory };
}

export async function readAtlasTimeline(db) {
  const state = await db.collection('timeline').findOne({ _id: 'state:timeline', status: 'complete' });
  if (!state) throw new Error('Atlas timeline has not been initialized');
  const active = { generation: state.activeGeneration, recordStatus: 'active' };
  const [batches, metadata, reviewedSpans, places] = await Promise.all([
    db.collection('batches').find(active, { projection: { _id: 0 } }).sort({ first: 1, key: 1 }).toArray(),
    db.collection('timeline').find(active).toArray(),
    db.collection('spans').find({ ...active, reviewStatus: 'reviewed' }).toArray(),
    db.collection('entities').find({ list: 'places' }, { projection: { _id: 0, key: 1, name: 1, location: 1, country: 1, countries: 1, city: 1 } }).toArray(),
  ]);
  // Existing algorithms consume ISO strings; BSON Dates stay native in Atlas.
  const strings = value => value instanceof Date ? value.toISOString()
    : Array.isArray(value) ? value.map(strings)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strings(item)]))
    : value;
  const config = metadata.find(row => row._id === 'config:timeline');
  return {
    state, batches: strings(batches), places,
    barriers: strings(metadata.filter(row => row.kind === 'chronology-issue')),
    policy: config?.spanPolicy || SPAN_POLICY,
    reviewedSpans: strings(reviewedSpans),
    decisions: strings(metadata.filter(row => row.reviewStatus === 'reviewed')),
  };
}

export async function readAtlasBatchPolicy(db) {
  const state = await db.collection('timeline').findOne({ _id: 'state:timeline', status: 'complete' });
  if (!state) return null; // Pre-bootstrap operation remains supported.
  const active = { generation: state.activeGeneration, recordStatus: 'active' };
  const config = await db.collection('timeline').findOne({ ...active, _id: 'config:timeline' });
  if (!config?.batchPolicy) throw new Error('Authoritative Atlas batch policy is missing');
  const exclusions = await db.collection('timeline').find({ ...active, kind: 'source-exclusion', reviewStatus: 'reviewed' },
    { projection: { _id: 0, source: 1, id: 1, reason: 1 } }).toArray();
  return { ...config.batchPolicy, reviewedExclusions: exclusions };
}
