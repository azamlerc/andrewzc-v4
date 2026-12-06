#!/usr/bin/env node
// Shoebox metadata extraction. Source is always opened read-only; no Atlas access.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const RULES_VERSION = 'shoebox-all-v2';
const CATEGORY_SQL = 'SELECT Z_PK AS id,ZCATID AS categoryId,ZNAME AS name,ZPARENT AS parent,ZORIGINAL AS original FROM ZCATEGORY';
const GEO_BRANCHES = new Set(['Europe', 'Asia Pacific', 'North America', 'South America', 'Africa']);
const THEMATIC_BRANCHES = new Set(['European Union', 'UNESCO Sites', 'Frontiers', 'Our Homes']);

export function makeHierarchy(rows) {
  const nodes = new Map(rows.map(row => [row.id, row]));
  const originals = new Map();
  function canonical(id, visiting = new Set()) {
    if (originals.has(id)) return originals.get(id);
    if (!nodes.has(id)) throw new Error(`Missing category ${id}`);
    if (visiting.has(id)) throw new Error(`Alias cycle at category ${id}`);
    visiting.add(id);
    const original = nodes.get(id).original;
    const result = original ? canonical(original, visiting) : id;
    visiting.delete(id);
    originals.set(id, result);
    return result;
  }
  for (const id of nodes.keys()) canonical(id);
  // Canonical nodes inherit both their own parents and geographic parents of aliases.
  const parents = new Map();
  for (const node of nodes.values()) {
    if (!node.parent) continue;
    const child = canonical(node.id), parent = canonical(node.parent);
    if (child === parent) throw new Error(`Self-parent through alias at ${node.id}`);
    if (!parents.has(child)) parents.set(child, new Set());
    parents.get(child).add(parent);
  }
  const cache = new Map();
  function ancestors(id, visiting = new Set()) {
    id = canonical(id);
    if (cache.has(id)) return cache.get(id);
    if (visiting.has(id)) throw new Error(`Category ancestry cycle at ${id}`);
    visiting.add(id);
    const result = new Set([id]);
    for (const parent of parents.get(id) || []) {
      for (const ancestor of ancestors(parent, visiting)) result.add(ancestor);
    }
    visiting.delete(id);
    cache.set(id, result);
    return result;
  }
  for (const id of nodes.keys()) ancestors(id);
  function path(id) {
    const result = [], seen = new Set();
    while (id) {
      if (seen.has(id)) throw new Error(`Physical ancestry cycle at ${id}`);
      seen.add(id);
      const node = nodes.get(id);
      if (!node) throw new Error(`Missing path category ${id}`);
      result.unshift(node);
      id = node.parent;
    }
    return result;
  }
  function findRoot(categoryId) {
    const matches = rows.filter(row => row.categoryId === categoryId);
    if (matches.length !== 1) throw new Error(`Expected one category ${categoryId}`);
    return matches[0].id;
  }
  return { nodes, parents, canonical, ancestors, path, findRoot };
}

