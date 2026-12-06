// Proposes dateVisited for visited entities on a page from the timeline (see timeline/dates.js).
//
// Reads Atlas entities and active spans (with `area`, from `timeline areas`) and the
// local Photos cache. Writes a review folder; with --apply it sets dateVisited only
// where it is missing: safe proposals, plus any dates in --answers <json>
// ({ "<entity-key>": "YYYY-MM-DD" }). Existing dates are never changed; where a
// proposal disagrees with one, the report lists it as a conflict.
//
// --mode place (default for the places and cities pages): towns and cities, where any
// photo in town is a visit. Evidence is the earliest batch the pipeline resolved to the
// place, plus Andrew's own camera photos within 1, 3 and 10 km (see proposePlaceDate).
// --mode visit (default elsewhere): venues such as hotels and spas, from timeline visits.
//
// --day first suits hotels (arrival day); the default, busiest, suits places you visit.
// --trust-spot (hotels): 5+ photos at the exact spot settle it on the earliest of them.
//
// Usage: node andrewzc.js timeline dates <page> [--mode place|visit] [--day first|busiest] [--trust-spot] [--answers <json>] [--radius <m>] [--apply]
import { MongoClient } from 'mongodb';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { point, nameKey, distanceKm } from '../timeline/locations.js';
import { DATE_POLICY, SPOT_REASONS, candidateVisits, proposeDate, proposePlaceDate, earliestDays, PLACE_POLICY } from '../timeline/dates.js';

const PLACE_PAGES = new Set(['places', 'cities', 'all-cities']);

export function parseDateOptions([page, ...args]) {
  if (!page || page.startsWith('--')) throw new Error('Usage: timeline dates <page> [--mode place|visit] [--day first|busiest] [--trust-spot] [--answers <json>] [--radius <m>] [--apply]');
  const options = { page, apply: false, answers: null, spotMetres: DATE_POLICY.spotMetres, day: 'busiest', trustSpot: false,
    mode: PLACE_PAGES.has(page) ? 'place' : 'visit', out: resolve('output/timeline-dates') };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply') { options.apply = true; continue; }
    if (flag === '--trust-spot') { options.trustSpot = true; continue; }
    if (flag === '--dryrun') continue;
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--answers') options.answers = resolve(value);
    else if (flag === '--radius') { options.spotMetres = Number(value); if (!(options.spotMetres > 0)) throw new Error('Radius must be positive metres'); }
    else if (flag === '--day') { if (!['first', 'busiest'].includes(value)) throw new Error('--day is first or busiest'); options.day = value; }
    else if (flag === '--mode') { if (!['place', 'visit'].includes(value)) throw new Error('--mode is place or visit'); options.mode = value; }
    else if (flag === '--out') options.out = resolve(value);
    else throw new Error(`Unknown timeline dates option ${flag}`);
  }
  return options;
}

const DATE = /^\d{4}-\d\d-\d\d$/;
export function readAnswers(json) {
  const answers = JSON.parse(json);
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('Answers must be an object of entity key -> YYYY-MM-DD');
  for (const [key, date] of Object.entries(answers)) if (!DATE.test(date) || new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) throw new Error(`Invalid date for ${key}`);
  return answers;
}

// The entity's own point, else its city's place pin (weaker: the whole city).
function locate(entity, places) {
  const own = point(entity.location);
  if (own) return { coordinates: own, basis: 'entity' };
  const city = nameKey(entity.city);
  const match = city && places.find(place => (nameKey(place.name) === city || place.key === entity.city) && (!entity.country || place.country === entity.country));
  const pin = point(match?.location);
  return pin ? { coordinates: pin, basis: `city:${match.key}` } : null;
}

async function spotDays(photos, coordinates, metres) {
  const rows = await photos.aggregate([
    { $geoNear: { near: { type: 'Point', coordinates }, distanceField: 'd', maxDistance: metres, spherical: true,
      query: { timelineEligible: { $ne: false }, sourceMissing: { $ne: true }, exclusionReasons: { $in: [null, []] } } } },
    { $group: { _id: { $substr: ['$date', 0, 10] }, count: { $sum: 1 }, nearest: { $min: '$d' } } }, { $sort: { _id: 1 } },
  ]).toArray();
  return rows.map(row => ({ date: row._id, count: row.count, nearestM: Math.round(row.nearest) }));
}

