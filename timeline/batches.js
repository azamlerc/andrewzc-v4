// timeline/batches.js
//
// Groups located observations into compact batches: consecutive observations at
// the same working place, split on a change of place or an evidence gap.
//
// - Unlocated observations never split a batch. They are counted inside the
//   batch window they fall in and otherwise remain date-only evidence.
// - Coarse-dated observations (day, month or year precision) are fitted to the
//   timed evidence of the same local date range. If their place appears in that
//   range they join that batch; if not, only those rows are reported as issues.
//   A range with no timed evidence forms its own batch when its coarse rows agree.

import { createHash } from "node:crypto";
import { locationKey, distanceKm, point } from "./locations.js";

const HOUR = 3600000;
const iso = time => new Date(time).toISOString();
const shortHash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
const byTime = (a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id);

// The local-date prefix a coarse observation covers: "2005-11-25", "2005-11" or "2005".
function datePrefix(observation) {
  if (observation.precision === "month") return observation.date.slice(0, 7);
  if (observation.precision === "year") return observation.date.slice(0, 4);
  return observation.date;
}

function countBetween(sortedTimes, low, high) {
  const lowerBound = value => {
    let lo = 0;
    let hi = sortedTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedTimes[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return lowerBound(high + 1) - lowerBound(low);
}

export function buildBatches(observations, { gapHours }) {
  const unlocated = [];
  const timed = [];
  const coarse = [];
  for (const o of observations) {
    if (!o.valid || o.excluded.length) continue;
    if (!o.location) unlocated.push(o);
    else if (o.precision === "second") timed.push(o);
    else coarse.push(o);
  }

  const timedByDate = new Map();
  for (const o of timed) {
    if (!timedByDate.has(o.date)) timedByDate.set(o.date, []);
    timedByDate.get(o.date).push(o);
  }
  const coarseByPrefix = new Map();
  for (const o of coarse) {
    const prefix = datePrefix(o);
    if (!coarseByPrefix.has(prefix)) coarseByPrefix.set(prefix, []);
    coarseByPrefix.get(prefix).push(o);
  }

  const sequence = [...timed];
  const attachments = [];
  const issues = [];
  for (const [prefix, rows] of coarseByPrefix) {
    const timedIn = prefix.length === 10
      ? timedByDate.get(prefix) || []
      : [...timedByDate].filter(([date]) => date.startsWith(prefix)).flatMap(([, list]) => list);
    const conflicts = [];
    if (timedIn.length) {
      const anchors = new Map();
      for (const o of timedIn) {
        const key = locationKey(o.location);
        if (!anchors.has(key) || anchors.get(key).start > o.start) anchors.set(key, o);
      }
      for (const row of rows) {
        const anchor = anchors.get(locationKey(row.location));
        if (anchor) attachments.push({ row, anchor });
        else conflicts.push(row);
      }
    } else if (new Set(rows.map(o => locationKey(o.location))).size === 1) {
      sequence.push(...rows);
    } else {
      conflicts.push(...rows);
    }
    if (conflicts.length) {
      issues.push({
        start: iso(conflicts.reduce((low, o) => Math.min(low, o.start), Infinity)),
        end: iso(conflicts.reduce((high, o) => Math.max(high, o.end), -Infinity)),
        kind: "chronology-barrier",
        reason: timedIn.length ? "coarse-date-place-not-in-timed-evidence" : "overlapping-times-with-different-locations",
        photoCount: conflicts.length,
        locations: [...new Map([...conflicts, ...timedIn].map(o => [locationKey(o.location), o.location])).values()],
        sourceIdSamples: conflicts.slice(0, 10).map(o => ({ source: o.source, id: o.id, reason: o.issue })),
      });
    }
  }
  sequence.sort(byTime);

  // Several imported photos can share exactly the same timestamp while naming
  // different places. Source-ID order is not travel order. Keep the entire tie
  // as unresolved evidence instead of alternating locations and producing
  // identical batch keys for repeated singleton fragments.
  const ordered = [];
  const ambiguousIds = new Set();
  for (let i = 0; i < sequence.length;) {
    let end = i + 1;
    while (end < sequence.length && sequence[end].start === sequence[i].start) end++;
    const group = sequence.slice(i, end);
    const locations = new Map(group.map(o => [locationKey(o.location), o.location]));
    if (locations.size > 1) {
      for (const o of group) ambiguousIds.add(o.id);
      issues.push({
        start: iso(group[0].start),
        end: iso(group.reduce((high, o) => Math.max(high, o.end), -Infinity)),
        kind: "chronology-barrier",
        reason: "simultaneous-locations-unordered",
        photoCount: group.length,
        locations: [...locations.values()],
        sourceIdSamples: group.slice(0, 10).map(o => ({ source: o.source, id: o.id, reason: o.issue })),
      });
    } else {
      for (const o of group) ordered.push(o);
    }
    i = end;
  }
  issues.sort((a, b) => a.start.localeCompare(b.start));

  const batches = [];
  const batchOf = new Map();
  let current = null;
  for (const o of ordered) {
    const key = locationKey(o.location);
    const gap = current ? o.start - current.windowEnd : 0;
    if (!current || current.locationKey !== key || gap > gapHours * HOUR) {
      current = {
        locationKey: key,
        location: o.location,
        first: o.start,
        firstRow: o,
        lastRow: o,
        windowEnd: o.end,
        photoCount: 0,
        coarseCount: 0,
        sources: new Set(),
        reviewSignals: {},
        legacyOrdering: false,
      };
      batches.push(current);
    }
    current.photoCount += 1;
    if (o.precision !== "second") current.coarseCount += 1;
    if (o.start >= current.lastRow.start) current.lastRow = o;
    current.windowEnd = Math.max(current.windowEnd, o.end);
    for (const source of o.sources) current.sources.add(source);
    for (const signal of o.reviewSignals || []) current.reviewSignals[signal] = (current.reviewSignals[signal] || 0) + 1;
    current.legacyOrdering ||= Boolean(o.legacyOrdering);
    batchOf.set(o.id, current);
  }
  for (const { row, anchor } of attachments) {
    if (ambiguousIds.has(anchor.id)) {
      issues.push({
        start: iso(row.start), end: iso(row.end), kind: "chronology-barrier",
        reason: "coarse-date-anchor-unordered", photoCount: 1,
        locations: [row.location],
        sourceIdSamples: [{ source: row.source, id: row.id, reason: row.issue }],
      });
      continue;
    }
    const batch = batchOf.get(anchor.id);
    batch.photoCount += 1;
    batch.coarseCount += 1;
    for (const source of row.sources) batch.sources.add(source);
    for (const signal of row.reviewSignals || []) batch.reviewSignals[signal] = (batch.reviewSignals[signal] || 0) + 1;
  }

  const unlocatedTimes = unlocated.map(o => o.start).sort((a, b) => a - b);
  const output = batches.map(batch => {
    const { firstRow, lastRow } = batch;
    const result = {
      location: batch.location,
      first: iso(batch.first),
      last: iso(lastRow.start),
      firstPrecision: firstRow.precision,
      lastPrecision: lastRow.precision,
      firstPhotoId: firstRow.precision === "second" ? firstRow.photoId || null : null,
      lastPhotoId: lastRow.precision === "second" ? lastRow.photoId || null : null,
      firstReviewSignals: firstRow.reviewSignals || [],
      lastReviewSignals: lastRow.reviewSignals || [],
      reviewSignals: batch.reviewSignals,
      firstLocalDate: firstRow.date,
      lastLocalDate: lastRow.date,
      photoCount: batch.photoCount,
      coarseDatedCount: batch.coarseCount,
      unlocatedInWindow: countBetween(unlocatedTimes, batch.first, batch.windowEnd),
      sources: [...batch.sources].sort(),
      evidenceWindowEnd: iso(batch.windowEnd),
      legacyOrdering: batch.legacyOrdering,
    };
    result.key = "batch-" + shortHash([locationKey(result.location), result.first, result.last, result.photoCount, result.sources]);
    return result;
  });

  issues.sort((a, b) => a.start.localeCompare(b.start));
  return { batches: output, issues, unlocatedCount: unlocated.length };
}

export function selectBatches(batches, from, to) {
  const lower = from ? Date.parse(from + "T00:00:00Z") : -Infinity;
  const upper = to ? Date.parse(to + "T00:00:00Z") : Infinity;
  return batches.filter(b => Date.parse(b.first) < upper
    && (Date.parse(b.evidenceWindowEnd) > lower || Date.parse(b.last) >= lower));
}

// Review cues for leaving a place and coming back. Only absences up to
// maxReturnHours count: two visits years apart are not a "return".
export function returnCandidates(batches, issues, places = [], { maxReturnHours = 336 } = {}) {
  const output = [];
  const previous = new Map();
  const pins = new Map(places.map(entity => [entity.key, point(entity.location)]));
  const issueSpans = issues.map(issue => [Date.parse(issue.start), Date.parse(issue.end)]);

  // Repeated places produce nested return cues, including multi-stop excursions.
  for (let i = 0; i < batches.length; i++) {
    const after = batches[i];
    const key = locationKey(after.location);
    const beforeIndex = previous.get(key);
    previous.set(key, i);
    if (beforeIndex === undefined || i === beforeIndex + 1) continue;

    const before = batches[beforeIndex];
    const leftAt = Date.parse(before.last);
    const backAt = Date.parse(after.first);
    if (backAt - leftAt > maxReturnHours * HOUR) continue;
    if (issueSpans.some(([start, end]) => start <= backAt && end >= leftAt)) continue;

    const away = batches.slice(beforeIndex + 1, i);
    const localDays = [before.lastLocalDate, ...away.flatMap(b => [b.firstLocalDate, b.lastLocalDate]), after.firstLocalDate];
    const sameDay = localDays.every(day => day === localDays[0]);
    const basePin = pins.get(before.location.place?.key);
    const knownDistances = basePin
      ? away.map(batch => pins.get(batch.location.place?.key)).filter(Boolean).map(pin => distanceKm(basePin, pin))
      : [];
    const boundaryPrecisions = [before.lastPrecision, ...away.flatMap(b => [b.firstPrecision, b.lastPrecision]), after.firstPrecision];

    output.push({
      before: before.key,
      firstAway: away[0].key,
      lastAway: away.at(-1).key,
      after: after.key,
      start: before.last,
      end: after.first,
      baseCandidate: before.location,
      awayBatchCount: away.length,
      destinationSamples: [...new Map(away.map(b => [locationKey(b.location), b.location])).values()].slice(0, 10),
      observationPattern: sameDay ? "same-day-return" : "return-across-calendar-days",
      features: {
        transitionWindowHours: (backAt - leftAt) / HOUR,
        awayObservationHours: (Date.parse(away.at(-1).last) - Date.parse(away[0].first)) / HOUR,
        sameLocalDayReturn: sameDay,
        awayObservationsCrossLocalDates: away[0].firstLocalDate !== away.at(-1).lastLocalDate,
        coarseTimeBoundaries: boundaryPrecisions.some(p => p !== "second"),
        maxKnownDistanceKm: knownDistances.length ? Math.max(...knownDistances) : null,
        distanceResolvedAwayBatches: knownDistances.length,
        distanceBasis: "straight-line-between-place-representative-points",
      },
      interruptsStay: null,
      overnightConfirmed: false,
      note: "Review cue only: observed dates do not prove sleeping arrangements or decide stay continuity.",
    });
  }
  return output;
}