const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function dateParts(date) {
  return Object.fromEntries(calendar.formatToParts(date).map(p => [p.type, p.value]));
}
export function parseCategoryDate(names) {
  if (names.length < 1 || names.length > 3 || !/^\d{4}$/.test(names[0])) return null;
  if (names.slice(1).some(n => !/^\d{1,2}$/.test(n))) return null;
  const [year, month = '1', day = '1'] = names;
  const localDate = `${year}-${String(Number(month)).padStart(2, '0')}-${String(Number(day)).padStart(2, '0')}`;
  const parsed = new Date(`${localDate}T00:00:00.000Z`);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== localDate) return null;
  return { localDate, precision: ['year', 'month', 'day'][names.length - 1] };
}
export function resolveDate(tags, creationSeconds, hierarchy, datesRoot) {
  const values = [];
  for (const tag of tags) {
    const chain = hierarchy.path(hierarchy.canonical(tag));
    const rootIndex = chain.findIndex(n => n.id === datesRoot);
    if (rootIndex < 0) continue;
    const parsed = parseCategoryDate(chain.slice(rootIndex + 1).map(n => n.name));
    if (parsed) values.push({ ...parsed, category: tag });
  }
  // Parent year/month tags add no conflicting information to a more specific date.
  const distinct = [...new Map(values.map(v => [v.localDate + ':' + v.precision, v])).values()];
  const specificity = { year: 4, month: 7, day: 10 };
  const leaves = distinct.filter(a => !distinct.some(b => specificity[b.precision] > specificity[a.precision]
    && b.localDate.slice(0, specificity[a.precision]) === a.localDate.slice(0, specificity[a.precision])));
  if (!leaves.length) return { dateIssue: 'missing-numeric-date-category' };
  if (leaves.length > 1) return { dateIssue: 'conflicting-date-categories', categoryDates: leaves };
  const { localDate, precision } = leaves[0];
  const base = { localDate, precision, date: `${localDate}T00:00:00.000Z`, dateBasis: 'category-date-only', takenAt: null };
  if (precision !== 'day' || creationSeconds == null || !Number.isFinite(creationSeconds)) return base;
  const creation = new Date((creationSeconds + 978307200) * 1000);
  if (!Number.isFinite(+creation)) return { ...base, dateIssue: 'invalid-creation-date' };
  const p = dateParts(creation), renderedDay = `${p.year}-${p.month}-${p.day}`;
  if (renderedDay !== localDate) return { ...base, dateIssue: 'creation-day-disagrees' };
  if (`${p.hour}:${p.minute}:${p.second}` === '00:00:00') return { ...base, dateIssue: 'midnight-day-only' };
  return { ...base, precision: 'second', takenAt: creation.toISOString(), date: creation.toISOString(),
    dateBasis: 'category-date-with-consistent-creation-order', orderingConvention: 'Europe/Amsterdam' };
}

export function makeLocationResolver(categories, h) {
  const placesRoot = h.findRoot('0000000003');
  const geoRoots = new Set(categories.filter(c => c.parent === placesRoot && GEO_BRANCHES.has(c.name)).map(c => h.canonical(c.id)));
  const rollupRoots = new Set(categories.filter(c => ['Den Haag', 'Delft'].includes(c.name)
    && [...h.ancestors(c.id)].some(id => h.nodes.get(id).name === 'Netherlands')).map(c => h.canonical(c.id)));
  const rolledUp = id => [...rollupRoots].some(root => h.ancestors(id).has(root));
  const ourCities = categories.filter(c => c.name === 'Our Cities' && c.parent === placesRoot);
  const sourceCityRoots = new Set(categories.filter(c => ourCities.some(root => c.parent === root.id)).map(c => h.canonical(c.id)));
  function sameWorkingArea(a, b) {
    return (rolledUp(a) && rolledUp(b)) || [...sourceCityRoots].some(root => h.ancestors(a).has(root) && h.ancestors(b).has(root));
  }
  const pathsCache = new Map();
  function geographicPaths(id) {
    id = h.canonical(id);
    if (pathsCache.has(id)) return pathsCache.get(id);
    if (id === placesRoot) return [[]];
    if (THEMATIC_BRANCHES.has(h.nodes.get(id).name)) return [];
    const paths = [];
    for (const parent of h.parents.get(id) || []) {
      for (const path of geographicPaths(parent)) paths.push([...path, id]);
    }
    const geographic = [...new Map(paths.filter(path => geoRoots.has(path[0])).map(path => [path.join('/'), path])).values()];
    // A direct continent child starts the geographic path.
    const result = geoRoots.has(id) ? [[id]] : geographic;
    pathsCache.set(id, result);
    return result;
  }
  function describe(id) {
    return { id, categoryId: h.nodes.get(id).categoryId, path: h.path(id).map(c => c.name).join('/'),
      geographicPaths: geographicPaths(id).map(path => path.map(node => h.nodes.get(node).name)) };
  }
  function resolveTags(tags) {
    const placeTags = [...new Set(tags.map(tag => h.canonical(tag)).filter(tag => h.ancestors(tag).has(placesRoot)))];
    const leaves = placeTags.filter(a => !placeTags.some(b => a !== b && h.ancestors(b).has(a)));
    const geographic = leaves.filter(tag => geographicPaths(tag).some(path => path.length));
    const incompatible = geographic.filter(a => geographic.some(b => a !== b
      && !h.ancestors(a).has(b) && !h.ancestors(b).has(a) && !sameWorkingArea(a, b)));
    const rolled = geographic.length > 0 && geographic.every(rolledUp);
    return { sourcePlaceCategories: leaves.map(describe),
      conflictingPlaceCategories: incompatible.map(describe),
      place: rolled && !incompatible.length ? { list: 'places', key: 'hague' } : null,
      city: rolled && !incompatible.length ? 'Den Haag' : null,
      country: rolled && !incompatible.length ? 'NL' : null,
      locationResolution: incompatible.length ? 'conflicting-tags' : !geographic.length ? 'no-geographic-tag'
        : rolled ? 'reviewed-area-rollup' : 'pending-place-mapping' };
  }
  return { resolveTags, geographicPaths, describe, rolledUp };
}

