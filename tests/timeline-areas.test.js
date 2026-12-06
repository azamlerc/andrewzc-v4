import test from 'node:test';
import assert from 'node:assert/strict';
import { circle, photoIndex, spanPoints, spanArea, carryAreas, areaHash } from '../timeline/areas.js';
import { buildAreaPlan } from '../commands/timeline-areas.js';
import { distanceKm } from '../timeline/locations.js';


test('circle: robust center and a radius covering 90% of weight', () => {
  // 18 photos in central Paris, one stray in Lyon, one in Marseille.
  const paris = Array.from({ length: 18 }, (_, i) => ({ coordinates: [2.35 + (i % 3) * 0.01, 48.85 + Math.floor(i / 3) * 0.002], weight: 1 }));
  const result = circle([...paris, { coordinates: [4.83, 45.76], weight: 1 }, { coordinates: [5.37, 43.3], weight: 1 }]);
  assert.ok(distanceKm(result.coordinates, [2.36, 48.855]) < 1.5, 'outliers do not drag the center');
  assert.ok(result.radiusKm < 3, 'Lyon and Marseille fall outside the 90% radius');
  assert.equal(circle([]), null);
  assert.deepEqual(circle([{ coordinates: [10, 20], weight: 5 }]), { coordinates: [10, 20], radiusKm: 0 });
});

test('circle: works across the antimeridian', () => {
  const result = circle([{ coordinates: [179.9, -17], weight: 1 }, { coordinates: [-179.9, -17], weight: 1 }, { coordinates: [179.95, -17.01], weight: 1 }]);
  assert.ok(Math.abs(Math.abs(result.coordinates[0]) - 180) < 0.2);
  assert.ok(result.radiusKm < 25);
});

const t = text => Date.parse(text);
const photo = (id, time, coordinates, country = 'FR') => ({ id, time: t(time), country, coordinates });

test('noise and excluded batch windows drop photos of their country only', () => {
  const index = photoIndex([photo('a', '2020-01-01T10:00:00Z', [2.35, 48.85]), photo('b', '2020-01-01T10:30:00Z', [18.07, 59.33], 'SE'),
    photo('c', '2020-01-02T10:00:00Z', [2.35, 48.85])], [{ first: '2020-01-01T09:00:00Z', last: '2020-01-01T11:00:00Z', country: 'SE' }]);
  assert.deepEqual(index.photos.map(p => p.id), ['a', 'c']); assert.equal(index.blockedCount, 1);
});

test('leaves take photos in their window and countries; parents the union; home stays skip nested trips', () => {
  const index = photoIndex([
    photo('h1', '2020-01-01T10:00:00Z', [4.3, 52.08], 'NL'), photo('fr', '2020-01-02T10:00:00Z', [2.35, 48.85], 'FR'),
    photo('h2', '2020-01-03T10:00:00Z', [4.31, 52.07], 'NL'), photo('out', '2020-02-01T10:00:00Z', [4.3, 52.08], 'NL'),
  ]);
  const spans = [
    { key: 'stay', kind: 'stay', childKeys: ['home', 'trip'] },
    { key: 'home', kind: 'destination', countries: ['NL'], childKeys: [], observedFirst: '2020-01-01T00:00:00Z', observedLast: '2020-01-04T00:00:00Z' },
    { key: 'trip', kind: 'trip', childKeys: ['paris'] },
    { key: 'paris', kind: 'destination', countries: ['FR'], childKeys: [], observedFirst: '2020-01-02T00:00:00Z', observedLast: '2020-01-02T23:00:00Z' },
    { key: 'old', kind: 'destination', countries: ['NL'], place: { key: 'hague' }, photoCount: 7, childKeys: [], observedFirst: '1999-01-01T00:00:00Z', observedLast: '1999-01-02T00:00:00Z' },
  ];
  const points = spanPoints(spans, index, new Map([['hague', [4.3, 52.08]]]));
  assert.deepEqual([...points.get('home').gps.keys()].sort(), ['h1', 'h2'], 'the Paris photo is outside the home country');
  assert.deepEqual([...points.get('stay').gps.keys()].sort(), ['h1', 'h2'], 'the nested trip is not part of the home area');
  assert.deepEqual([...points.get('trip').gps.keys()], ['fr']);
  const withHome = spanPoints([...spans.map(span => span.key === 'stay' ? { ...span, homeRelationshipKey: 'rel' } : span),
    { key: 'rel', kind: 'home', childKeys: [], countries: ['NL'], observedFirst: '2020-01-01T00:00:00Z', observedLast: '2020-03-01T00:00:00Z' }], index, new Map());
  assert.deepEqual([...withHome.get('rel').gps.keys()].sort(), ['h1', 'h2'], 'a home relationship is its home stays, not its whole window');
  assert.deepEqual(points.get('old').pins, [{ coordinates: [4.3, 52.08], weight: 7 }], 'no GPS: the place pin, weighted by photos');
});

test('area: basis and counts', () => {
  const area = spanArea({ gps: new Map([['a', [2.35, 48.85]], ['b', [2.36, 48.86]]]), pins: [{ coordinates: [4.83, 45.76], weight: 6 }] });
  assert.equal(area.basis, 'mixed'); assert.equal(area.gpsCount, 2); assert.equal(area.pinCount, 6);
  assert.ok(distanceKm(area.center.coordinates, [4.83, 45.76]) < 1, 'six pinned photos outweigh two GPS photos');
  assert.equal(spanArea({ gps: new Map(), pins: [] }), null);
});

test('plan only updates existing spans and is idempotent', () => {
  const atlas = { spans: [{ _id: 's1', key: 'd1', kind: 'destination', countries: ['FR'], childKeys: [], photoCount: 1,
    observedFirst: '2020-01-01T00:00:00Z', observedLast: '2020-01-02T00:00:00Z' }], blocked: [], places: [] };
  const photos = [photo('a', '2020-01-01T01:00:00Z', [2.35, 48.85])];
  const first = buildAreaPlan(atlas, photos);
  assert.equal(first.writes.length, 1); assert.equal(first.writes[0]._id, 's1'); assert.equal(first.writes[0].area.basis, 'gps');
  atlas.spans[0].area = first.writes[0].area;
  assert.equal(buildAreaPlan(atlas, photos).writes.length, 0);
});

test('cleanup keeps an area only while the span evidence is unchanged', () => {
  const area = { center: { type: 'Point', coordinates: [1, 2] }, radiusKm: 3 };
  const old = { _id: 'k', observedFirst: new Date('2020-01-01'), observedLast: new Date('2020-01-02'), photoCount: 5, childKeys: ['a', 'b'], area, name: 'Old' };
  const same = { _id: 'k', observedFirst: new Date('2020-01-01'), observedLast: new Date('2020-01-02'), photoCount: 5, childKeys: ['b', 'a'], name: 'Renamed' };
  const grown = { ...same, photoCount: 6 };
  assert.equal(areaHash(carryAreas([same], [old])[0].area), areaHash(area));
  assert.equal(carryAreas([grown], [old])[0].area, undefined);
});
