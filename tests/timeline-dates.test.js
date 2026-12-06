import test from 'node:test';
import assert from 'node:assert/strict';
import { bestDay, candidateVisits, proposeDate, proposePlaceDate, earliestDays } from '../timeline/dates.js';
import { readAnswers, report } from '../commands/timeline-dates.js';

const area = (coordinates, radiusKm, basis = 'gps') => ({ center: { type: 'Point', coordinates }, radiusKm, basis });
const budapest = [19.04, 47.5];
const spans = [
  { key: 't2005', kind: 'trip', name: 'Budapest', parentKey: null },
  { key: 'd2005a', kind: 'destination', name: 'Budapest', parentKey: 't2005', firstLocalDate: '2005-10-05', lastLocalDate: '2005-10-05', area: area(budapest, 0, 'place-pin') },
  { key: 'd2005b', kind: 'destination', name: 'Budapest', parentKey: 't2005', firstLocalDate: '2005-10-05', lastLocalDate: '2005-10-05', area: area(budapest, 0, 'place-pin') },
  { key: 't2024', kind: 'trip', name: 'Budapest', parentKey: null },
  { key: 'd2024', kind: 'destination', name: 'Budapest', parentKey: 't2024', firstLocalDate: '2024-11-17', lastLocalDate: '2024-11-23', area: area([19.05, 47.5], 6.9) },
  { key: 'szeged', kind: 'destination', name: 'Szeged', parentKey: 't2024', firstLocalDate: '2024-11-23', lastLocalDate: '2024-11-24', area: area([20.15, 46.25], 2) },
];
const gellert = [19.0525, 47.4839];

test('the visit day is the day with most photos close by, not the first photo nearby', () => {
  const days = [{ date: '2024-11-18', count: 1 }, { date: '2024-11-21', count: 116 }, { date: '2024-11-22', count: 2 }];
  assert.equal(bestDay(days, '2024-11-17', '2024-11-23').date, '2024-11-21');
  assert.equal(bestDay(days, '2005-01-01', '2005-12-31'), null);
  assert.equal(bestDay(days, '2024-11-17', '2024-11-23', 'first').date, '2024-11-18', 'hotels: the arrival day');
});

test('visits collapse per top-level trip; every destination reaches at least a city', () => {
  const visits = candidateVisits(gellert, spans);
  assert.deepEqual(visits.map(v => v.key), ['t2005', 't2024'], 'two Budapest trips; Szeged is too far');
  assert.equal(visits[0].destinations.length, 2, 'same-day duplicate rows stay one visit');
  const tokyo = [{ key: 't', kind: 'trip', name: 'Japan' }, { key: 'd', kind: 'destination', name: 'Tokyo', parentKey: 't', firstLocalDate: '2014-06-14', lastLocalDate: '2014-06-14', area: area([139.703, 35.688], 0) }];
  assert.equal(candidateVisits([139.615, 35.685], tokyo).length, 1, 'an onsen 8 km from a radius-0 Tokyo circle is still that visit');
  const france = [{ key: 'h', kind: 'stay', name: 'At home: France', activity: 'home' }, { key: 'p', kind: 'destination', name: 'Paris', parentKey: 'h', firstLocalDate: '2013-08-21', lastLocalDate: '2013-09-28', area: area([2.35, 48.86], 420) }];
  assert.equal(candidateVisits([7.5, 43.77], france).length, 0, 'a 420 km home window is not a visit to Menton');
});

test('several visits and no photos on the first: Andrew chooses (Rudas)', () => {
  const result = proposeDate(candidateVisits(gellert, spans), [{ date: '2024-11-18', count: 3 }, { date: '2024-11-22', count: 7 }]);
  assert.equal(result.status, 'review'); assert.equal(result.reason, 'several-visits'); assert.equal(result.latestPossible, '2024-11-22');
});

test('one visit is safe, using the photographed day when there is one (Anna Fürdő, Széchenyi-style)', () => {
  const result = proposeDate(candidateVisits([20.1496, 46.2559], spans), [{ date: '2024-11-23', count: 13 }]);
  assert.equal(result.status, 'safe'); assert.equal(result.date, '2024-11-23'); assert.equal(result.reason, 'single-visit-with-photos');
  const unseen = proposeDate(candidateVisits([20.1496, 46.2559], spans), []);
  assert.deepEqual([unseen.status, unseen.date], ['safe', '2024-11-23']);
  const inTown = proposeDate([{ from: '2024-09-12', to: '2024-09-18' }], [], [{ date: '2024-09-14', count: 30 }]);
  assert.deepEqual([inTown.date, inTown.reason], ['2024-09-14', 'single-visit-photos-in-town'], 'a week-long visit takes the day you were in town');
  assert.equal(proposeDate([{ from: '2013-10-30', to: '2014-01-30', activity: 'home' }], []).reason, 'home-area');
  assert.equal(proposeDate([{ from: '2023-10-03', to: '2023-10-04', activity: 'home' }], [{ date: '2023-10-03', count: 12 }]).status, 'safe', 'photos at the spot still date a home-area visit');
  const hotel = proposeDate([{ from: '2014-05-17', to: '2014-05-27' }], [], [{ date: '2014-05-21', count: 14 }], 'first');
  assert.deepEqual([hotel.date, hotel.reason], ['2014-05-17', 'single-visit'], 'hotels without room photos take the arrival day, not the busiest day in town');
});