export function extractAll(categories, photos, links, scope = 'all') {
  const h = makeHierarchy(categories), datesRoot = h.findRoot('0000000005');
  const resolver = makeLocationResolver(categories, h);
  const photographers = categories.filter(c => c.name === 'Photographers' && h.path(c.id).some(p => p.name === 'People'));
  if (photographers.length !== 1) throw new Error('Expected one People/Photographers root');
  const photographerRoot = h.canonical(photographers[0].id);
  const tagsByPhoto = new Map();
  for (const link of links) {
    if (!tagsByPhoto.has(link.photo)) tagsByPhoto.set(link.photo, new Set());
    tagsByPhoto.get(link.photo).add(link.category);
  }
  const records = photos.map(photo => {
    const tags = [...(tagsByPhoto.get(photo.id) || [])];
    if (scope === 'den-haag' && !tags.some(resolver.rolledUp)) throw new Error(`Photo ${photo.id} is outside Den Haag/Delft`);
    const location = resolver.resolveTags(tags);
    const otherPhotographers = tags.filter(tag => h.ancestors(tag).has(photographerRoot));
    const resolvedDate = resolveDate(tags, photo.creationSeconds, h, datesRoot);
    const exclusions = [];
    if (otherPhotographers.length) exclusions.push('other-photographer');
    if (location.conflictingPlaceCategories.length) exclusions.push('conflicting-geographic-tags');
    if (location.locationResolution === 'no-geographic-tag') exclusions.push('missing-geographic-tag');
    if (!resolvedDate.localDate) exclusions.push(resolvedDate.dateIssue);
    return { sourceId: `shoebox:${photo.id}`, source: 'shoebox', extractionScope: scope,
      originalFilename: photo.filename, width: photo.width, height: photo.height,
      creationSeconds: photo.creationSeconds, ...resolvedDate,
      ...location,
      sourceDateCategoryIds: tags.filter(tag => h.ancestors(tag).has(datesRoot)),
      photographerCategoryIds: otherPhotographers, eligible: !exclusions.length, exclusions,
      batchReady: !exclusions.length && location.place !== null,
      rulesVersion: RULES_VERSION };
  });
  return { records, hierarchy: h, resolver };
}

// Kept for the Den Haag regression tests and a scoped rerun.
export const extractCandidates = (categories, photos, links) => extractAll(categories, photos, links, 'den-haag');

