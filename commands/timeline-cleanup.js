import { topLevelCategory } from '../timeline/categories.js';
import { MongoClient, BSON } from 'mongodb';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { cleanNoise, buildHierarchy, cleanupPolicy, cleanupKey, destinationVisits } from '../timeline/cleanup.js';
import { snapshotTimeline, bsonDates } from '../timeline/atlas.js';
import { carryAreas } from '../timeline/areas.js';
import { countryRuns, movementReview } from '../timeline/spans.js';

const canonical = value => value instanceof Date ? value.toISOString()
  : Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export async function loadCleanupSource(db, session) {
  const options = session ? { session } : {};
  const state = await db.collection('timeline').findOne({ _id: 'state:timeline', status: 'complete' }, options);
  if (!state) throw new Error('Atlas timeline is not initialized');
  const active = { generation: state.activeGeneration, recordStatus: 'active' };
  // A transaction session cannot run parallel operations.
  const batches = await db.collection('batches').find(active, options).sort({ first: 1, key: 1 }).toArray();
  const spans = await db.collection('spans').find(active, options).toArray();
  const metadata = await db.collection('timeline').find(active, options).toArray();
  const places = await db.collection('entities').find({ list: 'places' }, { ...options, projection: { _id: 0, list: 1, key: 1, name: 1, city: 1, country: 1, countries: 1, location: 1 } }).toArray();
  const homes = await db.collection('entities').find({ list: 'homes' }, { ...options, projection: { _id: 0, list: 1, key: 1, name: 1, city: 1, country: 1, location: 1 } }).toArray();
  const tripPages = await db.collection('pages').find({ tags: 'roadtrip' }, { ...options, projection: { _id: 0, key: 1, name: 1, header: 1, include: 1 } }).toArray();
  return { state, batches, spans, metadata, places, homes, tripPages };
}

export function businessEvidenceFromPhotos(rows) {
  const eligible = rows.filter(row => row.timelineEligible !== false && row.country === 'GB'
    && /^southampton$/i.test(row.city || '')).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const groups = [];
  for (const row of eligible) {
    const group = groups.at(-1);
    if (group && Date.parse(row.date) - Date.parse(group.at(-1).date) <= 7 * 86400000) group.push(row);
    else groups.push([row]);
  }
  return groups.map(group => ({
    location: { level: 'city', name: 'Southampton', country: 'GB', place: null },
    observedFirst: new Date(group[0].date).toISOString(), observedLast: new Date(group.at(-1).date).toISOString(),
    firstLocalDate: group[0].localDate, lastLocalDate: group.at(-1).localDate,
    photoCount: group.length, firstPhotoId: group[0].uuid, lastPhotoId: group.at(-1).uuid,
    source: 'local-Photos-named-place-metadata', entityResolution: 'UK city has no matching places entity; US namesake is not reused',
  }));
}

