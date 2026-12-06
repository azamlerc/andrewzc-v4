import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHierarchy, parseCategoryDate, resolveDate, extractCandidates, extractAll } from './import-shoebox.js';
const row = (id, name, parent, original = null, categoryId = `c${id}`) => ({ id, name, parent, original, categoryId });
function fixture() { return [
  row(1, 'Categories', null), row(2, 'Places', 1, null, '0000000003'),
  row(3, 'Dates', 1, null, '0000000005'), row(4, 'People', 1), row(5, 'Photographers', 4),
  row(6, 'Klára', 5), row(7, 'Composed', 4), row(8, 'by Composer', 7),
  row(9, 'Our Cities', 2), row(10, 'Den Haag', 9), row(11, 'Building', 10),
  row(12, 'Europe', 2), row(13, 'Netherlands', 12), row(14, 'Den Haag', 13, 10),
  row(15, 'Our Homes', 2), row(16, 'Home alias', 15, 11), row(17, 'Delft', 13),
  row(18, 'European Union', 12), row(20, '2005', 3), row(21, '10', 20),
  row(22, '23', 21), row(23, '24', 21), row(24, 'London', 9),
  row(25, 'England', 12), row(26, 'London', 25, 24), row(27, 'London house', 24),
  row(28, 'London home alias', 15, 27),
]; }
const cocoa = iso => Date.parse(iso) / 1000 - 978307200;
test('canonical ancestry includes reverse geographic aliases and building aliases', () => {
  const h = makeHierarchy(fixture());
  assert.equal(h.canonical(16), 11);
  assert.ok(h.ancestors(16).has(10));
  assert.ok(h.ancestors(11).has(13));
});
test('a real house elsewhere remains conflicting even if it also has an Our Homes alias', () => {
  const { records } = extractCandidates(fixture(), [{ id: 1, creationSeconds: null }],
    [{ photo: 1, category: 11 }, { photo: 1, category: 28 }, { photo: 1, category: 22 }]);
  assert.deepEqual(records[0].exclusions, ['conflicting-geographic-tags']);
  assert.ok(records[0].conflictingPlaceCategories.some(category => category.id === 27));
});
test('cycles in aliases and ancestry fail instead of hanging', () => {
  assert.throws(() => makeHierarchy([row(1,'a',null,2),row(2,'b',null,1)]), /cycle/);
  assert.throws(() => makeHierarchy([row(1,'a',2),row(2,'b',1)]), /cycle/);
});
test('calendar validity and coarse date precision are preserved', () => {
  assert.equal(parseCategoryDate(['2005','02','29']), null);
  assert.equal(parseCategoryDate(['2004','02','29']).precision, 'day');
  assert.equal(parseCategoryDate(['2005']).precision, 'year');
  assert.equal(parseCategoryDate(['2005','10']).precision, 'month');
});
test('matching creation time can order a day, mismatches and midnight remain day-only', () => {
  const h = makeHierarchy(fixture());
  assert.equal(resolveDate([22], cocoa('2005-10-23T12:00:00Z'), h, 3).precision, 'second');
  const mismatch = resolveDate([22], cocoa('2005-10-24T12:00:00Z'), h, 3);
  assert.equal(mismatch.precision, 'day');
  assert.equal(mismatch.takenAt, null);
  assert.equal(mismatch.localDate, '2005-10-23');
  assert.equal(resolveDate([22], cocoa('2005-10-22T22:00:00Z'), h, 3).dateIssue, 'midnight-day-only');
});
test('redundant parent dates do not conflict; two distinct days do', () => {
  const h = makeHierarchy(fixture());
  assert.equal(resolveDate([20,21,22], null, h, 3).precision, 'day');
  assert.equal(resolveDate([22,23], null, h, 3).dateIssue, 'conflicting-date-categories');
});
test('one photo per ID; compose tags and EU are kept, other photographers excluded', () => {
  const photos = [1,2,3].map(id => ({id,filename:`${id}.jpg`,creationSeconds:cocoa('2005-10-23T12:00:00Z')}));
  const links = [1,2,3].flatMap(photo => [{photo,category:16},{photo,category:22}]);
  links.push({photo:1,category:8},{photo:1,category:18},{photo:1,category:16},{photo:2,category:6},{photo:3,category:17});
  const {records} = extractCandidates(fixture(),photos,links);
  assert.equal(records.length,3);
  assert.equal(records[0].eligible,true);
  assert.deepEqual(records[0].place,{list:'places',key:'hague'});
  assert.deepEqual(records[1].exclusions,['other-photographer']);
  assert.deepEqual(records[2].exclusions,[]);
  assert.deepEqual(records[2].place,{list:'places',key:'hague'});
});

test('full extraction retains unplaced/undated photos and country-only geography without inventing a town', () => {
  const categories = [...fixture(), row(30, 'Norway', 12)];
  const { records } = extractAll(categories, [{id:1},{id:2},{id:3}], [
    {photo:1,category:30},{photo:1,category:22},
    {photo:2,category:17},{photo:2,category:22},
  ]);
  assert.equal(records.length,3);
  assert.equal(records[0].eligible,true);
  assert.equal(records[0].batchReady,false);
  assert.equal(records[0].place,null);
  assert.deepEqual(records[0].sourcePlaceCategories[0].geographicPaths,[['Europe','Norway']]);
  assert.equal(records[1].batchReady,true);
  assert.deepEqual(records[1].place,{list:'places',key:'hague'});
  assert.equal(records[2].eligible,false);
  assert.ok(records[2].exclusions.includes('missing-geographic-tag'));
  assert.ok(records[2].exclusions.includes('missing-numeric-date-category'));
});
test('an original outside geography inherits the geographic path of its reverse alias', () => {
  const { records } = extractAll(fixture(), [{id:1}], [{photo:1,category:27},{photo:1,category:22}]);
  assert.deepEqual(records[0].sourcePlaceCategories[0].geographicPaths,[['Europe','England','London','London house']]);
  assert.equal(records[0].eligible,true);
  assert.equal(records[0].place,null);
});
test('a thematic tag alone is not geographic evidence', () => {
  const { records } = extractAll(fixture(), [{id:1}], [{photo:1,category:18},{photo:1,category:22}]);
  assert.equal(records[0].eligible,false);
  assert.ok(records[0].exclusions.includes('missing-geographic-tag'));
});