function tally(rows, pick) {
  const counts = {};
  for (const row of rows) { const key = pick(row) ?? 'none'; counts[key] = (counts[key] || 0) + 1; }
  return counts;
}
export function summarize(records) {
  const eligible = records.filter(r => r.eligible);
  const dated = eligible.map(r => r.localDate).sort();
  const days = [...new Set(eligible.filter(r => ['day', 'second'].includes(r.precision)).map(r => r.localDate))].sort();
  const yearly = Object.keys(tally(eligible, r => r.localDate.slice(0, 4))).sort().map(year => {
    const rows = eligible.filter(r => r.localDate.startsWith(year));
    const dates = rows.map(r => r.localDate).sort();
    return { year, photos: rows.length, observedDays: new Set(rows.filter(r => ['day', 'second'].includes(r.precision)).map(r => r.localDate)).size,
      first: dates[0], last: dates.at(-1) };
  });
  const gaps = days.slice(1).map((day, i) => ({ after: days[i], before: day,
    unobservedDays: Math.round((Date.parse(day) - Date.parse(days[i])) / 86400000) - 1 }))
    .filter(g => g.unobservedDays > 0).sort((a, b) => b.unobservedDays - a.unobservedDays).slice(0, 12);
  const dayCounts = tally(eligible.filter(r => ['day', 'second'].includes(r.precision)), r => r.localDate);
  const daily = days.map(day => ({ day, photos: dayCounts[day] }));
  return { rulesVersion: RULES_VERSION, candidatePhotos: records.length, uniqueSourceIds: new Set(records.map(r => r.sourceId)).size,
    eligiblePhotos: eligible.length, excludedPhotos: records.length - eligible.length,
    exclusions: tally(records.flatMap(r => r.exclusions), r => r),
    first: dated[0] ?? null, last: dated.at(-1) ?? null, observedDays: days.length,
    precision: tally(eligible, r => r.precision), dateIssues: tally(records, r => r.dateIssue),
    locationResolution: tally(records, r => r.locationResolution), batchReadyPhotos: eligible.filter(r => r.batchReady).length,
    eligibleWorkingAreas: tally(eligible.filter(r => r.place), r => r.city),
    sourceLocationLeaves: new Set(records.flatMap(r => r.sourcePlaceCategories.map(c => c.id))).size,
    yearly, longestObservationGaps: gaps, daily,
    interpretation: 'Source observations, not inferred stays. Eligible means date and non-conflicting geographic evidence; most places still need town/region/country mapping before batching. Nominal dates are not exact instants.' };
}

