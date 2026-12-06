// dateVisited from the timeline. Pure functions; the command does the I/O.
//
// Two kinds of evidence for an entity's point:
//   visits    - destination spans whose area (center + 90% radius) contains the point,
//               one per top-level trip or stay (same-day duplicate rows collapse)
//   spot days - local days with photos within a few hundred metres of the point
// dateVisited records the FIRST visit. Spot photos only prove "by this date", so
// a date is safe only when there is one visit, or the earliest visit itself has
// spot photos. Otherwise the candidates go to Andrew to choose.
import { distanceKm } from './locations.js';

// spotMetres: photos "at" the place. nearKm: photos "in town", to pick the day of a
// visit with no photo at the spot. cityKm: the least a destination reaches, since
// its photo circle can be a single street (Tokyo 2014 has radius 0).
// maxRadiusKm: a destination wider than this (a home window full of domestic trips,
// a whole region) says nothing about one place, so it is not a visit.
// trustSpotPhotos / trustDayPhotos: with --trust-spot, at least this many photos at the
// exact spot, and on its earliest day, settle it (Andrew picked the earliest photographed
// day in 19 of 20 hotel answers). One or two photos can be walking past in a busy city.
export const DATE_POLICY = { spotMetres: 150, nearKm: 3, gpsMarginKm: 1, cityKm: 10, maxRadiusKm: 50, trustSpotPhotos: 5, trustDayPhotos: 3 };

// The visit day inside a range: the day with the most photos close by (a visit),
// not the first photo nearby (walking past). Ties go to the earlier day.
// mode 'first' takes the earliest day instead (hotels: you photograph the room on arrival).
export function bestDay(days, from, to, mode = 'busiest') {
  const inside = days.filter(day => day.date >= from && day.date <= to);
  if (!inside.length) return null;
  if (mode === 'first') return inside.reduce((a, b) => b.date < a.date ? b : a);
  return inside.reduce((best, day) => day.count > best.count || (day.count === best.count && day.date < best.date) ? day : best);
}

export function candidateVisits(coordinates, spans, policy = DATE_POLICY) {
  const byKey = new Map(spans.map(span => [span.key, span]));
  const top = span => { let row = span; const seen = new Set(); while (row.parentKey && byKey.has(row.parentKey) && !seen.has(row.key)) { seen.add(row.key); row = byKey.get(row.parentKey); } return row; };
  const visits = new Map();
  for (const span of spans) {
    if (span.kind !== 'destination' || !span.area?.center?.coordinates || span.area.radiusKm > policy.maxRadiusKm) continue;
    const km = distanceKm(coordinates, span.area.center.coordinates);
    const reach = Math.max(span.area.radiusKm + policy.gpsMarginKm, policy.cityKm);
    if (km > reach) continue;
    const parent = top(span);
    const visit = visits.get(parent.key) || { key: parent.key, name: parent.name, kind: parent.kind, activity: parent.activity,
      from: span.firstLocalDate, to: span.lastLocalDate, destinations: [], gps: false };
    visit.from = span.firstLocalDate < visit.from ? span.firstLocalDate : visit.from;
    visit.to = span.lastLocalDate > visit.to ? span.lastLocalDate : visit.to;
    visit.destinations.push({ key: span.key, name: span.name, km: Math.round(km * 10) / 10, radiusKm: span.area.radiusKm, basis: span.area.basis });
    visit.gps ||= span.area.basis !== 'place-pin';
    visits.set(parent.key, visit);
  }
  return [...visits.values()].sort((a, b) => a.from.localeCompare(b.from));
}

// Only dates backed by photos at the spot are strong enough to question a recorded date.
export const SPOT_REASONS = new Set(['single-visit-with-photos', 'earliest-visit-has-photos', 'earliest-spot-photos']);

// days / nearDays: [{ date: 'YYYY-MM-DD', count, nearestM }] of photos at the spot / in town.
// mode 'first' (hotels): the earliest spot day, else the day the visit first reaches the place.
export function proposeDate(visits, days, nearDays = [], mode = 'busiest', { trustSpot = false, policy = DATE_POLICY } = {}) {
  const result = proposeFromVisits(visits, days, nearDays, mode);
  const total = days.reduce((sum, day) => sum + day.count, 0);
  // Many photos at the exact spot: the earliest of them is the visit, even among several trips.
  const earliest = days.length ? days.reduce((a, b) => b.date < a.date ? b : a) : null;
  if (trustSpot && result.status === 'review' && result.reason !== 'home-area'
    && total >= policy.trustSpotPhotos && earliest.count >= policy.trustDayPhotos) {
    return { ...result, status: 'safe', reason: 'earliest-spot-photos', date: earliest.date };
  }
  return result;
}

