import { topLevelCategory } from './categories.js';
import { createHash } from 'node:crypto';
import { locationKey, nameKey, makeResolver, DEFAULT_POLICY, point, distanceKm } from './locations.js';

const DAY = 86400000;
const time = value => +new Date(value);
const first = row => time(row.first ?? row.observedFirst);
const last = row => time(row.last ?? row.observedLast);
const iso = value => new Date(value).toISOString();
// Preserve the user's country/territory identities; administrative containment
// is a separate comparison, never an instruction to erase a territory code.
const country = location => location?.country || null;
const sovereign = location => country(location)?.split('-')[0] || null;
// Continents for home countries; unknown codes infer nothing.
const CONTINENTS = {
  europe: 'AD AT BE BG CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IS IT LI LT LU LV MC MT NL NO PL PT RO RS RU SE SI SK SM UA',
  northAmerica: 'US CA MX',
  africa: 'SN MA TN EG KE RW BJ TG BF GM NG GH ZA',
  asia: 'KR JP CN IN SG TH VN AE TW HK',
};
const continentByCountry = new Map(Object.entries(CONTINENTS).flatMap(([name, codes]) => codes.split(' ').map(code => [code, name])));
const continentOf = code => continentByCountry.get(String(code || '').split('-')[0]) || null;
const transitRoles = new Set(['approach-or-return', 'airport-connection', 'return-transit']);
export const cleanupKey = (kind, values) => `${kind}:${createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24)}`;
export const CLEANUP_POLICY = {
  maxNoisePhotos: 10, minFlankPhotos: 10, maxNoiseRatio: 0.1,
  maxNoiseHours: 72, maxReturnDays: 7, mergeGapDays: 7,
  observationGapDays: 14, homeClusterGapDays: 45, homeClusterDays: 90,
  transitPhotos: 25, transitHours: 18,
};