function query(source, sql) {
  return JSON.parse(execFileSync('sqlite3', ['-readonly', '-json', source, sql], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }) || '[]');
}
export async function main(args) {
  const options = { source: join(homedir(), 'Pictures/Photos.sbox'), out: null, writeLocal: false, scope: 'all' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source' && args[i + 1]) options.source = resolve(args[++i]);
    else if (args[i] === '--out' && args[i + 1]) options.out = resolve(args[++i]);
    else if (args[i] === '--write-local') options.writeLocal = true;
    else if (args[i] === '--scope' && args[i + 1]) options.scope = args[++i];
    else throw new Error('Usage: node migrations/import-shoebox.js [--scope all|den-haag] [--source file] [--out directory] [--write-local]');
  }
  if (!['all', 'den-haag'].includes(options.scope)) throw new Error('Scope must be all or den-haag');
  options.out ??= resolve(options.scope === 'all' ? 'output/timeline-shoebox' : 'output/timeline-den-haag');
  const before = statSync(options.source);
  const categories = query(options.source, CATEGORY_SQL), h = makeHierarchy(categories);
  const selectionResolver = makeLocationResolver(categories, h);
  const selected = options.scope === 'all' ? [] : categories.filter(c => selectionResolver.rolledUp(c.id)).map(c => c.id);
  if (options.scope !== 'all' && (!selected.length || selected.some(id => !Number.isSafeInteger(id)))) throw new Error('Invalid selected category IDs');
  const candidates = options.scope === 'all' ? 'SELECT Z_PK FROM ZPHOTO'
    : `SELECT DISTINCT Z_3PHOTOS FROM Z_2PHOTOS WHERE Z_2CATEGORIES1 IN (${selected.join(',')})`;
  const photos = query(options.source, `SELECT Z_PK AS id,ZNAME AS filename,ZIMAGEWIDTH AS width,ZIMAGEHEIGHT AS height,ZCREATIONDATE AS creationSeconds FROM ZPHOTO WHERE Z_PK IN (${candidates}) ORDER BY Z_PK`);
  const links = query(options.source, `SELECT DISTINCT Z_3PHOTOS AS photo,Z_2CATEGORIES1 AS category FROM Z_2PHOTOS WHERE Z_3PHOTOS IN (${candidates}) ORDER BY Z_3PHOTOS,Z_2CATEGORIES1`);
  const { records, resolver } = extractAll(categories, photos, links, options.scope);
  const summary = summarize(records);
  const after = statSync(options.source);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('Source changed during extraction; retry');
  if (summary.candidatePhotos !== summary.uniqueSourceIds) throw new Error('Duplicate source photo identities');
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, 'photos.ndjson'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(join(options.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(join(options.out, 'categories.json'), JSON.stringify(categories, null, 2) + '\n');
  const issues = records.filter(r => !r.eligible).map(r => Object.fromEntries(
    ['sourceId', 'originalFilename', 'exclusions', 'dateIssue', 'categoryDates', 'locationResolution', 'conflictingPlaceCategories']
      .filter(key => key in r).map(key => [key, r[key]])));
  writeFileSync(join(options.out, 'issues.json'), JSON.stringify(issues, null, 2) + '\n');
  const mappings = [...new Map(records.flatMap(r => r.sourcePlaceCategories).map(c => [c.id, { ...c,
    proposedPlace: resolver.rolledUp(c.id) ? { list: 'places', key: 'hague' } : null,
    country: resolver.rolledUp(c.id) ? 'NL' : null, reviewStatus: 'draft' }])).values()];
  writeFileSync(join(options.out, 'places.json'), JSON.stringify(mappings, null, 2) + '\n');
  writeFileSync(join(options.out, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), source: options.source,
    sourceSize: before.size, sourceMtime: before.mtime.toISOString(), selectedCategoryCount: selected.length,
    sql: { categories: CATEGORY_SQL, candidates }, completeScope: options.scope,
    rulesVersion: RULES_VERSION, counts: { candidates: records.length, eligible: summary.eligiblePhotos } }, null, 2) + '\n');
  if (options.writeLocal) {
    const { MongoClient, BSON } = await import('mongodb');
    const client = new MongoClient('mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 5000 });
    try {
      await client.connect();
      const db = client.db('photos');
      // Source caches are rebuildable, but preserve the prior cache/mappings before updating.
      const snapshotDir = join(options.out, 'snapshots', new Date().toISOString().replaceAll(':', '-'));
      mkdirSync(snapshotDir, { recursive: true });
      for (const name of ['shoebox', 'shoeboxPlaces']) {
        const prior = await db.collection(name).find({}).toArray();
        const serialized = prior.map(doc => JSON.stringify(BSON.EJSON.serialize(doc, { relaxed: false })));
        if (serialized.some(line => !BSON.EJSON.deserialize(JSON.parse(line)))) throw new Error('Snapshot validation failed');
        writeFileSync(join(snapshotDir, `${name}.ejson.ndjson`), serialized.length ? serialized.join('\n') + '\n' : '');
      }
      const changes = { matched: 0, modified: 0, inserted: 0 };
      for (let i = 0; i < records.length; i += 1000) {
        const result = await db.collection('shoebox').bulkWrite(records.slice(i, i + 1000).map(r => {
          const stale = Object.fromEntries(['localDate', 'precision', 'date', 'dateBasis', 'dateIssue', 'categoryDates', 'orderingConvention']
            .filter(key => !(key in r)).map(key => [key, '']));
          const update = { $set: { ...r, takenAt: r.takenAt ? new Date(r.takenAt) : null } };
          if (Object.keys(stale).length) update.$unset = stale;
          return { updateOne: { filter: { _id: r.sourceId }, update, upsert: true } };
        }));
        changes.matched += result.matchedCount;
        changes.modified += result.modifiedCount;
        changes.inserted += result.upsertedCount;
      }
      if (mappings.length) {
        await db.collection('shoeboxPlaces').bulkWrite(mappings.map(mapping => ({ updateOne: {
          filter: { _id: `shoebox-category:${mapping.id}` }, update: { $setOnInsert: mapping }, upsert: true,
        } })));
        await db.collection('shoeboxPlaces').bulkWrite(mappings.map(mapping => ({ updateOne: {
          filter: { _id: `shoebox-category:${mapping.id}`, reviewStatus: 'draft' }, update: { $set: mapping },
        } })));
      }
      const stored = await db.collection('shoebox').countDocuments({ extractionScope: options.scope, rulesVersion: RULES_VERSION });
      if (stored !== records.length) throw new Error(`Local count mismatch: ${stored} vs ${records.length}`);
      console.log(JSON.stringify({ localCollection: 'photos.shoebox', stored, changes }));
    } finally { await client.close(); }
  }
  const { daily, ...compact } = summary;
  console.log(JSON.stringify({ ...compact, output: options.out }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