test('the earliest visit having photos at the spot is safe; no visit and no photos is no evidence', () => {
  const withEarly = proposeDate([{ from: '2005-10-05', to: '2005-10-05' }, { from: '2024-11-17', to: '2024-11-23' }], [{ date: '2005-10-05', count: 4 }, { date: '2024-11-21', count: 100 }]);
  assert.deepEqual([withEarly.status, withEarly.date], ['safe', '2005-10-05']);
  assert.equal(proposeDate([], []).status, 'no-evidence');
  assert.deepEqual([proposeDate([], [{ date: '2019-01-01', count: 2 }]).status, proposeDate([], [{ date: '2019-01-01', count: 2 }]).latestPossible], ['review', '2019-01-01']);
});

test('answers must be real dates; the report never lists recorded dates as writes', () => {
  assert.deepEqual(readAnswers('{"rudas-furdo":"2005-10-05"}'), { 'rudas-furdo': '2005-10-05' });
  assert.throws(() => readAnswers('{"x":"2005-02-30"}')); assert.throws(() => readAnswers('[]'));
  const text = report('spas', [{ name: 'Gellért', existing: '2024-11-18', status: 'safe', date: '2024-11-21', reason: 'single-visit-with-photos', visits: [] },
    { name: 'Therme Wien', existing: '2023-05-01', status: 'safe', date: '2023-04-30', reason: 'single-visit', visits: [] },
    { name: 'Rudas', existing: null, status: 'review', reason: 'several-visits', latestPossible: '2024-11-22', visits: [] }]);
  assert.match(text, /Conflicts with a recorded date[\s\S]*Gellért/); assert.match(text, /Choose a visit[\s\S]*Rudas/); assert.doesNotMatch(text, /Will set/);
  assert.doesNotMatch(text, /Therme Wien/, 'a trip start date does not question a recorded date');
});

test('--trust-spot: many photos at the spot settle several visits on the earliest photographed day', () => {
  const visits = [{ from: '1998-06-26', to: '1998-06-27' }, { from: '2016-11-27', to: '2016-11-27' }, { from: '2019-04-17', to: '2019-04-19' }];
  const days = [{ date: '2016-11-27', count: 2 }, { date: '2019-04-17', count: 301 }];
  assert.equal(proposeDate(visits, days, [], 'first').status, 'review', 'off by default');
  assert.equal(proposeDate(visits, days, [], 'first', { trustSpot: true }).status, 'review', 'two photos on the earliest day could be walking past: ask');
  const trusted = proposeDate(visits, [{ date: '2016-11-27', count: 6 }, ...days.slice(1)], [], 'first', { trustSpot: true });
  assert.deepEqual([trusted.status, trusted.reason, trusted.date], ['safe', 'earliest-spot-photos', '2016-11-27']);
  assert.equal(proposeDate(visits, [{ date: '2019-04-17', count: 2 }], [], 'first', { trustSpot: true }).status, 'review', 'a couple of photos is not enough');
});

test('places: earliest day per radius needs two photos, and the walk stops once every radius is found', () => {
  const found = earliestDays([{ date: '2001-01-01', km: 8 }, { date: '2001-01-01', km: 9 }, { date: '2004-02-02', km: 0.4 },
    { date: '2005-05-05', km: 0.5 }, { date: '2005-05-05', km: 2 }, { date: '2006-01-01', km: 0.2 }, { date: '2006-01-01', km: 0.3 }]);
  assert.deepEqual([found[1].date, found[3].date, found[10].date], ['2006-01-01', '2005-05-05', '2001-01-01'], 'a single 2004 photo is not a visit');
});

test('places: the earliest strong evidence wins; 10 km alone only suggests a date', () => {
  const paris = proposePlaceDate({ batch: '1999-06-15', radius: { 1: { date: '2014-03-15' }, 3: { date: '2013-08-21' }, 10: { date: '2012-04-06' } } });
  assert.deepEqual([paris.status, paris.date, paris.reason, paris.earlierNearby], ['safe', '1999-06-15', 'resolved-batch', null]);
  assert.deepEqual([proposePlaceDate({ manual: '2007-01-06' }).date, proposePlaceDate({ manual: '2007-01-06' }).reason], ['2007-01-06', 'manual-visit'], 'Sarajevo');
  const irigny = proposePlaceDate({ radius: { 1: { date: '2022-11-06' }, 10: { date: '2015-08-27' } } });
  assert.deepEqual([irigny.date, irigny.earlierNearby], ['2022-11-06', '2015-08-27'], 'flag much earlier photos nearby');
  const rijswijk = proposePlaceDate({ radius: { 10: { date: '2015-05-10' } } });
  assert.deepEqual([rijswijk.status, rijswijk.latestPossible], ['review', '2015-05-10']);
  assert.equal(proposePlaceDate({}).status, 'no-evidence');
});