export function cleanupPolicy(overrides = {}) {
  for (const key of Object.keys(overrides)) if (!(key in CLEANUP_POLICY)) throw new Error(`Unknown cleanup policy ${key}`);
  const policy = { ...CLEANUP_POLICY, ...overrides };
  for (const [key, value] of Object.entries(policy)) if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid cleanup policy ${key}`);
  return policy;
}

function compatible(a, b) {
  return locationKey(a) === locationKey(b)
    || (country(a) && country(a) === country(b) && (a.level !== 'city' || b.level !== 'city'));
}

function mergeBatches(rows, noise = []) {
  const start = rows[0], end = rows.reduce((a, b) => last(a) >= last(b) ? a : b);
  const members = [...new Set(rows.flatMap(row => row.originalBatchKeys || [row.key]))];
  const signals = {};
  for (const row of rows) for (const [signal, count] of Object.entries(row.reviewSignals || {})) signals[signal] = (signals[signal] || 0) + count;
  const key = cleanupKey('batch-merged', [locationKey(start.location), members]);
  return { ...start, _id: key, key, last: end.last, lastPrecision: end.lastPrecision,
    lastLocalDate: end.lastLocalDate, lastPhotoId: end.lastPhotoId, lastReviewSignals: end.lastReviewSignals,
    evidenceWindowEnd: end.evidenceWindowEnd || end.last,
    photoCount: rows.reduce((sum, row) => sum + row.photoCount, 0),
    coarseDatedCount: rows.reduce((sum, row) => sum + (row.coarseDatedCount || 0), 0),
    // Overlapping windows can count the same unlocated observation; do not add them as unique photos.
    unlocatedInWindow: null,
    sources: [...new Set(rows.flatMap(row => row.sources || []))].sort(), reviewSignals: signals,
    originalBatchKeys: members,
    removedNoiseBatchKeys: [...new Set([...rows.flatMap(row => row.removedNoiseBatchKeys || []), ...noise.flatMap(row => row.originalBatchKeys || [row.key])])],
    cleanupRule: noise.length ? 'dense-A-sparse-B-dense-A' : 'adjacent-same-place',
  };
}

export function cleanNoise(input, options = {}) {
  const policy = cleanupPolicy(options);
  let rows = [...input].sort((a, b) => first(a) - first(b) || a.key.localeCompare(b.key));
  const noise = [], actions = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i];
      if (a.reviewStatus === 'reviewed') continue;
      const adjacent = rows[i + 1];
      if (adjacent.reviewStatus !== 'reviewed' && locationKey(a.location) === locationKey(adjacent.location)
        && first(adjacent) - last(a) <= policy.mergeGapDays * DAY && first(adjacent) >= last(a)) {
        const merged = mergeBatches([a, adjacent]);
        actions.push({ rule: 'adjacent-same-place', before: [a.key, adjacent.key], after: merged.key });
        rows.splice(i, 2, merged); changed = true; break;
      }
      if (a.photoCount < policy.minFlankPhotos) continue;
      for (let j = i + 2; j < Math.min(rows.length, i + 12); j++) {
        const b = rows[j], middle = rows.slice(i + 1, j);
        const interruptions = middle.filter(row => !compatible(a.location, row.location));
        const count = interruptions.reduce((sum, row) => sum + row.photoCount, 0);
        if (count > policy.maxNoisePhotos) break;
        if (locationKey(a.location) !== locationKey(b.location) || b.photoCount < policy.minFlankPhotos) continue;
        if (b.reviewStatus === 'reviewed' || middle.some(row => row.reviewStatus === 'reviewed')) break;
        if (count / (a.photoCount + b.photoCount) > policy.maxNoiseRatio
          || first(b) - last(a) > policy.maxReturnDays * DAY
          || Math.max(...interruptions.map(last)) - Math.min(...interruptions.map(first)) > policy.maxNoiseHours * 3600000
          || first(b) < last(a) || !interruptions.length) break;
        const context = middle.filter(row => compatible(a.location, row.location));
        if (context.length) {
          // Preserve coarse evidence as coarse; destination grouping will join
          // A across it without falsely promoting regional photos to city GPS.
          const remove = new Set(interruptions.map(row => row.key));
          for (const row of interruptions) noise.push({ ...row, noiseReason: 'dense-A-sparse-B-dense-A', flanks: [a.key, b.key] });
          actions.push({ rule: 'dense-A-sparse-B-dense-A', before: [a.key, b.key], noise: [...remove], retainedCoarseContext: context.map(row => row.key) });
          rows = rows.filter(row => !remove.has(row.key)); changed = true; break;
        }
        const merged = mergeBatches([a, b], middle);
        for (const row of middle) noise.push({ ...row, noiseReason: 'dense-A-sparse-B-dense-A', flanks: [a.key, b.key] });
        actions.push({ rule: 'dense-A-sparse-B-dense-A', before: [a.key, b.key], noise: middle.map(row => row.key), after: merged.key });
        rows.splice(i, j - i + 1, merged); changed = true; break;
      }
      if (changed) break;
    }
  }
  const beforeCount = input.reduce((sum, row) => sum + row.photoCount, 0);
  const afterCount = rows.reduce((sum, row) => sum + row.photoCount, 0);
  const noiseCount = noise.reduce((sum, row) => sum + row.photoCount, 0);
  if (beforeCount !== afterCount + noiseCount) throw new Error('Noise cleanup photo accounting failed');
  return { batches: rows, noise, actions, policy };
}

function baseSpan(kind, rows, suffix = '') {
  const begin = rows[0], end = rows.reduce((a, b) => last(a) >= last(b) ? a : b);
  const key = cleanupKey(kind, [suffix, iso(first(begin)), iso(last(end)), rows.map(row => locationKey(row.location))]);
  return { _id: key, key, kind, reviewStatus: 'draft', recordStatus: 'active', visibility: 'private',
    observedFirst: iso(first(begin)), observedLast: iso(last(end)), firstLocalDate: begin.firstLocalDate, lastLocalDate: end.lastLocalDate,
    boundaryStatus: 'observations-only', photoCount: rows.reduce((sum, row) => sum + row.photoCount, 0),
    countries: [...new Set(rows.map(row => country(row.location)).filter(Boolean))],
    parentKey: null, childKeys: [], purpose: 'unknown', modes: [],
    generatedBy: 'timeline-cleanup-v1',
  };
}

// Same country alone is not enough to attach a named region to a city.
// Keep noise compatibility separate: coarse evidence still must not be discarded.
function destinationCompatible(a, b, metadata = []) {
  if (locationKey(a) === locationKey(b)) return true;
  if (!country(a) || !country(b)) return false;
  if (a.level === 'country' && country(b).startsWith(country(a) + '-')) return true;
  if (b.level === 'country' && country(a).startsWith(country(b) + '-')) return true;
  if (country(a) !== country(b)) return false;
  if (a.level === 'country' || b.level === 'country') return true;
  if (a.level !== b.level && nameKey(a.name) === nameKey(b.name)) return true;
  const city = a.level === 'city' ? a : b.level === 'city' ? b : null;
  const region = a.level === 'region' ? a : b.level === 'region' ? b : null;
  return !!(city && region && metadata.some(row => row.kind === 'city-region'
    && row.place?.key === city.place.key && sovereign(row) === sovereign(region)
    && nameKey(row.region) === nameKey(region.name)));

}

export function destinationVisits(batches, policy = CLEANUP_POLICY, metadata = []) {
  const groups = [];
  for (const original of batches) {
    // A source-backed hierarchy may roll a provincial label up to its region.
    // Raw batches retain their original geography and identifiers.
    const parents = metadata.filter(row => row.kind === 'region-containment'
      && row.country === original.location.country && original.location.level === 'region'
      && nameKey(row.child) === nameKey(original.location.name));
    const names = [...new Set(parents.map(row => row.parent))];
    let batch = names.length === 1 ? { ...original, location: { ...original.location, name: names[0] } } : original;
    const territories = metadata.filter(row => row.kind === 'territory-country' && row.reviewStatus === 'reviewed'
      && batch.location.level === 'region' && nameKey(row.name) === nameKey(batch.location.name)
      && row.parentCountry === sovereign(batch.location));
    const territoryCodes = [...new Set(territories.map(row => row.country))];
    if (territoryCodes.length === 1) batch = { ...batch, location: { ...batch.location, country: territoryCodes[0] } };
    const current = groups.at(-1);
    const specific = current?.filter(row => row.location.level === 'city');
    const anchor = specific?.at(-1) || current?.at(-1);
    if (current && first(batch) - last(current.at(-1)) <= policy.mergeGapDays * DAY
      && destinationCompatible(anchor.location, batch.location, metadata)) current.push(batch);
    else groups.push([batch]);
  }
  return groups.map(rows => {
    const fine = rows.filter(row => row.location.level === 'city');
    const support = fine.length ? fine : rows;
    const span = baseSpan('destination', support, locationKey(support[0].location));
    return { ...span, countries: [country(support[0].location)].filter(Boolean), location: support[0].location, place: support[0].location.place || null,
      name: support[0].location.name, supportingBatchKeys: rows.map(row => row.key),
      contextPhotoCount: rows.reduce((sum, row) => sum + row.photoCount, 0),
      contextFirst: iso(first(rows[0])), contextLast: iso(Math.max(...rows.map(last))),
      contextFirstLocalDate: rows[0].firstLocalDate, contextLastLocalDate: rows.at(-1).lastLocalDate,
    };
  });
}

export function resolveHomePlaces(homes, places, batchPolicy = DEFAULT_POLICY) {
  const resolver = makeResolver(places, batchPolicy);
  const results = [];
  for (const home of homes) {
    // Andrew explicitly says ownership/camping at Oscawana is not yet a home.
    if (home.key === 'putnam-valley') continue;
    const resolved = resolver.photos({ city: home.city || home.name, country: home.country }).location;
    if (resolved?.place) results.push({ home: { list: 'homes', key: home.key }, place: resolved.place, name: home.name });
  }
  return results;
}

function explicitHomeScope(placeKey, date) {
  const year = Number(date.slice(0, 4));
  // The conversation establishes an end by the 7 November review, not an
  // invented exact departure date or an ongoing home after that review.
  if (placeKey === 'new-york-city') return year >= 2015 && date <= '2026-11-07';
  if (placeKey === 'brussels') return year >= 2026; // Current home confirmed in the conversation; exact start unresolved.
  // These place members are the farm's working area, not separate assertions of ownership.
  if (['ally', 'brioude'].includes(placeKey)) return year >= 2012 && year <= 2023;
  return false;
}

export function inferHomeRelationships(batches, homes, places, policy = CLEANUP_POLICY, batchPolicy = DEFAULT_POLICY, metadata = []) {
  const mappings = resolveHomePlaces(homes, places, batchPolicy);
  // A reviewed home area makes every place within its radius part of one home
  // (Le Feuil: Blassac, Langeac, Brioude, Ally and nearby), for all observed visits.
  const area = metadata.find(row => row.kind === 'home-area' && row.reviewStatus === 'reviewed');
  const areaKeys = new Set(area ? places.filter(place => point(place.location)
    && distanceKm(point(place.location), area.center) <= area.radiusKm).map(place => place.key) : []);
  if (area) {
    for (let i = mappings.length - 1; i >= 0; i--) if (mappings[i].home.key === area.home) mappings.splice(i, 1);
    for (const key of areaKeys) mappings.push({ home: { list: 'homes', key: area.home }, place: { list: 'places', key }, name: area.name });
  } else {
    for (const key of ['ally', 'brioude']) if (places.some(place => place.key === key)) {
      mappings.push({ home: { list: 'homes', key: 'auvergne' }, place: { list: 'places', key }, name: 'Le Feuil / Auvergne' });
    }
  }
  const relations = [];
  for (const mapping of mappings) {
    // A reviewed home period may also name region labels that mean this home
    // (photos tagged "Brussels-Capital Region" rather than the city).
    const periodRegions = new Set(metadata.filter(row => row.kind === 'home-period' && row.reviewStatus === 'reviewed'
      && row.place?.key === mapping.place.key).flatMap(row => (row.regionNames || []).map(nameKey)));
    const isolatedPeriods = metadata.filter(row => row.kind === 'home-period' && row.reviewStatus === 'reviewed'
      && row.place?.key === mapping.place.key && row.isolated === true);
    for (const period of isolatedPeriods) {
      const selected = batches.filter(row => row.firstLocalDate >= period.from && row.firstLocalDate <= period.to
        && row.location.place?.key === mapping.place.key);
      if (!selected.length) continue;
      const relation = baseSpan('home', selected, mapping.place.key);
      relations.push({ ...relation, name: mapping.name, place: mapping.place, home: mapping.home,
        activity: 'home-relationship', role: 'relationship', basis: 'user-home-period; observed-bounds-only', needsReview: true });
    }
    const anchors = batches.filter(row => row.location.place?.key === mapping.place.key
      || (row.location.level === 'region' && periodRegions.has(nameKey(row.location.name))
        && metadata.some(period => period.kind === 'home-period' && period.place?.key === mapping.place.key
          && row.firstLocalDate >= period.from && (!period.to || row.firstLocalDate <= period.to))));
    const clusters = [];
    for (const row of anchors) {
      const cluster = clusters.at(-1);
      if (cluster && first(row) - last(cluster.at(-1)) <= policy.homeClusterGapDays * DAY) cluster.push(row);
      else clusters.push([row]);
    }
    for (const cluster of clusters) {
      const duration = (last(cluster.at(-1)) - first(cluster[0])) / DAY;
      const inArea = areaKeys.has(mapping.place.key);
      const explicit = !inArea && cluster.some(row => explicitHomeScope(mapping.place.key, row.firstLocalDate));
      const dakarContext = mapping.place.key === 'dakar' && duration >= 60;
      const confirmed = metadata.find(row => row.kind === 'home-place' && row.reviewStatus === 'reviewed'
        && row.place?.key === mapping.place.key && row.scope === 'all-observed-visits');
      // Reviewed home periods (for example Brussels from 2024); several may apply.
      const inPeriod = (period, row) => row.firstLocalDate >= period.from && (!period.to || row.firstLocalDate <= period.to);
      const periods = metadata.filter(row => row.kind === 'home-period' && row.reviewStatus === 'reviewed' && row.isolated !== true && row.place?.key === mapping.place.key);
      const period = cluster.some(batch => periods.some(row => inPeriod(row, batch)));
      if (!inArea && !explicit && !confirmed && !period && !dakarContext && duration < policy.homeClusterDays) continue;
      const longEnough = inArea || confirmed || dakarContext || duration >= policy.homeClusterDays;
      const selected = explicit
        ? cluster.filter(row => explicitHomeScope(mapping.place.key, row.firstLocalDate) || periods.some(p => inPeriod(p, row)))
        : longEnough ? cluster : cluster.filter(row => periods.some(p => inPeriod(p, row)));
      if (!selected.length) continue;
      const relation = baseSpan('home', selected, mapping.place.key);
      if (period && periodRegions.size) relation.regionNames = [...periodRegions];
      relations.push({ ...relation, name: mapping.name, place: mapping.place, home: mapping.home,
        activity: 'home-relationship', role: 'relationship',
        basis: inArea ? 'user-confirmed-home-area; observed-bounds-only' : period && !explicit && !confirmed && !longEnough ? 'user-home-period; observed-bounds-only' : confirmed ? 'user-confirmed-home; observed-bounds-only' : explicit ? 'user-home-period; observed-bounds-only' : dakarContext ? 'user-Dakar-home-context' : 'existing-homes-list-and-long-repeated-presence',
        needsReview: true,
      });
    }
  }
  return relations;
}

// One home can be observed through several places (Auvergne: Brioude and Ally).
const homeIdentity = home => home?.home?.key || home?.place?.key;
const sameHome = (a, b) => Boolean(a && b) && homeIdentity(a) === homeIdentity(b);

function visitHome(visit, relationships) {
  return relationships.find(home => (visit.place?.key === home.place.key
    || (visit.location?.level === 'region' && home.regionNames?.includes(nameKey(visit.location.name))))
    && first(visit) <= last(home) && last(visit) >= first(home));
}

// "A → B" from the first and last destination. A loop that starts and ends in the
// same place is named after it and its most-photographed other destination.
export function tripName(rows) {
  const firstName = rows[0].name, lastName = rows.at(-1).name;
  if (firstName !== lastName) return `${firstName} → ${lastName}`;
  const others = new Map();
  for (const row of rows) if (row.name !== firstName) others.set(row.name, (others.get(row.name) || 0) + row.photoCount);
  if (!others.size) return firstName;
  const [other] = [...others].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return `${firstName} → ${other}`;
}

function tripType(rows) {
  const dates = rows.flatMap(row => [row.contextFirstLocalDate || row.firstLocalDate, row.contextLastLocalDate || row.lastLocalDate]).sort();
  const spread = Math.round((Date.parse(dates.at(-1)) - Date.parse(dates[0])) / DAY);
  return spread === 0 ? 'day-trip' : spread === 1 ? 'overnight-trip' : 'longer-trip';
}

// Reviewed excursions can sit inside a continuous destination stay, just as
// reviewed home continuity can contain day trips. Keep the child's own evidence.
function nestReviewedExcursions(input, metadata) {
  let visits = [...input];
  const nested = [];
  for (const review of metadata.filter(row => row.kind === 'stay-excursion' && row.reviewStatus === 'reviewed')) {
    const inWindow = row => first(row) >= first(review) && last(row) <= last(review);
    const bases = visits.filter(row => row.place?.key === review.basePlace?.key && inWindow(row));
    if (bases.length < 2) continue;
    const start = visits.indexOf(bases[0]), end = visits.indexOf(bases.at(-1));
    const interval = visits.slice(start, end + 1);
    const excursions = interval.filter(row => row.place?.key === review.excursionPlace?.key && inWindow(row));
    if (!excursions.length) continue;
    if (interval.some(row => !bases.includes(row) && !excursions.includes(row))) throw new Error('Unreviewed interruption inside destination stay');
    if (excursions.some(row => row.firstLocalDate !== row.lastLocalDate)) throw new Error('Reviewed day trip spans multiple dates');
    const merged = { ...bases[0], ...baseSpan('destination', bases, locationKey(bases[0].location)),
      activity: 'stay', supportingBatchKeys: bases.flatMap(row => row.supportingBatchKeys || []),
      contextFirst: bases[0].contextFirst, contextLast: bases.at(-1).contextLast,
      contextFirstLocalDate: bases[0].contextFirstLocalDate, contextLastLocalDate: bases.at(-1).contextLastLocalDate,
      contextPhotoCount: interval.reduce((sum, row) => sum + row.contextPhotoCount, 0),
      nestingReviewDecision: review._id,
    };
    for (const child of excursions) {
      child.parentKey = merged.key; child.tripType = 'day-trip';
      child.tripTypeBasis = review.reason; child.nestingReviewDecision = review._id;
      merged.childKeys.push(child.key); nested.push(child);
    }
    visits.splice(start, end - start + 1, merged);
  }
  return { visits, nested };
}

const broadGeographies = new Set(['africa','asia','europe','north america','south america','central america','oceania',
  'northern europe','southern europe','eastern europe','western europe','latin america']);
const broadContext = row => row.location?.level === 'country'
  || (row.location?.level === 'region' && broadGeographies.has(nameKey(row.location.name)));

export function compressDestinationAlternation(input, policy = CLEANUP_POLICY) {
  const rows = [...input], retired = [];
  for (let i=0;i<rows.length;i++) {
    const a=rows[i];
    if(a.kind!=='destination'||a.childKeys.length||a.reviewStatus==='reviewed'||broadContext(a))continue;
    for(let j=i+1;j<rows.length;j++) {
      const b=rows[j];
      if(b.kind!=='destination'||b.childKeys.length||b.reviewStatus==='reviewed'||country(a.location)!==country(b.location)
        || first(b)-last(rows[j-1])>policy.mergeGapDays*DAY)break;
      if(locationKey(a.location)===locationKey(b.location)) {
        const members=rows.slice(i,j+1), anchors=members.filter(row=>locationKey(row.location)===locationKey(a.location));
        const merged={...a,...baseSpan('destination',anchors,'automatic-coarse-context'),parentKey:a.parentKey,
          contextPhotoCount:members.reduce((sum,row)=>sum+(row.contextPhotoCount??row.photoCount),0),
          contextFirst:a.contextFirst||a.observedFirst,contextLast:b.contextLast||b.observedLast,
          contextFirstLocalDate:a.contextFirstLocalDate||a.firstLocalDate,contextLastLocalDate:b.contextLastLocalDate||b.lastLocalDate,
          consolidatedSpanKeys:members.flatMap(row=>row.consolidatedSpanKeys||[row.key]),
          consolidationBasis:'same named place interrupted only by compatible country/continent context'};
        retired.push(...members);rows.splice(i,j-i+1,merged);i--;break;
      }
      if(!broadContext(b))break;
    }
  }
  return {rows,retired};
}

// Several nearby homes visited back and forth (Brussels and Guise) read better as
// one top-level span. Consecutive top-level stays at those homes, transitions
// between them and short trips in between become children of a group span named
// by the review. A run needs at least two of the homes; a single stay is unchanged.
export function groupHomes(top, nodes, review, places = []) {
  const homes = new Set(review.homes);
  // Optional area (center [lon, lat], radiusKm): every destination under a span
  // must be a known place inside it (the Bay Area, not the rest of California).
  const pins = new Map(places.map(place => [place.key, point(place.location)]));
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const destinationsOf = row => row.kind === 'destination' ? [row]
    : (row.childKeys || []).map(key => byKey.get(key)).filter(Boolean).flatMap(destinationsOf);
  // Brief approach/return stops (an airport on the way home) do not count.
  const inArea = row => !review.area || destinationsOf(row).filter(destination => destination.role !== 'approach-or-return').every(destination => {
    const pin = pins.get(destination.place?.key || destination.location?.place?.key);
    return pin && distanceKm(pin, review.area.center) <= review.area.radiusKm;
  });
  const within = row => (!review.countries || (row.countries || []).every(code => review.countries.includes(code))) && inArea(row);
  const unreviewed = row => !row.tripPage && !row.tripSplitReviewDecision
    && !row.presentationReviewDecision && !row.nameReviewDecision && !row.identityReviewDecision;
  // Optional window (local dates) in which every unreviewed top-level stay or trip
  // wholly inside `countries` is itself a member: years when the home was lived in
  // but photos rarely show it as a home stay (Paris, 2011-2012).
  const inWindow = row => review.from && review.to && row.firstLocalDate >= review.from && row.lastLocalDate <= review.to;
  const member = row => (row.kind === 'stay' && homes.has(homeIdentity(row)))
    || (row.kind === 'transit' && homes.has(row.fromHome?.key) && homes.has(row.toHome?.key))
    || (inWindow(row) && ['stay', 'trip'].includes(row.kind) && row.countries?.length && within(row) && unreviewed(row));
  const between = row => row.kind === 'trip' && (review.includeLongerTrips || row.tripType !== 'longer-trip') && unreviewed(row)
    // Optional: only trips wholly inside these countries count as "in between".
    && within(row);
  const ordered = [...top].sort((a, b) => first(a) - first(b) || a.key.localeCompare(b.key));
  const runs = [];
  let run = [], pending = [];
  const close = () => { if (run.length) runs.push(run); run = []; pending = []; };
  for (const row of ordered) {
    if (member(row)) {
      const gapDays = run.length ? (first(row) - last(run.at(-1))) / DAY : 0;
      if (gapDays > (review.maxGapDays || 14)) close();
      run.push(...pending, row); pending = [];
    } else if (run.length && between(row)) pending.push(row);
    else close();
  }
  close();
  for (const rows of runs) {
    const visited = new Set(rows.filter(row => row.kind === 'stay').map(homeIdentity));
    // Optional: a lone home stay is renamed in place (no extra level); a lone
    // local trip is still wrapped so it reads as time at home.
    if (review.singles && rows.length === 1 && !inWindow(rows[0])) continue;
    if (review.singles && rows.length === 1 && rows[0].kind === 'stay') {
      rows[0].name = `At home: ${review.name}`; rows[0].homeGroupReviewDecision = review._id; continue;
    }
    if (visited.size < (review.minHomes ?? 2) || rows.length < (review.singles ? 1 : 2)) continue;
    const begin = rows[0], end = rows.reduce((a, b) => last(a) >= last(b) ? a : b);
    const key = cleanupKey('home-group', [review._id, begin.firstLocalDate]);
    const group = { _id: key, key, kind: 'stay', reviewStatus: 'draft', recordStatus: 'active', visibility: 'private',
      observedFirst: begin.observedFirst, observedLast: end.observedLast, firstLocalDate: begin.firstLocalDate, lastLocalDate: end.lastLocalDate,
      boundaryStatus: 'observations-only', photoCount: rows.reduce((sum, row) => sum + row.photoCount, 0),
      countries: [...new Set(rows.flatMap(row => row.countries || []))], parentKey: null, childKeys: [],
      purpose: null, modes: [], generatedBy: 'timeline-cleanup-v1', name: `At home: ${review.name}`,
      activity: 'home', role: 'at-home', place: null, home: null, homes: [...visited].map(key => ({ list: 'homes', key })),
      homeGroupReviewDecision: review._id,
      needsReview: rows.some(row => row.needsReview) };
    for (const row of rows) { row.parentKey = key; group.childKeys.push(row.key); top.splice(top.indexOf(row), 1); }
    nodes.push(group); top.push(group);
  }
}

// Reviewed place labels for coarse evidence: when photos are tagged only with a
// region or country, a time window says which place they really are (for example
// which Canary island). Only the location used for visits changes; batches keep
// their keys and original geography.
export function relabelBatches(batches, metadata = []) {
  const windows = metadata.filter(row => row.kind === 'place-window' && row.reviewStatus === 'reviewed')
    .flatMap(review => review.windows.map(window => ({ ...window, review })));
  if (!windows.length) return batches;
  return batches.map(batch => {
    const at = first(batch);
    const window = windows.find(row => sovereign(batch.location) === sovereign(row.location)
      && batch.location.level !== 'city' && at >= time(row.from) && at < time(row.to));
    return window ? { ...batch, location: { ...window.location }, originalLocation: batch.location, placeWindowReviewDecision: window.review._id } : batch;
  });
}

// Collapse consecutive siblings inside an existing envelope, including home
// stays with disclosures. Their children become children of the combined row.
export function mergeConsecutiveInnerSpans(nodes, existingSpans = []) {
  const protectedKeys = new Set(existingSpans.filter(row=>row.reviewStatus==='reviewed').map(row=>row.key));
  const signature = row => JSON.stringify([nameKey(row.name),row.kind,row.activity,row.purpose,row.role,
    row.place?.key||row.home?.key||locationKey(row.location),row.tripType,row.modes||[]]);
  const safe = row => row.reviewStatus!=='reviewed' && !protectedKeys.has(row.key)
    && !row.childKeys.some(key=>protectedKeys.has(key)||nodes.find(row=>row.key===key)?.reviewStatus==='reviewed');
  let changed=true;
  while(changed){changed=false;
  for (const parent of [...nodes]) {
    if (!nodes.includes(parent) || !parent.childKeys.length || protectedKeys.has(parent.key) || parent.reviewStatus==='reviewed') continue;
    const ordered=parent.childKeys.map(key=>nodes.find(row=>row.key===key)).sort((a,b)=>first(a)-first(b)||a.key.localeCompare(b.key));
    const runs=[];
    for(const row of ordered){const run=runs.at(-1);if(run&&safe(row)&&run.every(safe)&&signature(run[0])===signature(row))run.push(row);else runs.push([row]);}
    const next=[];
    for(const run of runs){
      if(run.length===1){next.push(run[0].key);continue;}
      const begin=run[0],end=run.reduce((a,b)=>last(a)>=last(b)?a:b);
      const key=cleanupKey('inner-run',[parent.key,run.map(row=>row.key)]);
      const merged={...begin,_id:key,key,observedLast:end.observedLast,lastLocalDate:end.lastLocalDate,
        photoCount:run.reduce((sum,row)=>sum+row.photoCount,0),
        countries:[...new Set(run.flatMap(row=>row.countries||[]))],
        childKeys:run.flatMap(row=>row.childKeys),consolidatedSpanKeys:run.flatMap(row=>row.consolidatedSpanKeys||[row.key]),
        contextLast:end.contextLast||end.observedLast,contextLastLocalDate:end.contextLastLocalDate||end.lastLocalDate,
        contextPhotoCount:run.reduce((sum,row)=>sum+(row.contextPhotoCount??row.photoCount),0),
        consolidationBasis:'consecutive same-name siblings inside an existing parent'};
      for(const childKey of merged.childKeys)nodes.find(row=>row.key===childKey).parentKey=key;
      for(const row of run)nodes.splice(nodes.indexOf(row),1);
      nodes.push(merged);next.push(key);changed=true;
    }
    parent.childKeys=next;
  }
  }
}

// A country's evidence can include both a destination and a connection. Only
// transit-only countries are removed; explicit territory flags remain intact.
export function destinationCountries(root, nodes) {
  const destinations = new Set(), transit = new Set();
  const byKey = new Map(nodes.map(row=>[row.key,row]));
  const visit = (row, inTransit=false) => {
    if (!row) return;
    const travel = inTransit || transitRoles.has(row.role) || row.kind==='transit'
      || row.activity==='travel' || row.activity==='transition';
    if (row.childKeys?.length) {
      if(row.kind==='destination' && country(row.location)) (travel?transit:destinations).add(country(row.location));
      for(const key of row.childKeys) visit(byKey.get(key),travel);
    } else {
      for(const code of row.countries || [country(row.location)].filter(Boolean)) (travel?transit:destinations).add(code);
    }
  };
  for(const key of root.childKeys || []) visit(byKey.get(key));
  return [...new Set(root.coreCountries || root.countries || [])]
    .filter(code=>!transit.has(code)||destinations.has(code));
}

// Arrival flights belong to the destination stay's envelope. Match the next
// episode by its home identity, never an airport name or a shared country.
export function nestArrivalFlights(nodes, top, existingSpans = [], maxGapDays = 14) {
  const ordered=[...top].sort((a,b)=>first(a)-first(b)||a.key.localeCompare(b.key));
  const moved=[];
  for(let i=0;i<ordered.length;i++) {
    const flight=ordered[i], target=ordered[i+1];
    const isFlight=(flight.kind==='transit'||flight.activity==='travel'||flight.activity==='transition')
      && flight.modes?.some(mode=>['flight','plane','air'].includes(mode));
    if(!isFlight || !flight.fromHome?.key || !flight.toHome?.key || !target)continue;
    const targetHomes=[target.home,...(target.homes||[])].filter(Boolean);
    if(target.kind!=='stay'||!targetHomes.some(home=>home.key===flight.toHome.key)
      || first(target)<first(flight)||first(target)-last(flight)>maxGapDays*DAY)continue;
    if([flight,target].some(row=>existingSpans.some(old=>old.key===row.key&&old.reviewStatus==='reviewed')))
      throw new Error('Arrival flight would change a protected reviewed span');
    flight.parentKey=target.key;flight.level='nested';delete flight.category;
    flight.arrivalHomeKey=target.key;
    target.childKeys=[flight.key,...target.childKeys.filter(key=>key!==flight.key)]
      .sort((a,b)=>first(nodes.find(row=>row.key===a))-first(nodes.find(row=>row.key===b)));
    target.arrivalFlightKeys=[...(target.arrivalFlightKeys||[]),flight.key];
    target.photoCount+=flight.photoCount;
    if(target.contextPhotoCount!=null)target.contextPhotoCount+=flight.contextPhotoCount??flight.photoCount;
    if(first(flight)<first(target)){target.observedFirst=flight.observedFirst;target.firstLocalDate=flight.firstLocalDate;}
    if(last(flight)>last(target)){target.observedLast=flight.observedLast;target.lastLocalDate=flight.lastLocalDate;}
    // Destination title, country flags, purpose and home identities stay intact.
    top.splice(top.indexOf(flight),1);moved.push(flight.key);
  }
  return moved;
}

// Hide isolated one-photo evidence after reviewed rewrites, so changing a
// minor stop does not invalidate the stable keys used by those rewrites.
export function pruneSinglePhotoVisits(nodes, top, existingSpans = []) {
  const protectedKeys=new Set();
  const protect=row=>{if(!row||protectedKeys.has(row.key))return;protectedKeys.add(row.key);for(const key of row.childKeys||[])protect(nodes.find(x=>x.key===key));};
  for(const old of existingSpans.filter(row=>row.reviewStatus==='reviewed'))protect(nodes.find(row=>row.key===old.key));
  const removed=[],lostCountries=new Map();
  for(const row of [...nodes]) {
    if(!nodes.includes(row)||row.kind!=='destination'||row.childKeys.length||row.photoCount!==1
      || (row.contextPhotoCount??1)!==1||protectedKeys.has(row.key))continue;
    removed.push(row);
    const parent=nodes.find(x=>x.key===row.parentKey);
    if(parent)parent.childKeys=parent.childKeys.filter(key=>key!==row.key);
    nodes.splice(nodes.indexOf(row),1);
    for(let ancestor=parent;ancestor;ancestor=nodes.find(x=>x.key===ancestor.parentKey)) {
      ancestor.photoCount-=1;if(ancestor.contextPhotoCount!=null)ancestor.contextPhotoCount-=1;
      if(!lostCountries.has(ancestor.key))lostCountries.set(ancestor.key,new Set());
      for(const code of row.countries||[])lostCountries.get(ancestor.key).add(code);
    }
    let empty=parent;
    while(empty&&!empty.childKeys.length&&empty.photoCount===0&&!protectedKeys.has(empty.key)) {
      const above=nodes.find(x=>x.key===empty.parentKey);
      if(above)above.childKeys=above.childKeys.filter(key=>key!==empty.key);
      nodes.splice(nodes.indexOf(empty),1);if(top.includes(empty))top.splice(top.indexOf(empty),1);
      removed.push(empty);empty=above;
    }
  }
  // Recalculate affected envelope bounds without moving any child evidence.
  const changed=new Set(removed.map(row=>row.parentKey));
  let pending=[...changed];
  while(pending.length){const key=pending.shift(),row=nodes.find(x=>x.key===key);if(!row||!row.childKeys.length)continue;
    const children=row.childKeys.map(key=>nodes.find(x=>x.key===key));
    const begin=children.reduce((a,b)=>time(a.contextFirst||a.observedFirst)<=time(b.contextFirst||b.observedFirst)?a:b);
    const end=children.reduce((a,b)=>time(a.contextLast||a.observedLast)>=time(b.contextLast||b.observedLast)?a:b);
    row.observedFirst=begin.contextFirst||begin.observedFirst;row.firstLocalDate=begin.contextFirstLocalDate||begin.firstLocalDate;
    row.observedLast=end.contextLast||end.observedLast;row.lastLocalDate=end.contextLastLocalDate||end.lastLocalDate;
    if(row.kind==='trip'&&row.homeBaseReviewDecision) {
      const cityRows=children.filter(child=>child.location?.level==='city');
      row.name=tripName(cityRows.length?cityRows:children);
    }
    if(row.parentKey)pending.push(row.parentKey);
  }
  const evidenceCountries=row=>row.childKeys.length?row.childKeys.flatMap(key=>evidenceCountries(nodes.find(x=>x.key===key))):row.countries||[];
  for(const [key,lost] of lostCountries){const row=nodes.find(x=>x.key===key);if(!row||row.activity==='home')continue;
    const retained=new Set(evidenceCountries(row));
    row.coreCountries=(row.coreCountries||row.countries||[]).filter(code=>!lost.has(code)||retained.has(code));
  }
  return removed;
}

export function buildHierarchy(batches, { homes, places, tripPages = [], metadata = [], spans: existingSpans = [], businessEvidence = [], policy: overrides = {}, batchPolicy = DEFAULT_POLICY } = {}) {
  const policy = cleanupPolicy(overrides);
  const workingBatches = relabelBatches(batches, metadata);
  const { visits, nested } = nestReviewedExcursions(destinationVisits(workingBatches, policy, metadata), metadata);
  const relationships = inferHomeRelationships(workingBatches, homes, places, policy, batchPolicy, metadata);
  for (const visit of visits) {
    const reviews = metadata.filter(row => row.kind === 'visit-role' && row.reviewStatus === 'reviewed'
      && (row.place?.key ? row.place.key === visit.place?.key
        : row.location?.name && nameKey(row.location.name) === nameKey(visit.location?.name)
          && row.location.country === country(visit.location))
      && first(visit) >= first(row) && last(visit) <= last(row));
    if (reviews.length > 1 && new Set(reviews.map(row => row.role)).size > 1) throw new Error('Conflicting reviewed visit roles');
    if (reviews.length) {
      visit.role = reviews[0].role; visit.roleBasis = reviews[0].reason;
      visit.roleReviewDecision = reviews[0]._id;
    }
  }
  // Scoped airport evidence does not turn every visit to a nearby town into
  // a connection (e.g. historic Egham home visits or a day exploring Modlin).
  for(const review of metadata.filter(row=>row.kind==='airport-visit'&&row.reviewStatus==='reviewed')) {
    const visit=[...visits,...nested].find(row=>row.key===review.spanKey);
    if(!visit)continue;
    if(visit.firstLocalDate!==visit.lastLocalDate || !/^[A-Z]{3}$/.test(review.code) || !review.airport?.key)
      throw new Error('Invalid reviewed airport visit');
    visit.originalName=visit.originalName||visit.name;visit.name=review.code;
    visit.airport=review.airport;visit.role='airport-connection';visit.activity='travel';visit.modes=['flight'];
    visit.roleBasis=review.reason;visit.airportReviewDecision=review._id;
  }
  // Airport villages (Hounslow, Haarlemmermeer) are shown as the airport's IATA code,
  // so they read as an airport rather than a town, and act as flight connections.
  const airportTowns = metadata.find(row => row.kind === 'airport-towns' && row.reviewStatus === 'reviewed')?.towns || [];
  for (const visit of [...visits, ...nested]) {
    const town = airportTowns.find(row => nameKey(row.name) === nameKey(visit.location?.name || visit.name)
      && row.country === country(visit.location));
    if (!town) continue;
    visit.originalName = visit.name; visit.name = town.code;
    visit.airport = { list: 'airports', key: town.airport };
    if (!visit.role) { visit.role = 'airport-connection'; visit.roleBasis = 'Reviewed airport town'; }
  }
  const nodes = [...relationships, ...visits, ...nested];
  const top = [];
  const purposeRule = metadata.find(row => row._id === 'review:business-purpose-rule' && row.reviewStatus === 'reviewed');
  const businessCountries = purposeRule?.countries || ['IL','IN'];
  const businessPlaces = purposeRule?.namedPlaces || [{name:'Southampton',country:'GB'}];
  const business = location => businessCountries.includes(country(location)) || businessPlaces.some(place =>
    place.country === country(location) && nameKey(place.name) === nameKey(location?.name));
  for (const visit of [...visits, ...nested]) if (business(visit.location)) {
    visit.purpose = 'business'; visit.purposeBasis = 'Andrew: all Israel, India and Southampton trips are business';
  }
  const attach = (parent, children) => {
    for (const child of children) { child.parentKey = parent.key; parent.childKeys.push(child.key); }
  };
  const makeTrip = (rows, previousHome, nextHome, parentHome = null) => {
    if (!rows.length) return null;
    const kind = previousHome && nextHome && !sameHome(previousHome, nextHome)
      && rows.reduce((sum, row) => sum + row.contextPhotoCount, 0) <= policy.transitPhotos
      && last(rows.at(-1)) - first(rows[0]) <= policy.transitHours * 3600000 ? 'transit' : 'trip';
    const evidenceCount = row => row.photoCount + (row.childKeys || []).reduce((sum, key) => sum + evidenceCount(nodes.find(node => node.key === key)), 0);
    const span = baseSpan(kind, rows.map(row => ({ ...row, photoCount: evidenceCount(row), first: row.contextFirst || row.observedFirst, last: row.contextLast || row.observedLast,
      firstLocalDate: row.contextFirstLocalDate || row.firstLocalDate, lastLocalDate: row.contextLastLocalDate || row.lastLocalDate, location: row.location })),
      [previousHome?.place.key || '', nextHome?.place.key || '']);
    span.activity = kind === 'transit' ? 'transition' : 'trip';
    span.tripType = kind === 'trip' ? tripType(rows) : null;
    span.overnightConfirmed = false;
    span.tripTypeBasis = 'observed-calendar-date-spread; sleeping arrangements not established';
    // Preserve brief approach/return observations as evidence, but do not name
    // the whole trip after a low-volume terminal stop near the adjacent home.
    const brief = row => row.contextPhotoCount <= policy.transitPhotos
      && row.firstLocalDate === row.lastLocalDate && last(row) - first(row) <= policy.transitHours * 3600000;
    const start = rows[0], end = rows.at(-1);
    if (rows.length > 1 && previousHome && !start.role && brief(start) && country(start.location) === country(previousHome.location || places.find(p => p.key === previousHome.place.key))) start.role = 'approach-or-return';
    if (rows.length > 1 && nextHome && !end.role && brief(end) && country(end.location) === country(nextHome.location || places.find(p => p.key === nextHome.place.key))) end.role = 'approach-or-return';
    const destinations = rows.filter(row => !transitRoles.has(row.role));
    const significant = destinations.filter(row => row.contextPhotoCount > policy.transitPhotos || row.firstLocalDate !== row.lastLocalDate);
    const candidates = significant.length ? significant : destinations.length ? destinations : rows;
    // Prefer city (or reviewed island) names over regions such as "Brussels-Capital Region".
    const cities = candidates.filter(row => row.location?.level === 'city' || row.location?.island);
    const namedRows = cities.length ? cities : candidates;
    span.name = kind === 'transit' ? `Transition: ${previousHome.name} → ${nextHome.name}` : tripName(namedRows);
    span.fromHome = previousHome?.home || null; span.toHome = nextHome?.home || null;
    const purposes = new Set(rows.map(row => row.purpose));
    span.purpose = purposes.size === 1 && purposes.has('business') ? 'business' : purposes.has('business') ? 'mixed' : 'unknown';
    if (span.purpose !== 'unknown') span.purposeBasis = 'Destination business-purpose rules; no vacation inference';
    if (rows.length >= 3) span.movementPattern = 'multi-place-continuous-episode';
    if (span.countries.includes('DE') && span.countries.includes('AT') && span.countries.includes('IT') && span.firstLocalDate.startsWith('2005')) {
      span.modes = ['car']; span.travelStyle = 'road-trip'; span.modeBasis = 'Andrew confirmed the 2005 Germany/Italy/Austria road trip';
    }
    if (span.firstLocalDate.startsWith('2003') && span.countries.filter(code => ['FR','CH','AT','DE','IT','RO','MD','UA','BG','GR','HR','RS','NO','DK','HU','SK'].includes(code)).length >= 3) {
      span.modes = ['car']; span.travelStyle = 'road-trip'; span.modeBasis = 'Andrew described the 2003 multi-country Europe road trip';
    }
    attach(span, rows); nodes.push(span);
    if (parentHome) attach(parentHome, [span]); else top.push(span);
    return span;
  };
  let activeHome = null, away = [], previousHome = null;
  const flushAway = nextHome => { const span = makeTrip(away, previousHome, nextHome); away = []; return span; };
  for (const visit of visits) {
    const home = visitHome(visit, relationships);
    if (!home) { away.push(visit); continue; }
    const awayDays = away.length ? (Date.parse(away.at(-1).contextLastLocalDate) - Date.parse(away[0].contextFirstLocalDate)) / DAY + 1 : 0;
    const foreign = away.some(row => country(row.location) && country(row.location) !== country(visit.location));
    const returnGap = activeHome ? first(visit) - last(activeHome) : Infinity;
    const reviewedBreak = activeHome && metadata.some(row => row.kind === 'stay-continuity' && row.reviewStatus === 'reviewed'
      && row.place?.key === activeHome.place.key && last(activeHome) <= last(row) && first(visit) > last(row));
    // A reviewed top-level trip (a work trip from home) ends the stay instead of nesting in it.
    const promoted = away.length && metadata.some(row => row.kind === 'top-level-trip' && row.reviewStatus === 'reviewed'
      && away[0].firstLocalDate <= row.lastLocalDate && away.at(-1).lastLocalDate >= row.firstLocalDate);
    // A reviewed join keeps one home stay across a photo gap longer than the policy allows.
    const reviewedJoin = activeHome && metadata.some(row => row.kind === 'stay-join' && row.reviewStatus === 'reviewed'
      && row.place?.key === activeHome.place.key && activeHome.lastLocalDate >= row.from && visit.firstLocalDate <= row.to);
    const canContinue = activeHome && !reviewedBreak && !promoted && sameHome(activeHome, home)
      && (returnGap <= policy.observationGapDays * DAY || reviewedJoin) && !(foreign && awayDays >= 3);
    if (canContinue) {
      if (away.length) { makeTrip(away, home, home, activeHome); away = []; }
      activeHome.observedLast = visit.observedLast; activeHome.lastLocalDate = visit.lastLocalDate;
      activeHome.photoCount += visit.photoCount;
      attach(activeHome, [visit]);
    } else {
      if (away.length) flushAway(home);
      const stay = baseSpan('stay', [{ ...visit, first: visit.observedFirst, last: visit.observedLast, location: visit.location }], home.place.key);
      stay.name = `At home: ${home.name}`; stay.activity = 'home'; stay.role = 'at-home';
      stay.place = home.place; stay.home = home.home; stay.homeRelationshipKey = home.key;
      stay.needsReview = home.needsReview; stay.purpose = null;
      attach(stay, [visit]); nodes.push(stay); top.push(stay); activeHome = stay;
    }
    previousHome = home;
  }
  if (away.length) flushAway(null);

  // A reviewed long-term visit keeps the base-and-excursions shape of a stay but
  // is not a home (Dakar 2020–21): no house icon, no "At home" name.
  for (const review of metadata.filter(row => row.kind === 'long-term-visit' && row.reviewStatus === 'reviewed')) {
    for (const stay of top.filter(row => row.kind === 'stay' && row.place?.key === review.place?.key
      && row.firstLocalDate <= review.to && row.lastLocalDate >= review.from)) {
      stay.activity = 'visit'; stay.role = 'long-term-visit'; stay.needsReview = false;
      if (review.name) stay.name = review.name;
      if (review.countries) stay.coreCountries = review.countries;
      stay.longTermVisitReviewDecision = review._id;
    }
  }

  // Split long unsupported holes inside away episodes rather than accounting
  // for months with no photographs as one continuous trip.
  for (const parent of [...top]) {
    if (parent.kind !== 'trip') continue;
    const children = parent.childKeys.map(key => nodes.find(row => row.key === key));
    const groups = [];
    for (const child of children) {
      const group = groups.at(-1);
      if (group && first(child) - last(group.at(-1)) <= policy.observationGapDays * DAY) group.push(child);
      else groups.push([child]);
    }
    if (groups.length <= 1) continue;
    top.splice(top.indexOf(parent), 1); nodes.splice(nodes.indexOf(parent), 1);
    for (const group of groups) makeTrip(group, null, null);
  }

  // Reviewed moves: a trip's opening destination (Clermont-Ferrand, the airport
  // for Le Feuil) belongs to the stay just before the trip.
  for (const review of metadata.filter(row => row.kind === 'move-to-stay' && row.reviewStatus === 'reviewed')) {
    const trip = top.find(row => row.kind === 'trip' && row.firstLocalDate <= review.firstLocalDate && row.lastLocalDate >= review.lastLocalDate);
    if (!trip) continue;
    const names = new Set(review.names.map(nameKey));
    const children = trip.childKeys.map(key => nodes.find(row => row.key === key));
    const moving = children.filter(row => row.kind === 'destination' && names.has(nameKey(row.name))
      && row.firstLocalDate >= review.firstLocalDate && row.lastLocalDate <= review.lastLocalDate);
    if (!moving.length || moving.length === children.length) continue;
    const stay = top.filter(row => row.kind === 'stay' && last(row) <= first(moving[0])).sort((a, b) => last(b) - last(a))[0];
    if (!stay) continue;
    top.splice(top.indexOf(trip), 1); nodes.splice(nodes.indexOf(trip), 1);
    const part = makeTrip(children.filter(row => !moving.includes(row)), null, null);
    part.fromHome = stay.home || null; part.toHome = trip.toHome;
    for (const row of moving) {
      row.role = row.role || 'approach-or-return';
      stay.photoCount += row.photoCount;
      if (last(row) > last(stay)) { stay.observedLast = row.observedLast; stay.lastLocalDate = row.lastLocalDate; }
    }
    attach(stay, moving);
    stay.moveToStayReviewDecision = review._id;
  }

  // Back-to-back named trips need not be separated by a return home or a
  // photographic gap. A reviewed handoff partitions existing child evidence.
  // Later reviewed partitions can replace earlier boundaries without deleting
  // the original decisions or changing unrelated trips.
  const splitReviews=[...new Map(metadata.filter(row=>row.kind==='trip-split'&&row.reviewStatus==='reviewed').map(row=>[row._id,row])).values()];
  const supersededSplits=new Set(splitReviews.flatMap(row=>row.supersedes ? [row.supersedes].flat() : []));
  for (const review of splitReviews.filter(row=>!supersededSplits.has(row._id)).sort((a,b)=>time(a.splitAt||0)-time(b.splitAt||0)||a._id.localeCompare(b._id))) {
    // A part of an earlier split can be split again (three back-to-back trips).
    // splitAt (an instant) survives regeneration; spanKey/splitBeforeKey do not.
    const at = review.splitAt ? time(review.splitAt) : null;
    const parent = at ? top.find(row => row.kind === 'trip' && first(row) < at && last(row) >= at)
      : top.find(row => row.key === review.spanKey);
    if (!parent || parent.tripSplitReviewDecision === review._id) continue;
    const children = parent.childKeys.map(key => nodes.find(row => row.key === key));
    const index = at ? children.findIndex(row => first(row) >= at) : children.findIndex(row => row.key === review.splitBeforeKey);
    if (index <= 0 || index >= children.length || review.parts?.length !== 2) throw new Error('Invalid reviewed trip split');
    top.splice(top.indexOf(parent), 1); nodes.splice(nodes.indexOf(parent), 1);
    for (const [i, group] of [children.slice(0, index), children.slice(index)].entries()) {
      const part = makeTrip(group, null, null), identity = review.parts[i];
      if (identity.name) part.name = identity.name;
      // A reviewed partition can separate home time from an away trip without
      // broadening a home's inferred period elsewhere in the collection.
      if (identity.home) {
        const mapping=resolveHomePlaces(homes,places,batchPolicy).find(row=>row.home.key===identity.home.key);
        if(!mapping)throw new Error('Reviewed split home identity is unknown');
        part.kind='stay';part.activity='home';part.home=mapping.home;part.place=mapping.place;
        part.name=`At home: ${identity.name || mapping.name}`;part.tripType=null;part.modes=[];
        part.homeSplitReviewDecision=review._id;
      }
      part.tripPage = identity.tripPage || null;
      if (identity.countries) part.coreCountries = identity.countries;
      if (identity.modes) part.modes = identity.modes;
      if (identity.role) part.role = identity.role; // e.g. a stopover on the way home
      part.tripSplitReviewDecision = review._id;
      if (i === 0) part.fromHome = parent.fromHome;
      else part.toHome = parent.toHome;
    }
  }

  // Bind a named trip to the newest continuous set covering its saved place
  // criteria, never using page.updatedAt as a visit date.
  for (const page of tripPages.filter(page => page.include?.countries?.length || page.include?.cities?.length)) {
    const cityKeys = (page.include.cities || []).map(nameKey);
    const countries = (page.include.countries || []).map(value => value.toUpperCase());
    const matches = visits.filter(visit => cityKeys.includes(nameKey(visit.place?.key)) || countries.includes(country(visit.location)));
    const clusters = [];
    for (const visit of matches) {
      const cluster = clusters.at(-1);
      if (cluster && first(visit) - last(cluster.at(-1)) <= policy.observationGapDays * DAY) cluster.push(visit);
      else clusters.push([visit]);
    }
    const eligible = clusters.filter(cluster => new Set(cluster.map(row => row.place?.key || country(row.location))).size >= Math.min(3, cityKeys.length + countries.length));
    const selected = eligible.at(-1);
    if (!selected) continue;
    const min = first(selected[0]), max = last(selected.at(-1));
    const parent = top.find(row => row.kind === 'trip' && first(row) <= min && last(row) >= max);
    if (!parent || parent.tripSplitReviewDecision) continue;
    const children = parent.childKeys.map(key => nodes.find(row => row.key === key)).filter(row => first(row) >= min && last(row) <= max);
    if (!children.length) continue;
    parent.name = page.name; parent.tripPage = { list: 'pages', key: page.key };
    parent.coreObservedFirst = iso(min); parent.coreObservedLast = iso(max);
    parent.coreCountries = [...new Set(children.map(row => country(row.location)).filter(Boolean))];
    parent.namedTripBasis = 'saved trip criteria; outer envelope also includes approach/return observations';
    for (const key of parent.childKeys) {
      const child = nodes.find(row => row.key === key);
      if (!child.roleReviewDecision && (last(child) < min || first(child) > max)) child.role = 'approach-or-return';
    }
    if (/\btrain trip\b/i.test(page.header || '')) parent.modes = ['train'];
    if (/\broad trip\b/i.test(page.header || '')) parent.modes = ['car'];
  }

  // A reviewed trip identity does not remove secondary destinations or transit evidence.
  for (const review of metadata.filter(row => row.kind === 'trip-identity' && row.reviewStatus === 'reviewed')) {
    const candidates = nodes.filter(row => row.kind === 'trip' && first(row) >= first(review) && last(row) <= last(review)
      && row.childKeys.some(key => visits.find(visit => visit.key === key)?.place?.key === review.primaryPlace?.key));
    if (candidates.length > 1) throw new Error('Ambiguous reviewed trip identity');
    if (candidates.length === 1) {
      candidates[0].name = review.name;
      candidates[0].primaryPlace = review.primaryPlace;
      candidates[0].identityReviewDecision = review._id;
    }
  }

  for (const review of metadata.filter(row => row.kind === 'span-presentation' && row.reviewStatus === 'reviewed').sort((a, b) => (a.source === 'timeline-ui') - (b.source === 'timeline-ui'))) {
    const node = nodes.find(row => row.key === review.spanKey);
    if (!node) continue;
    if (review.name) node.name = review.name;
    if (review.countries) node.coreCountries = review.countries;
    if (review.modes) node.modes = review.modes;
    node.presentationReviewDecision = review._id;
  }

  // Reviewed merges: places visited back and forth on one trip (Half Moon Bay and
  // San Gregorio) become a single destination named with an ampersand.
  for (const review of metadata.filter(row => row.kind === 'destination-merge' && row.reviewStatus === 'reviewed')) {
    for (const group of review.groups || []) {
      const trip = nodes.filter(row => row.kind === 'trip' && row.firstLocalDate <= group.firstLocalDate && row.lastLocalDate >= group.lastLocalDate)
        .sort((a, b) => (last(a) - first(a)) - (last(b) - first(b)))[0];
      if (!trip) continue;
      // Without names, every destination in the window merges; from/to (instants)
      // narrow it to part of a day, e.g. GPS drifting back and forth over a border.
      const names = group.names ? new Set(group.names.map(nameKey)) : null;
      const from = group.from ? Date.parse(group.from) : -Infinity, to = group.to ? Date.parse(group.to) : Infinity;
      const members = trip.childKeys.map(key => nodes.find(row => row.key === key))
        .filter(row => row.kind === 'destination' && (!names || names.has(nameKey(row.originalName || row.name)))
          && row.firstLocalDate >= group.firstLocalDate && row.lastLocalDate <= group.lastLocalDate
          && +new Date(row.observedFirst) >= from && +new Date(row.observedLast) <= to);
      if (!members.length) continue; // one member is a reviewed rename
      const rows = members.map(row => ({ ...row, first: row.observedFirst, last: row.observedLast }));
      const merged = { ...members[0], ...baseSpan('destination', rows, `reviewed-merge:${group.name}`),
        name: group.name, location: { ...members[0].location, name: group.name }, place: null, parentKey: trip.key,
        contextPhotoCount: members.reduce((sum, row) => sum + (row.contextPhotoCount ?? row.photoCount), 0),
        consolidatedSpanKeys: members.flatMap(row => row.consolidatedSpanKeys || [row.key]), mergeReviewDecision: review._id };
      const keys = new Set(members.map(row => row.key));
      trip.childKeys = trip.childKeys.flatMap(key => key === members[0].key ? [merged.key] : keys.has(key) ? [] : [key]);
      for (const member of members) nodes.splice(nodes.indexOf(member), 1);
      nodes.push(merged);
    }
  }

  // Reviewed trip names select a trip by its dates rather than its generated key,
  // so they survive regeneration: the smallest trip whose local dates contain the window.
  // Renames from the timeline page apply last (latest wins) over earlier reviewed names.
  const uiLast = (a, b) => (a.source === 'timeline-ui') - (b.source === 'timeline-ui')
    || String(a.updatedAt?.toISOString?.() || a.updatedAt || '').localeCompare(String(b.updatedAt?.toISOString?.() || b.updatedAt || ''));
  for (const review of metadata.filter(row => row.kind === 'trip-name' && row.reviewStatus === 'reviewed').sort(uiLast)) {
    const candidates = nodes.filter(row => row.kind === 'trip' && row.firstLocalDate <= review.firstLocalDate && row.lastLocalDate >= review.lastLocalDate)
      .sort((a, b) => (last(a) - first(a)) - (last(b) - first(b)));
    const node = candidates[0];
    if (!node) continue;
    node.name = review.name;
    if (review.tripPage) node.tripPage = review.tripPage;
    if (review.countries) node.coreCountries = review.countries;
    if (review.modes) node.modes = review.modes;
    if (review.purpose) {
      // The whole trip had this purpose, including its airport connections.
      const mark = row => { row.purpose = review.purpose; row.purposeBasis = review.reason || 'Andrew'; row.childKeys.forEach(key => mark(nodes.find(child => child.key === key))); };
      mark(node);
    }
    node.nameReviewDecision = review._id;
  }

  // Reviewed primary transport for named trips, matched by trip page or name.
  for (const review of metadata.filter(row => row.kind === 'trip-modes' && row.reviewStatus === 'reviewed')) {
    for (const entry of review.trips || []) {
      for (const node of nodes.filter(row => row.kind === 'trip'
        && ((entry.tripPage && row.tripPage?.key === entry.tripPage) || (entry.name && row.name === entry.name)))) {
        node.modes = entry.modes;
        node.modesReviewDecision = review._id;
      }
    }
  }

  // A move between homes on different continents is a flight.
  const homeContinent = new Map((homes || []).map(home => [home.key, continentOf(home.country)]));
  for (const node of nodes) {
    if (node.kind !== 'transit' || node.modes?.length) continue;
    const from = homeContinent.get(node.fromHome?.key), to = homeContinent.get(node.toHome?.key);
    if (from && to && from !== to) { node.modes = ['flight']; node.modeBasis = 'homes on different continents'; }
  }

  // Reviewed endpoints for a move between homes, such as the airport city
  // (Guise → New York flies from Paris). Matched by local date.
  for (const review of metadata.filter(row => row.kind === 'transit-endpoints' && row.reviewStatus === 'reviewed')) {
    // Homes without an airport fly from a gateway city by default.
    for (const node of nodes.filter(row => row.kind === 'transit' && row.modes?.includes('flight'))) {
      const fromGateway = review.gateways?.[node.fromHome?.key], toGateway = review.gateways?.[node.toHome?.key];
      if (!fromGateway && !toGateway) continue;
      const [, from, to] = node.name.match(/^Transition: (.*) → (.*)$/) || [];
      node.name = `Transition: ${fromGateway || from} → ${toGateway || to}`;
      node.endpointsReviewDecision = review._id;
    }
    for (const entry of review.transits || []) {
      const node = nodes.find(row => row.kind === 'transit' && row.firstLocalDate === entry.firstLocalDate
        && (!entry.fromHome || row.fromHome?.key === entry.fromHome) && (!entry.toHome || row.toHome?.key === entry.toHome));
      if (!node) continue;
      const [, from, to] = node.name.match(/^Transition: (.*) → (.*)$/) || [];
      node.name = `Transition: ${entry.from || from} → ${entry.to || to}`;
      node.endpointsReviewDecision = review._id;
    }
  }

  for (const evidence of businessEvidence) {
    if (!business(evidence.location)) continue;
    const parent = nodes.find(row => row.kind === 'destination' && country(row.location) === country(evidence.location)
      && time(row.contextFirst || row.observedFirst) <= last(evidence) && time(row.contextLast || row.observedLast) >= first(evidence));
    if (!parent) continue;
    const key = cleanupKey('business-visit', [country(evidence.location), evidence.location.name, evidence.observedFirst, evidence.observedLast]);
    const visit = { ...evidence, _id: key, key, kind: 'destination', name: evidence.location.name,
      purpose: 'business', purposeBasis: 'Andrew business-purpose rule plus source named-place metadata',
      reviewStatus: 'draft', recordStatus: 'active', visibility: 'private', boundaryStatus: 'observations-only',
      countries: [country(evidence.location)], parentKey: null, childKeys: [], generatedBy: 'timeline-cleanup-v1', modes: [],
    };
    attach(parent, [visit]); nodes.push(visit);
    for (let ancestor = parent; ancestor; ancestor = nodes.find(row => row.key === ancestor.parentKey)) {
      if (first(evidence) < first(ancestor)) { ancestor.observedFirst = iso(first(evidence)); ancestor.firstLocalDate = evidence.firstLocalDate; ancestor.needsReview = true; }
      if (last(evidence) > last(ancestor)) { ancestor.observedLast = iso(last(evidence)); ancestor.lastLocalDate = evidence.lastLocalDate; ancestor.needsReview = true; }
      if (ancestor.needsReview) ancestor.evidenceReviewNote = 'Named-place source evidence supplements coarse or unresolved batch boundaries.';
    }
  }
  // Reviewed trip membership can override a draft home-continuity envelope.
  // Consolidations affect the hierarchy, never the original batch geography.
  for (const review of metadata.filter(row => row.kind === 'trip-consolidation' && row.reviewStatus === 'reviewed')) {
    const target = review.spanKey ? nodes.find(row => row.key === review.spanKey)
      : nodes.find(row => review.tripPage?.key && row.tripPage?.key === review.tripPage.key && row.tripSplitReviewDecision === review.splitReviewDecision);
    if (!target) throw new Error('Reviewed consolidation target missing');
    for (const key of review.mergeTripKeys || []) {
      const source = nodes.find(row => row.key === key);
      if (!source || source.kind !== 'trip' || source.key === target.key) throw new Error('Reviewed merge source missing');
      const parent = nodes.find(row => row.key === source.parentKey);
      if (parent) parent.childKeys = parent.childKeys.filter(child => child !== key);
      for (const childKey of source.childKeys) {
        const child = nodes.find(row => row.key === childKey);child.parentKey = target.key;target.childKeys.push(childKey);
      }
      target.photoCount += source.photoCount;
      target.countries = [...new Set([...target.countries, ...source.countries])];
      if (first(source) < first(target)) {target.observedFirst=source.observedFirst;target.firstLocalDate=source.firstLocalDate;}
      if (last(source) > last(target)) {target.observedLast=source.observedLast;target.lastLocalDate=source.lastLocalDate;}
      nodes.splice(nodes.indexOf(source),1);if(top.includes(source))top.splice(top.indexOf(source),1);
    }
    for (const group of review.destinationGroups || []) {
      const members = group.memberKeys.map(key => nodes.find(row => row.key === key));
      if (members.some(row => !row || row.parentKey !== target.key || row.childKeys.length)) throw new Error('Invalid destination consolidation');
      members.sort((a,b)=>first(a)-first(b));
      const existing = group.place?.key && members.find(row => row.place?.key === group.place.key);
      const entity = group.place?.key && places.find(row => row.key === group.place.key);
      const explicit = group.location?.level === 'city' && group.location.name && /^[A-Z]{2}$/.test(group.location.country) ? group.location : null;
      if (!existing && !entity && !explicit) throw new Error('Destination consolidation needs a canonical anchor or reviewed city');
      const location = existing?.location || explicit || {level:'city',place:group.place,name:entity.name,country:entity.country};
      const anchor = existing || { ...members[0], name:location.name, place:location.place||null,location,countries:[location.country] };
      const merged = { ...anchor, ...baseSpan('destination',members,review._id), name:group.name || anchor.name,
        countries:anchor.countries, parentKey:target.key,
        consolidatedSpanKeys:group.memberKeys,contextPhotoCount:members.reduce((sum,row)=>sum+row.contextPhotoCount,0),
        contextFirst:members[0].contextFirst,contextLast:members.at(-1).contextLast,
        contextFirstLocalDate:members[0].contextFirstLocalDate,contextLastLocalDate:members.at(-1).contextLastLocalDate };
      const excursions = (group.nestedVisits || []).map(spec => ({spec, row:nodes.find(row=>row.key===spec.key)}));
      if (new Set(excursions.map(({spec})=>spec.key)).size !== excursions.length
        || excursions.some(({spec,row})=>!row || row.parentKey!==target.key || group.memberKeys.includes(row.key)
          || !['day-trip','overnight-trip'].includes(spec.tripType)
          || first(row)<first(merged) || last(row)>last(merged))) throw new Error('Invalid nested destination excursion');
      for(const {spec,row} of excursions) {
        row.parentKey=merged.key;row.tripType=spec.tripType;row.excursionReviewDecision=review._id;
        if(spec.name)row.name=spec.name;
        merged.childKeys.push(row.key);
        merged.contextPhotoCount+=row.contextPhotoCount??row.photoCount;
      }
      target.childKeys = target.childKeys.filter(key=>!group.memberKeys.includes(key)&&!merged.childKeys.includes(key));target.childKeys.push(merged.key);
      for(const member of members)nodes.splice(nodes.indexOf(member),1);nodes.push(merged);
    }
    target.contextSpanKeys = [];
    for (const key of review.contextOnlyKeys || []) {
      const child = nodes.find(row => row.key === key);
      if (!child || child.parentKey !== target.key || child.childKeys.length) throw new Error('Invalid context-only span');
      target.contextSpanKeys.push(key);target.childKeys=target.childKeys.filter(child=>child!==key);nodes.splice(nodes.indexOf(child),1);
    }
    target.childKeys.sort((a,b)=>first(nodes.find(row=>row.key===a))-first(nodes.find(row=>row.key===b)));
    target.consolidationReviewDecision = review._id;
  }

  // Apply only after reviewed rewrites, so their source keys remain stable.
  for(const parent of [...nodes]) {
    if(!parent.childKeys.length || existingSpans.some(row=>row.key===parent.key&&row.reviewStatus==='reviewed'))continue;
    const children=parent.childKeys.map(key=>nodes.find(row=>row.key===key));
    const compressed=compressDestinationAlternation(children,policy);
    if(!compressed.retired.length)continue;
    parent.childKeys=compressed.rows.map(row=>row.key);
    for(const row of compressed.retired)if(nodes.includes(row))nodes.splice(nodes.indexOf(row),1);
    for(const row of compressed.rows)if(!nodes.includes(row))nodes.push(row);
  }

  for (const review of metadata.filter(row => row.kind === 'home-group' && row.reviewStatus === 'reviewed')) {
    groupHomes(top, nodes, review, places);
  }

  // Mixed-purpose parents do not erase the business classification of a visit.
  const propagatePurpose = node => {
    const children = node.childKeys.map(key => nodes.find(row => row.key === key));
    for (const child of children) propagatePurpose(child);
    if (!children.length || node.activity === 'home') return;
    if (children.every(row => row.purpose === 'business')) node.purpose = 'business';
    else if (children.some(row => ['business','mixed'].includes(row.purpose))) node.purpose = 'mixed';
  };
  for (const node of top) propagatePurpose(node);

  // One broad business rule is reviewed by Andrew; individual dates remain drafts.
  const reviewed = metadata.filter(row => row.kind === 'stay-continuity' && row.reviewStatus === 'reviewed');
  const conflicts = [];
  for (const decision of reviewed) {
    const matching = top.filter(row => row.kind === 'stay' && row.place?.key === decision.place?.key
      && first(row) <= last(decision) && last(row) >= first(decision));
    for (const row of matching) {
      if (first(row) === first(decision) && last(row) === last(decision)) {
        row.reviewStatus = 'reviewed'; row.reviewScope = decision.reviewScope; row.reviewDecisionKey = decision._id;
      } else conflicts.push({ kind: 'reviewed-boundary-conflict', spanKey: row.key, decisionKey: decision._id,
        reason: 'Candidate bounds differ from reviewed continuity; preserve the reviewed decision and flag this candidate.' });
    }
  }
  // Reviewed manual visits: a place Andrew remembers but has no photos of
  // (Sarajevo, 6 January 2007). Added as a zero-photo destination inside the
  // smallest trip covering the date; it never creates or moves trip boundaries.
  for (const review of metadata.filter(row => row.kind === 'manual-visit' && row.reviewStatus === 'reviewed')) {
    const parent = nodes.filter(row => row.kind === 'trip' && row.firstLocalDate <= review.firstLocalDate && row.lastLocalDate >= review.lastLocalDate)
      .sort((a, b) => (Date.parse(a.lastLocalDate) - Date.parse(a.firstLocalDate)) - (Date.parse(b.lastLocalDate) - Date.parse(b.firstLocalDate)))[0];
    if (!parent) { conflicts.push({ kind: 'manual-visit-without-trip', decisionKey: review._id }); continue; }
    const place = places.find(row => row.key === review.place?.key);
    const code = review.country || place?.country || null;
    const key = cleanupKey('destination', ['manual', review._id]);
    nodes.push({ _id: key, key, kind: 'destination', reviewStatus: 'reviewed', recordStatus: 'active', visibility: 'private',
      observedFirst: `${review.firstLocalDate}T12:00:00.000Z`, observedLast: `${review.lastLocalDate}T12:00:00.000Z`,
      firstLocalDate: review.firstLocalDate, lastLocalDate: review.lastLocalDate, boundaryStatus: 'user-reported',
      photoCount: 0, countries: code ? [code] : [], parentKey: parent.key, childKeys: [], purpose: 'unknown', modes: [],
      generatedBy: 'timeline-cleanup-v1', location: { level: 'city', place: review.place, name: review.name, country: code },
      place: review.place, name: review.name, manualVisitReviewDecision: review._id });
    parent.childKeys.push(key);
    if (code && !parent.countries.includes(code)) parent.countries.push(code);
  }
  // Reviewed display names: a place label shown differently everywhere in the
  // timeline ("Washington DC" -> "Washington"), including inside generated and
  // reviewed trip names. Runs last; keys and evidence are unchanged.
  for (const review of metadata.filter(row => row.kind === 'display-name' && row.reviewStatus === 'reviewed')) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${review.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
    for (const node of nodes) if (node.name && pattern.test(node.name)) {
      pattern.lastIndex = 0;
      node.name = node.name.replace(pattern, review.to);
      node.displayNameReviewDecision = review._id;
    }
  }
  for(const review of metadata.filter(row=>row.kind==='top-level-presentation'&&row.reviewStatus==='reviewed')) {
    for(const node of top.filter(row=>review.spanKey ? row.key===review.spanKey : row.name?.replace(/^At home:\s*/,'')===review.fromName)) {
      if(review.name)node.name=node.activity==='home'?`At home: ${review.name}`:review.name;
      if(review.countries)node.coreCountries=review.countries;
      node.topPresentationReviewDecision=review._id;
    }
  }
  // A reviewed return observation belongs to the following home envelope,
  // rather than extending the destination trip which precedes it.
  for(const review of metadata.filter(row=>row.kind==='span-reparent'&&row.reviewStatus==='reviewed')) {
    const child=nodes.find(row=>row.key===review.childKey), target=nodes.find(row=>row.key===review.parentKey);
    const source=child&&nodes.find(row=>row.key===child.parentKey);
    if(!child||!target||!source||child.key===target.key||child.childKeys.length||source.childKeys.length<2)throw new Error('Invalid reviewed reparent');
    source.childKeys=source.childKeys.filter(key=>key!==child.key);target.childKeys.push(child.key);child.parentKey=target.key;
    source.photoCount-=child.photoCount;target.photoCount+=child.photoCount;
    const remaining=source.childKeys.map(key=>nodes.find(row=>row.key===key));
    const end=remaining.reduce((a,b)=>time(a.contextLast||a.observedLast)>=time(b.contextLast||b.observedLast)?a:b);
    source.observedLast=end.contextLast||end.observedLast;source.lastLocalDate=end.contextLastLocalDate||end.lastLocalDate;
    if(first(child)<first(target)){target.observedFirst=child.observedFirst;target.firstLocalDate=child.firstLocalDate;}
    if(last(child)>last(target)){target.observedLast=child.observedLast;target.lastLocalDate=child.lastLocalDate;}
    target.childKeys.sort((a,b)=>first(nodes.find(row=>row.key===a))-first(nodes.find(row=>row.key===b)));
    if(review.sourceName)source.name=review.sourceName;
    if(review.sourceCountries)source.countries=source.coreCountries=review.sourceCountries;
    child.reparentReviewDecision=review._id;
  }
  mergeConsecutiveInnerSpans(nodes,existingSpans);
  for (const node of nodes) node.level = node.kind === 'home' ? 'relationship'
    : node.kind === 'destination' ? 'destination' : node.parentKey ? 'nested' : 'top';
  for (const review of metadata.filter(row => row.kind === 'travel-episode' && row.reviewStatus === 'reviewed')) {
    const node = nodes.find(row => row.level === 'top' && row.key === review.spanKey);
    if (!node) throw new Error('Reviewed travel episode missing');
    node.kind = 'transit'; node.activity = 'travel'; node.modes = review.modes;
    node.tripType = null; node.name = review.name; node.travelReviewDecision = review._id;
  }
  // A reviewed base stay can contain several previously separate episodes.
  // Preserve named excursions, but merge repeated observations of the base.
  for(const review of metadata.filter(row=>row.kind==='home-base'&&row.reviewStatus==='reviewed')) {
    const mapping=resolveHomePlaces(homes,places,batchPolicy).find(row=>row.home.key===review.home?.key);
    if(!mapping)throw new Error('Unknown reviewed home base');
    const members=top.filter(row=>row.firstLocalDate>=review.from && row.lastLocalDate<=review.to)
      .sort((a,b)=>first(a)-first(b));
    if(!members.length)throw new Error('Reviewed home base has no episodes');
    if(members.some(row=>existingSpans.some(old=>old.key===row.key&&old.reviewStatus==='reviewed')))
      throw new Error('Home base would replace a protected span');
    const group={...baseSpan('stay',members,review._id),name:`At home: ${review.name||mapping.name}`,
      activity:'home',role:'at-home',home:mapping.home,place:mapping.place,
      countries:review.countries||[],coreCountries:review.countries||[],homeBaseReviewDecision:review._id};
    const children=[];
    for(const member of members) {
      top.splice(top.indexOf(member),1);
      if(member.activity==='home'||nameKey(member.name.replace(/^At home:\s*/,''))===nameKey(review.name)
        ||(review.flattenLocalEpisodes&&member.kind==='trip'&&member.countries?.length&&member.countries.every(code=>review.countries.includes(code)))) {
        children.push(...member.childKeys.map(key=>nodes.find(row=>row.key===key)));
        nodes.splice(nodes.indexOf(member),1);
      } else children.push(member);
    }
    const anchors=children.filter(row=>row.kind==='destination'&&nameKey(row.name)===nameKey(review.name));
    if(!anchors.length)throw new Error('Reviewed home base lacks destination evidence');
    anchors.sort((a,b)=>first(a)-first(b));
    const base={...anchors[0],...baseSpan('destination',anchors,review._id),name:review.name,
      place:mapping.place,location:{level:'city',place:mapping.place,name:review.name,country:review.countries[0]},
      consolidatedSpanKeys:anchors.flatMap(row=>row.consolidatedSpanKeys||[row.key]),parentKey:group.key};
    for(const row of anchors)nodes.splice(nodes.indexOf(row),1);
    const away=children.filter(row=>!anchors.includes(row));
    const days=new Map();
    for(const row of away) {
      if(row.kind==='destination'&&review.basePlaceKeys?.includes(row.place?.key||row.location?.place?.key)) {
        row.parentKey=group.key;row.role='at-home';row.tripType=null;group.childKeys.push(row.key);
      } else if(row.kind==='destination'&&row.firstLocalDate===row.lastLocalDate) {
        if(!days.has(row.firstLocalDate))days.set(row.firstLocalDate,[]);
        days.get(row.firstLocalDate).push(row);
      } else {row.parentKey=group.key;group.childKeys.push(row.key);}
    }
    for(const rows of days.values()) {
      rows.sort((a,b)=>first(a)-first(b));
      const cityRows=rows.filter(row=>row.location?.level==='city');
      const day={...baseSpan('trip',rows,review._id),name:tripName(cityRows.length?cityRows:rows),
        activity:'trip',tripType:'day-trip',tripTypeBasis:'reviewed-base-excursion',parentKey:group.key,
        childKeys:rows.map(row=>row.key),homeBaseReviewDecision:review._id};
      for(const row of rows)row.parentKey=day.key;
      nodes.push(day);group.childKeys.push(day.key);
    }
    nodes.push(base,group);group.childKeys.push(base.key);
    group.childKeys.sort((a,b)=>first(nodes.find(row=>row.key===a))-first(nodes.find(row=>row.key===b)));
    top.push(group);
    for(const row of nodes)row.level=row.kind==='home'?'relationship':row.kind==='destination'?'destination':row.parentKey?'nested':'top';
  }
  const accessReviews=[...new Map(metadata.filter(row=>row.kind==='base-access-travel'&&row.reviewStatus==='reviewed').map(row=>[row._id,row])).values()];
  const activeAccessReviews=accessReviews.filter(row=>!accessReviews.some(other=>other.supersedes===row._id));
  for(const review of activeAccessReviews) {
    const ordered=[...top].sort((a,b)=>first(a)-first(b));
    for(let i=0;i<ordered.length;i++) {
      const visit=ordered[i];
      if(!top.includes(visit)||visit.kind!=='trip'||visit.firstLocalDate!==visit.lastLocalDate)continue;
      const destinations=visit.childKeys.map(key=>nodes.find(row=>row.key===key));
      const cities=destinations.filter(row=>row.place?.key);
      if(!cities.length||!cities.every(row=>row.place.key===review.place.key))continue;
      const isHome=(row,key)=>row?.kind==='stay'&&[row.home,...(row.homes||[])].some(home=>home?.key===key);
      const isBase=row=>isHome(row,review.home.key);
      const next=ordered[i+1],previous=ordered[i-1];
      const parent=isBase(next)&&(!review.oppositeHome||isHome(previous,review.oppositeHome.key))&&first(next)-last(visit)<=policy.observationGapDays*DAY?next
        :isBase(previous)&&(!review.oppositeHome||isHome(next,review.oppositeHome.key))&&first(visit)-last(previous)<=policy.observationGapDays*DAY?previous:null;
      if(!parent)continue;
      if([visit,parent].some(row=>existingSpans.some(old=>old.key===row.key&&old.reviewStatus==='reviewed')))throw new Error('Base access would change protected span');
      visit.kind='transit';visit.activity='travel';visit.tripType=null;visit.modes=review.modes;
      visit.name=parent===next?'Arrival via Paris':'Departure via Paris';
      visit.baseAccessReviewDecision=review._id;visit.parentKey=parent.key;visit.level='nested';delete visit.category;
      parent.childKeys.push(visit.key);parent.photoCount+=visit.photoCount;
      if(first(visit)<first(parent)){parent.observedFirst=visit.observedFirst;parent.firstLocalDate=visit.firstLocalDate;}
      if(last(visit)>last(parent)){parent.observedLast=visit.observedLast;parent.lastLocalDate=visit.lastLocalDate;}
      parent.childKeys.sort((a,b)=>first(nodes.find(row=>row.key===a))-first(nodes.find(row=>row.key===b)));
      top.splice(top.indexOf(visit),1);
    }
  }
  // A Paris day already contained at the boundary of a European home can
  // likewise be access travel, without changing its parent's counts or flags.
  for(const review of activeAccessReviews.filter(row=>row.oppositeHome)) {
    const ordered=[...top].sort((a,b)=>first(a)-first(b));
    const isHome=(row,key)=>row?.kind==='stay'&&[row.home,...(row.homes||[])].some(home=>home?.key===key);
    for(let i=0;i<ordered.length;i++) {
      const parent=ordered[i];if(!isHome(parent,review.home.key))continue;
      for(const key of parent.childKeys){const visit=nodes.find(row=>row.key===key);
        if(visit.kind!=='trip'||visit.firstLocalDate!==visit.lastLocalDate)continue;
        const cities=visit.childKeys.map(key=>nodes.find(row=>row.key===key)).filter(row=>row.place?.key);
        if(!cities.length||!cities.every(row=>row.place.key===review.place.key))continue;
        const arrival=visit.firstLocalDate===parent.firstLocalDate&&isHome(ordered[i-1],review.oppositeHome.key);
        const departure=visit.lastLocalDate===parent.lastLocalDate&&isHome(ordered[i+1],review.oppositeHome.key);
        if(!arrival&&!departure)continue;
        if([visit,parent].some(row=>existingSpans.some(old=>old.key===row.key&&old.reviewStatus==='reviewed')))throw new Error('Base access would change protected span');
        visit.kind='transit';visit.activity='travel';visit.tripType=null;visit.modes=review.modes;
        visit.name=arrival?'Arrival via Paris':'Departure via Paris';visit.baseAccessReviewDecision=review._id;
      }
    }
  }
  nestArrivalFlights(nodes,top,existingSpans,policy.observationGapDays);
  // A reviewed primary-purpose trip may include brief stays at home. Flatten
  // its observation leaves without discarding travel evidence or source batches.
  for(const review of metadata.filter(row=>row.kind==='trip-envelope'&&row.reviewStatus==='reviewed')) {
    const root=top.find(row=>row.key===review.spanKey);
    if(!root)throw new Error('Reviewed trip envelope missing');
    const subtree=[];
    const collect=row=>{subtree.push(row);for(const key of row.childKeys)collect(nodes.find(child=>child.key===key));};
    collect(root);
    if(subtree.some(row=>row.reviewStatus==='reviewed'||existingSpans.some(old=>old.key===row.key&&old.reviewStatus==='reviewed')))
      throw new Error('Trip envelope would change a protected span');
    const leaves=[];
    const flatten=(row,travel=[])=>{
      const route=row.kind==='transit'?[...travel,{key:row.key,name:row.name,modes:row.modes}]:travel;
      if(row.childKeys.length){for(const key of row.childKeys)flatten(nodes.find(child=>child.key===key),route);return;}
      if(route.length){row.role='airport-connection';row.travelContext=route;}
      const edit=review.visits?.find(edit=>edit.spanKey===row.key);
      if(edit?.name)row.name=edit.name;
      if(edit?.role)row.role=edit.role;
      row.parentKey=root.key;row.level='destination';row.purpose=review.purpose;
      row.purposeBasis=review.reason;row.tripEnvelopeReviewDecision=review._id;leaves.push(row);
    };
    for(const key of root.childKeys)flatten(nodes.find(row=>row.key===key));
    for(const row of subtree)if(row!==root&&!leaves.includes(row))nodes.splice(nodes.indexOf(row),1);
    root.consolidatedSpanKeys=subtree.filter(row=>row!==root&&!leaves.includes(row)).map(row=>row.key);
    root.childKeys=leaves.sort((a,b)=>first(a)-first(b)||a.key.localeCompare(b.key)).map(row=>row.key);
    root.kind='trip';root.activity='trip';root.role=null;root.home=null;root.homes=[];root.place=null;
    root.name=review.name;root.purpose=review.purpose;root.purposeBasis=review.reason;
    root.countries=review.countries;root.coreCountries=review.countries;root.tripType='longer-trip';
    root.photoCount=leaves.reduce((sum,row)=>sum+row.photoCount,0);
    root.tripEnvelopeReviewDecision=review._id;
  }
  const singlePhotoRemoved=metadata.some(row=>row.kind==='single-photo-visit-rule'&&row.reviewStatus==='reviewed')?pruneSinglePhotoVisits(nodes,top,existingSpans):[];
  // Remembered travel dates can extend beyond dated photos. Keep observed
  // instants intact; the displayed local-date envelope is explicitly reported.
  for(const review of metadata.filter(row=>row.kind==='trip-bounds'&&row.reviewStatus==='reviewed')) {
    const node=top.find(row=>row.key===review.spanKey);
    if(!node||review.from>node.firstLocalDate||review.to<node.lastLocalDate||review.from>review.to)
      throw new Error('Reported trip bounds must contain its dated observations');
    if(existingSpans.some(row=>row.key===node.key&&row.reviewStatus==='reviewed'))throw new Error('Reported bounds would change a protected span');
    node.firstLocalDate=review.from;node.lastLocalDate=review.to;node.boundaryStatus='user-reported';
    node.reportedFirstLocalDate=review.from;node.reportedLastLocalDate=review.to;node.boundaryReviewDecision=review._id;
  }
  // A remembered trip with missing/misdated photos is independent of photo
  // batches. Provisional plotting dates are explicitly approximate, never
  // presented as photographic evidence. Stable keys allow later date refinement.
  for(const review of metadata.filter(row=>row.kind==='reported-trip'&&row.reviewStatus==='reviewed')) {
    if(!/^\d{4}-\d{2}-\d{2}$/.test(review.from)||!/^\d{4}-\d{2}-\d{2}$/.test(review.to)||review.from>review.to)
      throw new Error('Invalid reported trip dates');
    const key=cleanupKey('trip',['reported',review._id]);
    const root={_id:key,key,kind:'trip',level:'top',activity:'trip',name:review.name,
      parentKey:null,childKeys:[],purpose:review.purpose||'personal',modes:[],
      countries:review.countries,coreCountries:review.countries,photoCount:0,
      observedFirst:`${review.from}T00:00:00.000Z`,observedLast:`${review.to}T23:59:59.999Z`,
      firstLocalDate:review.from,lastLocalDate:review.to,boundaryStatus:'approximate',
      boundaryBasis:'User-reported trip; provisional plotting bounds, no dated photo evidence',
      evidenceType:'user-reported',itinerary:review.itinerary,notes:review.notes,
      reviewStatus:'draft',recordStatus:'active',visibility:'private',generatedBy:'timeline-cleanup-v1',
      reportedTripReviewDecision:review._id};
    for(const anchor of review.anchors||[]) {
      if(anchor.date<review.from||anchor.date>review.to)throw new Error('Reported trip anchor outside envelope');
      const visitKey=cleanupKey('destination',['reported-anchor',review._id,anchor.key]);
      const visit={_id:visitKey,key:visitKey,kind:'destination',level:'destination',parentKey:key,childKeys:[],
        name:anchor.name,place:anchor.place||null,location:{level:anchor.level||'city',name:anchor.name,country:anchor.country,place:anchor.place||null},
        countries:[anchor.country],photoCount:0,purpose:root.purpose,modes:[],
        observedFirst:`${anchor.date}T12:00:00.000Z`,observedLast:`${anchor.date}T12:00:00.000Z`,
        firstLocalDate:anchor.date,lastLocalDate:anchor.date,boundaryStatus:'user-reported',evidenceType:'user-reported',
        reviewStatus:'draft',recordStatus:'active',visibility:'private',generatedBy:'timeline-cleanup-v1',
        reportedTripReviewDecision:review._id};
      nodes.push(visit);root.childKeys.push(visitKey);
    }
    nodes.push(root);top.push(root);
  }
  for (const node of nodes) if (node.level === 'top' && node.kind === 'trip') node.coreCountries = destinationCountries(node,nodes);
  for (const node of nodes) if (node.level === 'top') node.category = topLevelCategory(node);
  const allKeys = new Set(nodes.map(row => row.key));
  if (allKeys.size !== nodes.length) throw new Error('Duplicate hierarchy keys');
  for (const node of nodes) {
    if (node.parentKey && !allKeys.has(node.parentKey)) throw new Error('Missing parent');
    for (const key of node.childKeys) if (!allKeys.has(key)) throw new Error('Missing child');
  }
  return { spans: nodes, conflicts, homeMappings: resolveHomePlaces(homes, places, batchPolicy),
    summary: { hiddenSinglePhotoVisits: singlePhotoRemoved.filter(row=>row.kind==='destination').length, destinations: nodes.filter(row => row.kind === 'destination').length, homeRelationships: relationships.length, topLevel: top.length,
      trips: nodes.filter(row => row.kind === 'trip').length, homeStays: nodes.filter(row => row.kind === 'stay').length,
      transitions: nodes.filter(row => row.kind === 'transit').length, businessDestinations: nodes.filter(row => row.kind === 'destination' && row.purpose === 'business').length } };
}
