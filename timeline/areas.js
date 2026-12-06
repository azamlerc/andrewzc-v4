// Span areas: a center and a radius covering 90% of a span's photos.
//
// Works from the spans in the database, so every reviewed edit is already in
// the dates: a leaf span (no children) takes the GPS photos taken inside its
// own observed window and countries; a parent takes the union of its children's photos.
// Home stays leave out nested trips and transits, so their area is the home;
// a home relationship (years long) takes the union of its home stays.
// Photos that fall in a noise or excluded batch (same time window, same
// country) are left out. A leaf with photos but no GPS stands in as its place
// pin, weighted by its photo count (Shoebox scans have no GPS). Pure functions.
import { createHash } from 'node:crypto';
import { point } from './locations.js';

export const AREA_METHOD = 'timeline-span-areas-v2';
export const AREA_COVERAGE = 0.9;

const ms = value => value instanceof Date ? +value : Date.parse(value);
const iso = value => new Date(value).toISOString();
const sovereign = code => (code || '').split('-')[0] || null;

// photos: [{ id, time (ms), country, coordinates }] with GPS, already eligible.
// blocked: [{ first, last, country }] noise/excluded batch windows.
export function photoIndex(photos, blocked = []) {
  const windows = blocked.map(b => ({ first: ms(b.first), last: ms(b.last), country: sovereign(b.country) }));
  const kept = [], dropped = [];
  for (const photo of photos) {
    const hit = windows.some(w => photo.time >= w.first && photo.time <= w.last && (!w.country || w.country === sovereign(photo.country)));
    (hit ? dropped : kept).push(photo);
  }
  kept.sort((a, b) => a.time - b.time);
  return { photos: kept, times: kept.map(p => p.time), blockedCount: dropped.length };
}

const lowerBound = (times, value) => { let lo = 0, hi = times.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < value) lo = mid + 1; else hi = mid; } return lo; };
export function photosBetween(index, first, last) {
  const from = lowerBound(index.times, ms(first)), to = lowerBound(index.times, ms(last) + 1);
  return index.photos.slice(from, to);
}

// Points per span: { gps: Map(id -> coordinates), pins: [{ coordinates, weight }] }.
export function spanPoints(spans, index, pins) {
  const byKey = new Map(spans.map(span => [span.key, span]));
  // A home relationship covers years, domestic trips included; its area is its home stays.
  const homeStays = new Map();
  for (const span of spans) if (span.homeRelationshipKey && span.kind === 'stay') {
    if (!homeStays.has(span.homeRelationshipKey)) homeStays.set(span.homeRelationshipKey, []);
    homeStays.get(span.homeRelationshipKey).push(span);
  }
  const memo = new Map();
  const visit = (span, path = new Set()) => {
    if (memo.has(span.key)) return memo.get(span.key);
    if (path.has(span.key)) throw new Error(`Span hierarchy cycle at ${span.key}`);
    path.add(span.key);
    const result = { gps: new Map(), pins: [] };
    const stays = span.kind === 'home' && !(span.childKeys || []).length ? homeStays.get(span.key) || [] : [];
    const children = stays.length ? stays : (span.childKeys || []).map(key => byKey.get(key)).filter(Boolean);
    if (!children.length) {
      // Only the span's own countries: a long window can hold a weekend abroad.
      const countries = new Set((span.countries || []).map(sovereign).filter(Boolean));
      for (const photo of photosBetween(index, span.observedFirst, span.observedLast)) {
        if (!countries.size || !photo.country || countries.has(sovereign(photo.country))) result.gps.set(photo.id, photo.coordinates);
      }
      const pin = pins.get(span.place?.key || span.location?.place?.key);
      if (!result.gps.size && pin && span.photoCount > 0) result.pins.push({ coordinates: pin, weight: span.photoCount });
    }
    const homeStay = span.kind === 'stay';
    for (const child of children) {
      if (homeStay && ['trip', 'transit'].includes(child.kind)) continue;
      const inner = visit(child, path);
      for (const [id, coordinates] of inner.gps) result.gps.set(id, coordinates);
      result.pins.push(...inner.pins);
    }
    path.delete(span.key);
    memo.set(span.key, result);
    return result;
  };
  for (const span of spans) visit(span);
  return memo;
}