// Place mode: any earlier strong evidence questions a recorded first visit.
const conflict = row => row.existing && row.status === 'safe'
  && (row.mode === 'place' ? row.date < row.existing : SPOT_REASONS.has(row.reason) && row.date !== row.existing);
const evidenceText = ({ batch, manual, coarse, radius = {} }) => [batch && `batch ${batch}`, manual && `manual visit ${manual}`, coarse && `coarse batch ${coarse}`,
  ...Object.entries(radius).map(([km, day]) => `${km} km ${day.date} ×${day.count}`)].filter(Boolean).join('; ');
const line = row => {
  if (row.mode === 'place') return `| ${row.name} | ${row.existing || ''} | ${row.status} | ${row.date || row.latestPossible || ''} | ${row.reason}${row.earlierNearby ? ` (10 km: ${row.earlierNearby})` : ''} | ${evidenceText(row.evidence) || '—'} |`;
  const shown = row.visits.slice(0, 4).map(v => `${v.from}${v.to !== v.from ? '..' + v.to : ''} ${v.name}${v.spot ? ` [photos ${v.spot.date} ×${v.spot.count}]` : ''}`).join('; ');
  const visits = row.visits.length > 4 ? `${shown}; … ${row.visits.length - 4} more` : shown;
  return `| ${row.name} | ${row.existing || ''} | ${row.status} | ${row.date || row.latestPossible || ''} | ${row.reason} | ${visits || '—'} |`;
};
export function report(page, rows) {
  const section = (title, list) => list.length ? [`\n## ${title} (${list.length})\n`, '| Entity | Recorded | Status | Date | Why | Visits |', '|---|---|---|---|---|---|', ...list.map(line)] : [];
  const missing = rows.filter(row => !row.existing);
  return [`# dateVisited proposals: ${page}`,
    ...section('Will set (missing date, safe)', missing.filter(row => row.status === 'safe')),
    ...section('Choose a visit', missing.filter(row => row.status === 'review')),
    ...section('Conflicts with a recorded date (never changed)', rows.filter(conflict)),
    ...section('No evidence', missing.filter(row => ['no-evidence', 'no-location'].includes(row.status))),
  ].join('\n') + '\n';
}

const sovereign = code => (code || '').split('-')[0] || null;
// Photos Andrew took himself: no messaging/browser saves, nothing shared with him.
const OWN_PHOTOS = { timelineEligible: { $ne: false }, sourceMissing: { $ne: true }, exclusionReasons: { $in: [null, []] },
  syndicated: { $ne: true }, 'search_info.source': { $in: [null, ''] } };

// A cities-page entity maps to a places entity in the same country: same key, else same
// name, else the nearest place within 15 km ("New York" -> new-york-city, "Washington" ->
// washington-dc). Keys alone are not enough: cities/southampton is in England, places/southampton in New York.
function placeKeyFor(entity, places, page) {
  if (page === 'places') return entity.key;
  const country = sovereign(entity.country);
  const inCountry = places.filter(place => sovereign(place.country) === country);
  const byKey = inCountry.find(place => place.key === entity.key);
  if (byKey) return byKey.key;
  const names = new Set([nameKey(entity.name), nameKey(entity.city)].filter(Boolean));
  const byName = inCountry.find(place => names.has(nameKey(place.name)));
  if (byName) return byName.key;
  const pin = point(entity.location);
  if (!pin) return null;
  let best = null;
  for (const place of inCountry) {
    const at = point(place.location); if (!at) continue;
    const km = distanceKm(pin, at);
    if (km <= 15 && (!best || km < best.km)) best = { key: place.key, km };
  }
  return best?.key || null;
}

