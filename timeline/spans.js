// Local contextual-stay proposals. These are observed envelopes for review,
// not a physical-presence chain or established arrival/departure dates.
import { createHash } from 'node:crypto';
import { distanceKm, locationKey, point } from './locations.js';

const DAY = 86400000;
const HOUR = 3600000;
export const SPAN_POLICY = {
  internationalDays: 3,
  maxUnobservedDays: 14,
  reviewSpeedKmH: 1200,
  reviewLongLegKm: 200,
  reviewTransferHours: 0.5,
};

const country = location => location?.country?.split('-')[0] || null;
const first = batch => Date.parse(batch.first);
const last = batch => Date.parse(batch.last);
const daySpread = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY) + 1;
const stableKey = (kind, values) => `${kind}-${createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 20)}`;
const observation = batch => ({ location: batch.location, first: batch.first, last: batch.last });
const isBase = (batch, key) => batch.location?.level === 'city' && batch.location.place?.key === key;

export function spanPolicy(overrides = {}) {
  for (const key of Object.keys(overrides)) {
    if (!(key in SPAN_POLICY)) throw new Error(`Unknown span policy key: ${key}`);
  }
  const result = { ...SPAN_POLICY, ...overrides };
  for (const [key, value] of Object.entries(result)) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Span policy ${key} must be positive`);
  }
  if (!Number.isInteger(result.internationalDays)) throw new Error('internationalDays must be an integer');
  return result;
}

// Conservative physical-plausibility cues. Coordinates are place reference
// points, so these flag review only: they never discard source observations.
export function movementReview(batches, places, policy = SPAN_POLICY) {
  const byKey = new Map(places.map(place => [place.key, place]));
  const timedCities = batches.filter(batch => batch.location?.level === 'city')
    .sort((a, b) => first(a) - first(b) || a.key.localeCompare(b.key));
  const issues = [];
  for (let i = 1; i < timedCities.length; i++) {
    const before = timedCities[i - 1], after = timedCities[i];
    if (locationKey(before.location) === locationKey(after.location)) continue;
    if (before.lastPrecision !== 'second' || after.firstPrecision !== 'second') continue;
    const a = point(byKey.get(before.location.place.key)?.location);
    const b = point(byKey.get(after.location.place.key)?.location);
    if (!a || !b) continue;
    const km = distanceKm(a, b);
    if (km < policy.reviewLongLegKm) continue;
    const hours = (first(after) - last(before)) / HOUR;
    const screeningHours = km / policy.reviewSpeedKmH + policy.reviewTransferHours;
    if (hours >= screeningHours) continue;
    const endpointSignals = [...(before.lastReviewSignals || []), ...(after.firstReviewSignals || [])];
    const transit = (before.lastReviewSignals || []).includes('airport-location-with-airborne-labels');
    const received = endpointSignals.includes('messaging-app-origin') || endpointSignals.includes('shared-with-you');
    issues.push({
      kind: 'movement-needs-review', before: observation(before), after: observation(after),
      gapHours: hours, referenceDistanceKm: Math.round(km),
      reason: transit ? 'possible-retained-airport-location'
        : received ? 'received-media-location-conflict'
        : hours < 0 ? 'overlapping-distant-city-evidence' : 'tight-distant-city-transition',
      endpointReviewSignals: [...new Set(endpointSignals)],
      note: 'Possible borrowed photo, stale location during transit, wrong date/location, clock offset or real fast travel; no automatic exclusion.',
    });
  }
  return issues;
}

// Country runs combine coarse and city observations without inventing journeys
// between compatible levels. They measure observed envelopes, never days spent.
export function countryRuns(batches, policy = SPAN_POLICY) {
  const runs = [];
  for (const batch of batches) {
    const code = country(batch.location);
    let current = runs.at(-1);
    const gapDays = current ? (first(batch) - Date.parse(current.observedLast)) / DAY : Infinity;
    if (!current || !code || code !== current.country || gapDays > policy.maxUnobservedDays) {
      current = { country: code, observedFirst: batch.first, observedLast: batch.last,
        firstLocalDate: batch.firstLocalDate, lastLocalDate: batch.lastLocalDate,
        photoCount: 0, batchCount: 0, locations: [] };
      runs.push(current);
    }
    if (last(batch) > Date.parse(current.observedLast)) {
      current.observedLast = batch.last;
      current.lastLocalDate = batch.lastLocalDate;
    }
    current.photoCount += batch.photoCount;
    current.batchCount++;
    if (!current.locations.some(location => locationKey(location) === locationKey(batch.location))) {
      current.locations.push(batch.location);
    }
  }
  return runs.map(run => ({ ...run,
    observedDateSpreadDays: daySpread(run.firstLocalDate, run.lastLocalDate),
    note: 'Observed date spread, not time physically spent; source gaps and conflicting evidence remain unresolved.',
  }));
}

function overlaps(issue, start, end) {
  return first(issue.after || issue) <= end && last(issue.before || issue) >= start;
}

function classifyGap(before, after, away, baseCountry, policy, issues, barriers) {
  const start = last(before), end = first(after);
  const conflicts = issues.filter(issue => overlaps(issue, start, end));
  const chronology = barriers.filter(issue => Date.parse(issue.start) <= end && Date.parse(issue.end) >= start);
  const foreign = away.filter(batch => country(batch.location) && country(batch.location) !== baseCountry);
  const domestic = away.filter(batch => batch.location.level === 'city' && country(batch.location) === baseCountry);
  const unknown = away.filter(batch => !country(batch.location));
  // A coarse observation in the home country is compatible with being at base.
  // It must not by itself create an excursion or a departure from a city.
  const specific = away.filter(batch => batch.location.level === 'city' || country(batch.location) !== baseCountry);
  const relevant = foreign.length ? foreign : specific;
  const firstAway = relevant[0], lastAway = relevant.at(-1);
  const dates = relevant.flatMap(batch => [batch.firstLocalDate, batch.lastLocalDate]).sort();
  const spread = dates.length ? daySpread(dates[0], dates.at(-1)) : 0;
  const gapDays = (end - start) / DAY;
  let classification, split = false, needsReview = false;
  if (conflicts.length || chronology.length || start > end) {
    classification = 'conflicting-evidence';
    needsReview = true;
    split = gapDays > policy.maxUnobservedDays;
  } else if (foreign.length && spread >= policy.internationalDays) {
    classification = 'multi-day-international-absence';
    split = true;
    needsReview = unknown.length > 0;
  } else if (gapDays > policy.maxUnobservedDays) {
    classification = 'long-evidence-gap';
    split = true;
    needsReview = true; // Split evidence episodes without asserting a departure.
  } else if (foreign.length) {
    classification = 'short-international-visit';
    needsReview = true; // Lille overnight need not interrupt the base stay.
  } else if (unknown.length) {
    classification = 'unresolved-geography';
    needsReview = true;
  } else if (domestic.length && spread > 1) {
    classification = 'multi-day-domestic-excursion';
    needsReview = true; // Dakar/Senegal continuity is possible, not universal.
  } else if (domestic.length) {
    classification = before.lastLocalDate === after.firstLocalDate
      && relevant.every(batch => batch.firstLocalDate === before.lastLocalDate && batch.lastLocalDate === before.lastLocalDate)
      ? 'same-day-domestic-return' : 'short-domestic-visit';
    needsReview = classification !== 'same-day-domestic-return';
  } else {
    classification = 'compatible-base-evidence';
  }
  return {
    classification, split, needsReview,
    departureWindow: { after: before.last, by: firstAway?.first || null },
    returnWindow: { after: lastAway?.last || null, by: after.first },
    observedAwayFirst: firstAway?.first || null, observedAwayLast: lastAway?.last || null,
    observedAwayDateSpreadDays: spread,
    awayLocations: [...new Map(specific.map(batch => [locationKey(batch.location), batch.location])).values()],
    awayBatchCount: away.length,
    movementConflictCount: conflicts.length, chronologyConflictCount: chronology.length,
    note: 'Observation windows, not travel duration or proof of sleeping location. No photo-count threshold.',
  };
}

export function draftStays({ batches, places, baseKey, barriers = [], policy = SPAN_POLICY }) {
  policy = spanPolicy(policy);
  const sorted = [...batches].sort((a, b) => first(a) - first(b) || a.key.localeCompare(b.key));
  const anchors = sorted.flatMap((batch, index) => isBase(batch, baseKey) ? [index] : []);
  if (!anchors.length) throw new Error(`No base observations for ${baseKey}`);
  const base = sorted[anchors[0]].location;
  if (!country(base)) throw new Error('Base place needs a country');
  const movements = movementReview(sorted, places, policy);
  const spans = [], gaps = [];
  let current;
  function begin(batch, precedingGap = null) {
    current = {
      kind: 'stay', reviewStatus: 'draft', place: base.place, name: base.name,
      observedFirst: batch.first, observedLast: batch.last,
      firstLocalDate: batch.firstLocalDate, lastLocalDate: batch.lastLocalDate,
      basePhotoCount: batch.photoCount, baseBatchCount: 1,
      containsAwayObservations: false, needsReview: false,
      precedingBoundaryReason: precedingGap?.classification || 'input-evidence-start',
      followingBoundaryReason: null, internalGaps: [],
      note: 'Contextual stay proposal, not continuous physical presence; arrival/departure unresolved.',
    };
    spans.push(current);
  }
  begin(sorted[anchors[0]]);
  for (let i = 1; i < anchors.length; i++) {
    const before = sorted[anchors[i - 1]], after = sorted[anchors[i]];
    const away = sorted.slice(anchors[i - 1] + 1, anchors[i]);
    const gap = classifyGap(before, after, away, country(base), policy, movements, barriers);
    gaps.push(gap);
    if (gap.split) {
      current.followingBoundaryReason = gap.classification;
      begin(after, gap);
    } else {
      if (last(after) > Date.parse(current.observedLast)) {
        current.observedLast = after.last;
        current.lastLocalDate = after.lastLocalDate;
      }
      current.basePhotoCount += after.photoCount;
      current.baseBatchCount++;
      current.containsAwayObservations ||= away.length > 0;
      current.needsReview ||= gap.needsReview;
      if (gap.classification !== 'compatible-base-evidence') current.internalGaps.push(gap);
    }
  }
  for (const span of spans) {
    span.key = stableKey('stay-proposal', [baseKey, span.observedFirst, span.observedLast]);
    const conflicts = movements.filter(issue => overlaps(issue, Date.parse(span.observedFirst), Date.parse(span.observedLast)));
    span.movementConflictCount = conflicts.length;
    span.chronologyConflictCount = barriers.filter(issue => Date.parse(issue.start) <= Date.parse(span.observedLast)
      && Date.parse(issue.end) >= Date.parse(span.observedFirst)).length;
    span.needsReview ||= conflicts.length > 0 || span.chronologyConflictCount > 0;
  }
  return { spans, gaps, movements, countryRuns: countryRuns(sorted, policy), policy };
}

// Reviewed contextual decisions are authoritative. Do not emit a competing
// active draft when an automatic envelope disagrees; retain it as a conflict.
export function constrainReviewedStays(proposals, reviewed) {
  const unique = new Map();
  for (const row of reviewed.filter(row => row.kind === 'stay' && row.reviewStatus === 'reviewed'
    && row.place?.key && row.observedFirst && row.observedLast)) {
    const identity = JSON.stringify([row.place.key, new Date(row.observedFirst).toISOString(), new Date(row.observedLast).toISOString()]);
    if (!unique.has(identity)) unique.set(identity, row);
  }
  const constraints = [...unique.values()];
  const conflicts = [], drafts = [], used = new Map();
  for (const proposal of proposals) {
    const touching = constraints.filter(row => row.place.key === proposal.place.key
      && Date.parse(row.observedFirst) <= Date.parse(proposal.observedLast)
      && Date.parse(row.observedLast) >= Date.parse(proposal.observedFirst));
    if (!touching.length) { drafts.push(proposal); continue; }
    for (const row of touching) {
      const prior = used.get(row.key) || row;
      used.set(row.key, proposal.needsReview ? { ...prior, needsReview: true,
        evidenceReviewNote: 'Continuity is reviewed; source/timing flags remain unresolved.' } : prior);
    }
    const contained = touching.some(row => Date.parse(row.observedFirst) <= Date.parse(proposal.observedFirst)
      && Date.parse(row.observedLast) >= Date.parse(proposal.observedLast));
    if (!contained) conflicts.push({ kind: 'reviewed-stay-conflict', proposal,
      reviewedKeys: touching.map(row => row.key),
      reason: 'Automatic envelope extends across an authoritative reviewed boundary; no competing active draft emitted.' });
  }
  for (const row of constraints) {
    if (!used.has(row.key) && proposals.some(proposal => proposal.place.key === row.place.key)) used.set(row.key, row);
  }
  return { spans: [...drafts, ...used.values()].sort((a, b) => Date.parse(a.observedFirst) - Date.parse(b.observedFirst)), conflicts };
}