function proposeFromVisits(visits, days, nearDays, mode) {
  const withDays = visits.map(visit => ({ ...visit, spot: bestDay(days, visit.from, visit.to, mode),
    near: mode === 'first' ? null : bestDay(nearDays, visit.from, visit.to) }));
  const firstSpot = days.length ? days.reduce((a, b) => a.date <= b.date ? a : b) : null;
  const base = { visits: withDays, spotDays: days };
  if (!withDays.length) {
    return firstSpot ? { ...base, status: 'review', reason: 'photos-without-visit', latestPossible: firstSpot.date }
      : { ...base, status: 'no-evidence', reason: 'no-visit-or-photos' };
  }
  const [first] = withDays;
  if (withDays.length === 1) {
    // Living somewhere is not a visit: without a photo at the spot, a home stay cannot say which day.
    if (first.activity === 'home' && !first.spot) return { ...base, status: 'review', reason: 'home-area', latestPossible: null };
    const reason = first.spot ? 'single-visit-with-photos' : first.near ? 'single-visit-photos-in-town' : 'single-visit';
    return { ...base, status: 'safe', reason, date: first.spot?.date || first.near?.date || first.from };
  }
  if (first.spot) return { ...base, status: 'safe', reason: 'earliest-visit-has-photos', date: first.spot.date };
  const photographed = withDays.find(visit => visit.spot);
  return { ...base, status: 'review', reason: 'several-visits', latestPossible: photographed?.spot.date || null };
}

// Places and cities: any photo in town is a visit, so the earliest evidence wins.
//   batch     - the earliest active batch the pipeline resolved to this place (covers
//               Shoebox scans, which have no GPS)
//   manual    - the earliest reviewed manual visit (Andrew was there, no photos)
//   radius[k] - the earliest day with at least minPhotos of Andrew's own camera photos
//               within k km of the pin
// 1 and 3 km are strong evidence; 10 km alone could be the next town, so it only
// suggests a date for review, and flags a strong date when it is much earlier.
export const PLACE_POLICY = { radiiKm: [1, 3, 10], strongKm: 3, minPhotos: 2, earlierFlagDays: 30 };

const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;
export function proposePlaceDate({ batch = null, manual = null, radius = {} }, policy = PLACE_POLICY) {
  const strong = [
    batch && { date: batch, basis: 'resolved-batch' },
    manual && { date: manual, basis: 'manual-visit' },
    ...policy.radiiKm.filter(km => km <= policy.strongKm && radius[km]).map(km => ({ date: radius[km].date, basis: `photos-${km}km` })),
  ].filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
  const wide = radius[Math.max(...policy.radiiKm)] || null;
  const evidence = { batch, manual, radius };
  if (strong.length) {
    const [first] = strong;
    const earlierNearby = wide && days(wide.date, first.date) > policy.earlierFlagDays ? wide.date : null;
    return { status: 'safe', reason: first.basis, date: first.date, earlierNearby, evidence };
  }
  if (wide) return { status: 'review', reason: 'photos-within-10km-only', latestPossible: wide.date, evidence };
  return { status: 'no-evidence', reason: 'no-batch-or-photos', evidence };
}

// Walk photos in time order (each { date, km }) and find, per radius, the earliest
// local day with at least minPhotos inside it. Stops as soon as every radius has one.
export function earliestDays(photos, policy = PLACE_POLICY) {
  const found = {};
  let day = null, counts = {};
  const close = () => {
    for (const km of policy.radiiKm) if (!found[km] && (counts[km] || 0) >= policy.minPhotos) found[km] = { date: day, count: counts[km] };
  };
  for (const photo of photos) {
    if (photo.date !== day) { if (day) close(); day = photo.date; counts = {}; if (policy.radiiKm.every(km => found[km])) break; }
    for (const km of policy.radiiKm) if (photo.km <= km) counts[km] = (counts[km] || 0) + 1;
  }
  if (day) close();
  return found;
}