async function placeRows(db, photos, state, entities, places) {
  const generation = state.activeGeneration, active = { generation, recordStatus: 'active' };
  const [exclusions, sourceExclusions, batches, manualVisits] = await Promise.all([
    db.collection('timeline').find({ ...active, kind: 'batch-exclusion', reviewStatus: 'reviewed' }, { projection: { batchKey: 1 } }).toArray(),
    db.collection('timeline').find({ ...active, kind: 'source-exclusion', reviewStatus: 'reviewed', source: 'photos' }, { projection: { id: 1 } }).toArray(),
    db.collection('batches').find({ generation, recordStatus: { $in: ['active', 'noise'] } },
      { projection: { _id: 0, key: 1, recordStatus: 1, first: 1, last: 1, firstLocalDate: 1, firstPrecision: 1, location: 1 } }).toArray(),
    db.collection('timeline').find({ ...active, kind: 'manual-visit', reviewStatus: 'reviewed' }, { projection: { place: 1, firstLocalDate: 1 } }).toArray(),
  ]);
  const firstManual = new Map();
  for (const visit of manualVisits) {
    const key = visit.place?.key;
    if (key && (!firstManual.has(key) || visit.firstLocalDate < firstManual.get(key))) firstManual.set(key, visit.firstLocalDate);
  }
  const excludedBatches = new Set(exclusions.map(row => row.batchKey)), excludedPhotos = new Set(sourceExclusions.map(row => row.id));
  // Earliest resolved batch per place; coarse (month/year) dates are kept apart, since they are not a day.
  const firstBatch = new Map(), firstCoarse = new Map(), blocked = [];
  for (const batch of batches) {
    if (batch.recordStatus === 'noise' || excludedBatches.has(batch.key)) {
      blocked.push({ first: +new Date(batch.first), last: +new Date(batch.last), country: sovereign(batch.location?.country) });
      continue;
    }
    const key = batch.location?.level === 'city' ? batch.location.place?.key : null;
    if (!key) continue;
    const target = ['second', 'day'].includes(batch.firstPrecision) ? firstBatch : firstCoarse;
    if (!target.has(key) || batch.firstLocalDate < target.get(key)) target.set(key, batch.firstLocalDate);
  }
  const isBlocked = photo => excludedPhotos.has(photo.uuid) || blocked.some(w => +photo.takenAt >= w.first && +photo.takenAt <= w.last
    && (!w.country || w.country === sovereign(photo.country)));
  const rows = [];
  for (const entity of entities) {
    const base = { key: entity.key, name: entity.name, existing: entity.dateVisited || null, mode: 'place' };
    const coordinates = point(entity.location);
    const placeKey = placeKeyFor(entity, places, entity.list);
    const batch = placeKey ? firstBatch.get(placeKey) || null : null, coarse = placeKey ? firstCoarse.get(placeKey) || null : null;
    let radius = {};
    if (coordinates) {
      const near = await photos.aggregate([
        { $geoNear: { near: { type: 'Point', coordinates }, distanceField: 'd', maxDistance: 10000, spherical: true, query: OWN_PHOTOS } },
        { $project: { _id: 0, uuid: 1, takenAt: 1, date: 1, country: 1, d: 1 } }, { $sort: { takenAt: 1 } },
      ], { allowDiskUse: true }).toArray();
      // Same country only: Farafenni's 2021 photos 2.6 km away are on the Senegal side of the border.
      const home = sovereign(entity.country);
      radius = earliestDays(near.filter(photo => typeof photo.date === 'string' && !isBlocked(photo)
        && (!home || !photo.country || sovereign(photo.country) === home)).map(photo => ({ date: photo.date.slice(0, 10), km: photo.d / 1000 })));
    }
    if (!coordinates && !placeKey) { rows.push({ ...base, status: 'no-location', reason: 'no-location-or-place', evidence: {} }); continue; }
    const proposal = proposePlaceDate({ batch, manual: placeKey ? firstManual.get(placeKey) || null : null, radius });
    rows.push({ ...base, placeKey, ...proposal, evidence: { ...proposal.evidence, coarse } });
  }
  return rows;
}