export function buildCleanupPlan(source, overrides = {}, extraBusiness = [], decisions = []) {
  const config = source.metadata.find(row => row._id === 'config:timeline');
  const policy = cleanupPolicy({ ...(config?.cleanupPolicy || {}), ...overrides });
  // Review-defined rules concern whole observation visits, not individual
  // one-day batches that belong to a multi-day visit.
  const visitRules = [...source.metadata, ...decisions].filter(row => row.kind === 'place-visit-rule' && row.reviewStatus === 'reviewed');
  const visitExclusions = new Map();
  if (visitRules.length) {
    const visits = destinationVisits(source.batches, policy, [...source.metadata, ...decisions]);
    for (const visit of visits) for (const review of visitRules) {
      if (!review.excludeSingleDay || visit.place?.key !== review.place?.key || visit.firstLocalDate !== visit.lastLocalDate || visit.lastLocalDate > review.through) continue;
      for (const key of visit.supportingBatchKeys) {
        const batch = source.batches.find(row => row.key === key);
        // Do not discard neighboring country-only context on a city rule.
        if (batch?.location.place?.key === review.place.key) visitExclusions.set(key,review);
      }
    }
  }
  const reviewedExclusions = [...source.metadata, ...decisions].filter(row => ['batch-exclusion','country-visit-scope'].includes(row.kind) && row.reviewStatus === 'reviewed');
  const exclusionFor = row => reviewedExclusions.find(review => review.kind === 'batch-exclusion' ? review.batchKey === row.key
    : row.location.country === review.country && row.firstLocalDate <= review.through
      && !review.allowedYears.includes(Number(row.firstLocalDate.slice(0,4)))) || visitExclusions.get(row.key);
  const excluded = source.batches.filter(row => exclusionFor(row));
  // Reviewed, source-backed subsets replace borrowed portions of broad batches.
  // Store the subset as derived evidence; original caches remain unchanged.
  const supplements = [...new Map([...source.metadata,...decisions]
    .filter(row=>row.kind==='batch-subset-evidence'&&row.reviewStatus==='reviewed')
    .flatMap(row=>row.batches||[]).map(row=>[row.key,row])).values()];
  const eligible = source.batches.filter(row=>!excluded.includes(row));
  for(const row of supplements)if(!eligible.some(existing=>existing.key===row.key||existing.originalBatchKeys?.includes(row.key)))eligible.push(row);
  const cleaned = cleanNoise(eligible, policy);
  for (const row of excluded) {
    if (row.reviewStatus === 'reviewed') throw new Error('Cannot exclude a protected batch automatically');
    const review = exclusionFor(row);
    cleaned.noise.push({ ...row, noiseReason: review.reason, reviewStatus: 'reviewed', exclusionReviewDecision: review._id });
  }
  const evidence = [...new Map([...source.metadata.filter(row => row.kind === 'business-visit-evidence'), ...extraBusiness]
    .map(row => [cleanupKey('business-evidence', [row.observedFirst, row.observedLast, row.location]), row])).values()];
  const hierarchy = buildHierarchy(cleaned.batches, { ...source, metadata: [...source.metadata, ...decisions], policy, batchPolicy: config.batchPolicy, businessEvidence: evidence });
  const generation = source.state.activeGeneration;
  const activeBatchKeys = new Set(cleaned.batches.map(row => row.key));
  const newBatches = cleaned.batches.filter(row => !source.batches.some(before => before.key === row.key))
    .map(row => bsonDates({ ...row, generation, recordStatus: 'active' }));
  const noiseKeys = new Set(cleaned.noise.flatMap(row => [row.key, ...(row.originalBatchKeys || [])]));
  const retireBatches = source.batches.filter(row => !activeBatchKeys.has(row.key)).map(row => ({
    _id: row._id, recordStatus: noiseKeys.has(row.key) ? 'noise' : 'superseded',
  }));
  // Areas come from `timeline areas`; keep them while a span's evidence is unchanged.
  const desiredSpans = carryAreas(hierarchy.spans.map(row => {
    const { supportingBatchKeys, ...span } = row;
    return bsonDates({ ...span, generation });
  }), source.spans);
  const protectedSpans = source.spans.filter(row => row.reviewStatus === 'reviewed');
  for (const reviewed of protectedSpans) {
    const index = desiredSpans.findIndex(row => row.key === reviewed.key);
    if (index >= 0) desiredSpans[index] = reviewed.level === 'top' ? { ...reviewed, category: topLevelCategory(reviewed) } : reviewed;
    else throw new Error(`Reviewed span ${reviewed.key} would lose its hierarchy; report/reconcile before applying`);
  }
  const spanIds = new Set(desiredSpans.map(row => row.key));
  for (const row of desiredSpans) {
    if (row.parentKey && !spanIds.has(row.parentKey)) throw new Error(`Unresolved parent on reviewed span ${row.key}`);
    for (const key of row.childKeys || []) if (!spanIds.has(key)) throw new Error(`Unresolved child on reviewed span ${row.key}`);
  }
  const desiredIds = new Set(desiredSpans.map(row => row._id));
  const retireSpans = source.spans.filter(row => !desiredIds.has(row._id) && row.reviewStatus !== 'reviewed').map(row => row._id);
  const writeSpans = desiredSpans.filter(row => !source.spans.some(before => before._id === row._id && hash(before) === hash(row)));
  const metadata = [];
  const addMeta = (kind, row, id = cleanupKey(kind, bsonDates(row))) => metadata.push(bsonDates({ ...row, _id: id, kind, generation, recordStatus: 'active' }));
  for (const row of decisions) {
    if (!row._id || !row.kind) throw new Error('Review metadata requires an ID and kind');
    addMeta(row.kind, row, row._id);
  }
  for (const row of cleaned.noise) addMeta('noise-decision', { batchKey: row.key, location: row.location,
    first: row.first, last: row.last, photoCount: row.photoCount, reason: row.noiseReason, flanks: row.flanks,
    reviewStatus: row.reviewStatus || 'draft', policyBasis: row.exclusionReviewDecision || 'Andrew authorized sparse B between dense A as noise', });
  for (const row of evidence) addMeta('business-visit-evidence', row, cleanupKey('business-evidence', [row.observedFirst, row.observedLast, row.location]));
  for (const row of countryRuns(cleaned.batches)) addMeta('country-observation-run', row);
  for (const row of movementReview(cleaned.batches, source.places)) addMeta('movement-review', row);
  for (const row of hierarchy.conflicts) addMeta('reviewed-boundary-conflict', row);
  addMeta('business-purpose-rule', source.metadata.find(row => row._id === 'review:business-purpose-rule' && row.reviewStatus === 'reviewed') || { countries: ['IL','IN'], namedPlaces: [{ name: 'Southampton', country: 'GB' }],
    reviewStatus: 'reviewed', reviewedBy: 'andrewzc', reason: 'All trips to Israel, India and Southampton are business trips (25 November 2026).' }, 'review:business-purpose-rule');
  const metadataIds = new Set(metadata.map(row => row._id));
  const staleKinds = new Set(['return-candidate','country-observation-run','stay-return-window','movement-review','reviewed-boundary-conflict']);
  const retireMetadata = source.metadata.filter(row => staleKinds.has(row.kind) && !metadataIds.has(row._id)).map(row => row._id);
  const writeMetadata = metadata.filter(row => !source.metadata.some(before => before._id === row._id && hash(before) === hash(row)));
  const summary = { beforeBatches: source.batches.length, afterBatches: cleaned.batches.length,
    noiseBatches: cleaned.noise.length, noisePhotos: cleaned.noise.reduce((sum, row) => sum + row.photoCount, 0),
    ...hierarchy.summary, totalActiveSpans: desiredSpans.length, retiredDraftSpans: retireSpans.length,
    reviewedBoundaryConflicts: hierarchy.conflicts.length, supplementalBusinessVisits: evidence.length };
  return { sourceHash: hash(source), policy, generation, newBatches, retireBatches, writeSpans, retireSpans,
    writeMetadata, retireMetadata, desiredSpans, summary, cleaned, hierarchy,
    noChanges: !newBatches.length && !retireBatches.length && !writeSpans.length && !retireSpans.length
      && !writeMetadata.length && !retireMetadata.length && hash(config.cleanupPolicy || {}) === hash(policy) };
}