const toVector = ([lon, lat]) => {
  const l = lat * Math.PI / 180, g = lon * Math.PI / 180;
  return [Math.cos(l) * Math.cos(g), Math.cos(l) * Math.sin(g), Math.sin(l)];
};
const toLonLat = ([x, y, z]) => [Math.atan2(y, x) * 180 / Math.PI, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI];
const unit = v => { const n = Math.hypot(...v); return n ? v.map(c => c / n) : null; };
// Great-circle distance from unit vectors (atan2 form stays accurate for tiny and large angles).
const km = (a, b) => {
  const cross = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  return 6371.0088 * Math.atan2(Math.hypot(...cross), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
};

// Weighted geometric median on the sphere (Weiszfeld on unit vectors), so a few
// stray photos cannot drag the center; no antimeridian special cases.
// points: [{ coordinates: [lon, lat], weight }]
export function circle(points, coverage = AREA_COVERAGE) {
  const rows = points.filter(p => point({ type: 'Point', coordinates: p.coordinates }) && p.weight > 0)
    .map(p => ({ v: toVector(p.coordinates), w: p.weight }));
  if (!rows.length) return null;
  let center = unit(rows.reduce((sum, r) => sum.map((c, i) => c + r.v[i] * r.w), [0, 0, 0]))
    || rows.reduce((a, b) => (b.w > a.w ? b : a)).v;
  for (let i = 0; i < 100; i++) {
    let next = [0, 0, 0], exact = 0;
    for (const r of rows) {
      const d = Math.hypot(r.v[0] - center[0], r.v[1] - center[1], r.v[2] - center[2]);
      if (d < 1e-12) { exact += r.w; continue; }
      next = next.map((c, k) => c + r.v[k] * r.w / d);
    }
    const moved = unit(next);
    if (!moved || exact >= rows.reduce((s, r) => s + r.w, 0) / 2) break;
    const step = Math.hypot(moved[0] - center[0], moved[1] - center[1], moved[2] - center[2]);
    center = moved;
    if (step < 1e-10) break;
  }
  const distances = rows.map(r => ({ d: km(center, r.v), w: r.w })).sort((a, b) => a.d - b.d);
  const total = distances.reduce((s, r) => s + r.w, 0);
  let seen = 0, radius = 0;
  for (const r of distances) { seen += r.w; radius = r.d; if (seen >= coverage * total - 1e-9) break; }
  const [lon, lat] = toLonLat(center);
  return { coordinates: [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5], radiusKm: Math.round(radius * 100) / 100 };
}

// The stored value. No timestamps, so an unchanged area hashes the same on every run.
export function spanArea({ gps, pins }) {
  const gpsCount = gps.size, pinCount = pins.reduce((sum, p) => sum + p.weight, 0);
  const shape = circle([...[...gps.values()].map(coordinates => ({ coordinates, weight: 1 })), ...pins]);
  if (!shape) return null;
  return { center: { type: 'Point', coordinates: shape.coordinates }, radiusKm: shape.radiusKm, coverage: AREA_COVERAGE,
    gpsCount, pinCount, basis: !pinCount ? 'gps' : gpsCount ? 'mixed' : 'place-pin', method: AREA_METHOD };
}

const canonical = value => value instanceof Date ? value.toISOString()
  : Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const areaHash = value => createHash('sha256').update(JSON.stringify(canonical(value ?? null))).digest('hex');

// What an area depends on. Cleanup keeps a span's area only while this is unchanged.
const areaBasis = span => JSON.stringify([iso(span.observedFirst), iso(span.observedLast), span.photoCount, [...(span.childKeys || [])].sort()]);

// Cleanup rebuilds draft spans from scratch; carry areas forward onto spans
// whose evidence did not change, so a rerun stays stable and keeps the metadata.
export function carryAreas(desiredSpans, sourceSpans) {
  const before = new Map(sourceSpans.filter(span => span.area).map(span => [span._id, span]));
  return desiredSpans.map(span => {
    const old = before.get(span._id);
    if (span.area || !old || areaBasis(old) !== areaBasis(span)) return span;
    return { ...span, area: old.area };
  });
}
