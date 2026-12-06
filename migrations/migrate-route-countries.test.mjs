import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planMigration, endpointReferences} from './migrate-route-countries.mjs';
const point = (key, country) => ({list: 'points', key, country});
const route = (stops, extra = {}) => ({_id: 'r1', key: 'r1', stops, ...extra});
test('domestic routes use a scalar and remove countries', () => {
  const r = route([point('a', 'ES'), point('b', 'ES')], {countries: ['ES']});
  assert.deepEqual(planMigration([r], r.stops).changes[0].update, {$set: {country: 'ES'}, $unset: {countries: ''}});
});
test('international endpoints deduplicate codes in travel order and remove country', () => {
  const stops = [point('a', 'ES'), {list: 'waypoints', key: 'missing'}, point('b', 'BE')];
  assert.deepEqual(endpointReferences([route(stops)]), [{list: 'points', key: 'a'}, {list: 'points', key: 'b'}]);
  assert.deepEqual(planMigration([route(stops)], [stops[0], stops[2]]).changes[0].update,
    {$set: {countries: ['ES', 'BE']}, $unset: {country: ''}});
});
test('entity subnational codes are preserved', () => {
  const stops = [point('a', 'ES-CN'), point('b', 'ES-CN')];
  assert.equal(planMigration([route(stops)], stops).changes[0].update.$set.country, 'ES-CN');
});
test('null countries falls back to country', () => {
  const stops = [point('a', 'ES-CN'), {...point('b', 'ES-CN'), countries: null}];
  assert.equal(planMigration([route(stops)], stops).changes[0].update.$set.country, 'ES-CN');
});
test('inline endpoints work when coded, otherwise skip rather than guess', () => {
  const r = route([{country: 'FR'}, {country: 'SA'}]);
  assert.deepEqual(planMigration([r], []).changes[0].update.$set.countries, ['FR', 'SA']);
  assert.equal(planMigration([route([{location: {}}, {country: 'SA'}])], []).skipped.length, 1);
});
test('missing and ambiguous references skip the whole route', () => {
  const stops = [point('a', 'ES'), point('b', 'BE')];
  assert.equal(planMigration([route(stops)], [stops[0]]).skipped.length, 1);
  assert.equal(planMigration([route(stops)], [...stops, stops[0]]).skipped.length, 1);
});
test('Milan exception retains intermediate Switzerland and Germany', () => {
  const r = route([], {key: 'bruxelles-midi-milano-porta-garibaldi'});
  assert.deepEqual(planMigration([r], []).changes[0].update.$set.countries, ['IT', 'CH', 'DE', 'BE']);
});
test('reruns are idempotent and entity country arrays are supported', () => {
  const stops = [{list: 'points', key: 'a', countries: ['FR', 'DE']}, point('b', 'DE')];
  assert.equal(planMigration([route(stops, {countries: ['FR', 'DE']})], stops).unchanged, 1);
});