export async function applyCleanup(db, source, plan, folder) {
  if (plan.noChanges) return { noChanges: true, summary: plan.summary };
  await snapshotTimeline(db, join(folder, 'before-cleanup'));
  const runId = cleanupKey('cleanup-run', [plan.sourceHash, plan.policy]);
  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      if (hash(await loadCleanupSource(db, session)) !== plan.sourceHash) throw new Error('Atlas changed during cleanup; recompute instead of overwriting edits');
      const options = { session, ordered: true };
      for (const row of plan.retireBatches) await db.collection('batches').updateOne({ _id: row._id, recordStatus: 'active', generation: plan.generation },
        { $set: { recordStatus: row.recordStatus, cleanupRun: runId } }, { session });
      if (plan.newBatches.length) await db.collection('batches').insertMany(plan.newBatches, options);
      if (plan.retireSpans.length) await db.collection('spans').updateMany({ _id: { $in: plan.retireSpans }, reviewStatus: { $ne: 'reviewed' }, recordStatus: 'active' },
        { $set: { recordStatus: 'superseded', cleanupRun: runId } }, { session });
      for (const [name, rows] of [['spans',plan.writeSpans],['timeline',plan.writeMetadata]]) {
        const replacements = [];
        for (const row of rows) {
          if (name === 'spans' && row.reviewStatus === 'reviewed'
            && source.spans.some(old => old._id === row._id && old.reviewStatus === 'reviewed')) {
            const before = source.spans.find(old => old._id === row._id);
            // Only add/update the requested category on a reviewed span.
            if (!before || hash({ ...before, category: row.category }) !== hash(row)) throw new Error('Reviewed span change exceeds category assignment');
            await db.collection(name).updateOne({ _id:row._id, reviewStatus:'reviewed' }, { $set:{category:row.category} }, {session});
          } else replacements.push(row);
        }
        for (let i = 0; i < replacements.length; i += 250) await db.collection(name).bulkWrite(replacements.slice(i, i + 250).map(row => ({
          replaceOne: { filter: { _id: row._id, reviewStatus: { $ne: 'reviewed' } }, replacement: row, upsert: true },
        })), options);
      }
      if (plan.retireMetadata.length) await db.collection('timeline').updateMany({ _id: { $in: plan.retireMetadata }, reviewStatus: { $ne: 'reviewed' } },
        { $set: { recordStatus: 'superseded', cleanupRun: runId } }, { session });
      await db.collection('timeline').updateOne({ _id: 'config:timeline', generation: plan.generation }, { $set: { cleanupPolicy: plan.policy, hierarchyVersion: 1 } }, { session });
      await db.collection('timeline').insertOne({ _id: runId, kind: 'cleanup-run', generation: plan.generation, recordStatus: 'active',
        appliedAt: new Date(), sourceHash: plan.sourceHash, summary: plan.summary, policy: plan.policy }, { session });
      const count = await db.collection('batches').countDocuments({ generation: plan.generation, recordStatus: 'active' }, { session });
      if (count !== plan.summary.afterBatches) throw new Error('Post-cleanup batch count mismatch');
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally { await session.endSession(); }
  return { noChanges: false, runId, summary: plan.summary };
}