export async function run(args) {
  try {
    const options = parseDateOptions(args);
    const answers = options.answers ? readAnswers(await readFile(options.answers, 'utf8')) : {};
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    const local = new MongoClient('mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 5000 });
    try {
      await client.connect(); await local.connect();
      const db = client.db(process.env.MONGODB_DB || 'andrewzc');
      const state = await db.collection('timeline').findOne({ _id: 'state:timeline', status: 'complete' });
      if (!state) throw new Error('Atlas timeline is not initialized');
      const [entities, places, spans] = await Promise.all([
        db.collection('entities').find({ list: options.page, been: true }, { projection: { _id: 1, key: 1, list: 1, name: 1, city: 1, country: 1, location: 1, dateVisited: 1 } }).toArray(),
        db.collection('entities').find({ list: 'places' }, { projection: { _id: 0, key: 1, name: 1, country: 1, location: 1 } }).toArray(),
        db.collection('spans').find({ generation: state.activeGeneration, recordStatus: 'active' },
          { projection: { _id: 0, key: 1, kind: 1, activity: 1, name: 1, parentKey: 1, firstLocalDate: 1, lastLocalDate: 1, area: 1 } }).toArray(),
      ]);
      if (!entities.length) throw new Error(`No visited entities on page ${options.page}`);
      if (options.mode === 'visit' && !spans.some(span => span.area)) throw new Error('Spans have no areas yet; run `timeline areas --apply` first');
      for (const key of Object.keys(answers)) if (!entities.some(entity => entity.key === key)) throw new Error(`Answer for unknown entity ${key}`);
      const photos = local.db('photos').collection('photos');
      const rows = options.mode === 'place' ? await placeRows(db, photos, state, entities, places) : [];
      for (const entity of options.mode === 'place' ? [] : entities) {
        const where = locate(entity, places);
        const base = { key: entity.key, name: entity.name, existing: entity.dateVisited || null, location: where?.basis || null };
        if (!where) { rows.push({ ...base, status: 'no-location', reason: 'no-entity-or-city-location', visits: [], spotDays: [] }); continue; }
        const proposal = proposeDate(candidateVisits(where.coordinates, spans), await spotDays(photos, where.coordinates, options.spotMetres),
          await spotDays(photos, where.coordinates, DATE_POLICY.nearKm * 1000), options.day, { trustSpot: options.trustSpot });
        rows.push({ ...base, ...proposal });
      }
      const writes = [];
      for (const row of rows) {
        if (row.existing) continue;
        const date = answers[row.key] || (row.status === 'safe' ? row.date : null);
        if (date) writes.push({ key: row.key, dateVisited: date, source: answers[row.key] ? 'answer' : row.reason });
      }
      const folder = join(options.out, `${options.page}-${new Date().toISOString().replaceAll(':', '-')}`);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'proposals.json'), JSON.stringify({ page: options.page, mode: options.mode, policy: options.mode === 'place' ? PLACE_POLICY : { ...DATE_POLICY, spotMetres: options.spotMetres, day: options.day, trustSpot: options.trustSpot }, writes, rows }, null, 2) + '\n');
      await writeFile(join(folder, 'proposals.md'), report(options.page, rows));
      const count = status => rows.filter(row => !row.existing && row.status === status).length;
      console.log(JSON.stringify({ page: options.page, visited: rows.length, alreadyDated: rows.filter(row => row.existing).length,
        safe: count('safe'), review: count('review'), noEvidence: count('no-evidence') + count('no-location'),
        conflicts: rows.filter(conflict).length, writes: writes.length, folder }, null, 2));
      if (!options.apply) { console.log('Preview only; rerun with --apply to set the missing dates listed under writes.'); return; }
      let modified = 0;
      for (const write of writes) {
        const result = await db.collection('entities').updateOne({ list: options.page, key: write.key, been: true, dateVisited: { $exists: false } }, { $set: { dateVisited: write.dateVisited } });
        modified += result.modifiedCount;
      }
      await writeFile(join(folder, 'result.json'), JSON.stringify({ requested: writes.length, modified }, null, 2) + '\n');
      console.log(JSON.stringify({ requested: writes.length, modified }));
    } finally { await client.close(); await local.close(); }
  } catch (error) { console.error(`Timeline dates failed: ${error.message}`); process.exitCode = 1; }
}