export async function run(args, { dryRun = false } = {}) {
  const options = { apply: false, policy: null, businessEvidence: null, out: resolve('output/timeline-cleanup') };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply') { options.apply = true; continue; }
    if (flag === '--dryrun') continue;
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--policy') options.policy = resolve(value);
    else if (flag === '--business-evidence') options.businessEvidence = resolve(value);
    else if (flag === '--out') options.out = resolve(value);
    else throw new Error(`Unknown cleanup option ${flag}`);
  }
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect(); const db = client.db(process.env.MONGODB_DB || 'andrewzc');
    const source = await loadCleanupSource(db);
    const extra = options.businessEvidence ? businessEvidenceFromPhotos(JSON.parse(await readFile(options.businessEvidence, 'utf8')).photos) : [];
    const plan = buildCleanupPlan(source, options.policy ? JSON.parse(await readFile(options.policy, 'utf8')) : {}, extra);
    const folder = join(options.out, new Date().toISOString().replaceAll(':','-'));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder,'plan.ejson'), BSON.EJSON.stringify(plan, { relaxed: false }));
    await writeFile(join(folder,'summary.json'), JSON.stringify(plan.summary,null,2)+'\n');
    await writeFile(join(folder,'spans.json'), JSON.stringify(plan.desiredSpans,null,2)+'\n');
    console.log(JSON.stringify({ ...plan.summary, noChanges: plan.noChanges, folder },null,2));
    if (options.apply && !dryRun) {
      const result = await applyCleanup(db, source, plan, folder);
      await writeFile(join(folder,'result.json'), JSON.stringify(result,null,2)+'\n');
      console.log(JSON.stringify(result,null,2));
    }
    return { folder, plan };
  } finally { await client.close(); }
}
