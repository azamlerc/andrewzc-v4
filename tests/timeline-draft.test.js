import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draftStays, movementReview, countryRuns, SPAN_POLICY } from '../timeline/spans.js';
import { parseDraftOptions, run } from '../commands/timeline-draft.js';

const cities = [
  ['base', 'Base', 'NL', [4.3, 52.1]], ['local', 'Nearby', 'NL', [4.9, 52.4]],
  ['italy', 'Italy stop', 'IT', [11.3, 44.5]], ['paris', 'France stop', 'FR', [2.3, 48.9]],
  ['lille', 'Lille', 'FR', [3.1, 50.6]], ['sweden', 'Sweden stop', 'SE', [18, 59]],
  ['dakar', 'Dakar', 'SN', [-17.4, 14.7]], ['senegal', 'Senegal stop', 'SN', [-16.5, 16]],
  ['brussels', 'Brussels', 'BE', [4.35, 50.85]], ['mons', 'Mons', 'BE', [3.95, 50.45]],
  ['london', 'London', 'GB', [-0.1, 51.5]], ['la', 'Los Angeles', 'US', [-118.2, 34]],
].map(([key, name, country, coordinates]) => ({ key, name, country, location: { type: 'Point', coordinates } }));
const city = key => {
  const entity = cities.find(city => city.key === key);
  return { level: 'city', place: { list: 'places', key }, name: entity.name, country: entity.country };
};
const batch = (key, first, last = first, extra = {}) => ({
  key: `${key}:${first}`, location: city(key), first, last,
  firstLocalDate: first.slice(0, 10), lastLocalDate: last.slice(0, 10),
  firstPrecision: 'second', lastPrecision: 'second', photoCount: 1, ...extra,
});
const dated = (key, start, end = start) => batch(key, `${start}T12:00:00Z`, `${end}T12:00:00Z`);
const draft = batches => draftStays({ batches, places: cities, baseKey: 'base' });

test('accepted Den Haag pattern splits around international trips and retains a domestic day trip', () => {
  const rows = [dated('base', '2005-04-01', '2005-04-22'), dated('italy', '2005-04-23', '2005-04-25'),
    batch('base', '2005-04-26T06:00:00Z'), batch('local', '2005-04-26T10:00:00Z'),
    batch('base', '2005-04-26T18:00:00Z', '2005-05-03T18:00:00Z'),
    dated('paris', '2005-05-04', '2005-05-08'), dated('base', '2005-05-09', '2005-06-16')];
  const result = draft(rows);
  assert.equal(result.spans.length, 3);
  assert.equal(result.spans[1].firstLocalDate, '2005-04-26');
  assert.equal(result.spans[1].lastLocalDate, '2005-05-03');
  assert.equal(result.spans[1].internalGaps[0].classification, 'same-day-domestic-return');
  assert.equal(result.gaps.filter(gap => gap.split).length, 2);
  assert.equal(result.spans[1].containsAwayObservations, true);
  assert.equal(result.spans[1].start, undefined); // No fabricated arrival timestamp.
});

test('same pattern works for Brussels and Mons regardless of names and counts', () => {
  const rows = [batch('brussels', '2026-10-15T12:00:00Z', '2026-10-18T08:00:00Z'),
    batch('mons', '2026-10-18T10:00:00Z', '2026-10-18T16:00:00Z', { photoCount: 7000 }),
    batch('brussels', '2026-10-18T19:00:00Z', '2026-10-20T10:00:00Z')];
  const result = draftStays({ batches: rows, places: cities, baseKey: 'brussels' });
  assert.equal(result.spans.length, 1);
  assert.equal(result.spans[0].needsReview, false);
  assert.equal(result.gaps[0].classification, 'same-day-domestic-return');
});

test('Dakar domestic road trip can overlap the longer stay, with continuity left for review', () => {
  const result = draftStays({ places: cities, baseKey: 'dakar', batches: [
    dated('dakar', '2020-11-28', '2021-01-31'), dated('senegal', '2021-01-31', '2021-02-07'),
    dated('dakar', '2021-02-08', '2021-02-13'),
  ] });
  assert.equal(result.spans.length, 1);
  assert.equal(result.gaps[0].classification, 'multi-day-domestic-excursion');
  assert.equal(result.spans[0].needsReview, true);
});

test('Lille overnight need not split the stay but a week in Sweden does', () => {
  const result = draft([dated('base', '2026-01-01', '2026-01-03'), dated('lille', '2026-01-04', '2026-01-05'),
    dated('base', '2026-01-06', '2026-01-10'), dated('sweden', '2026-01-11', '2026-01-17'),
    dated('base', '2026-01-18', '2026-01-20')]);
  assert.equal(result.spans.length, 2);
  assert.equal(result.gaps[0].classification, 'short-international-visit');
  assert.equal(result.gaps[0].split, false);
  assert.equal(result.gaps[1].classification, 'multi-day-international-absence');
});

test('compatible coarse evidence and subdivision country codes do not manufacture departures', () => {
  const rows = [dated('base', '2026-01-01'), dated('local', '2026-01-02'), dated('base', '2026-01-03')];
  rows[0].location.country = rows[2].location.country = 'ES';
  rows[1].location = { level: 'region', name: 'Canary Islands', country: 'ES-CN' };
  const result = draft(rows);
  assert.equal(result.spans.length, 1);
  assert.equal(result.gaps[0].classification, 'compatible-base-evidence');
  assert.equal(result.spans[0].containsAwayObservations, true);
});

test('distant fragments flag review without being discarded or deciding a stay interruption', () => {
  const rows = [batch('base', '2005-04-01T12:00:00Z', '2005-04-03T12:00:00Z'),
    dated('la', '2005-04-05'), batch('london', '2005-04-07T18:06:00Z'),
    batch('base', '2005-04-07T18:49:00Z', '2005-04-22T12:00:00Z')];
  const result = draft(rows);
  assert.equal(result.spans.length, 1);
  assert.equal(result.gaps[0].classification, 'conflicting-evidence');
  assert.equal(result.spans[0].needsReview, true);
  assert.ok(result.movements.some(issue => issue.reason === 'tight-distant-city-transition'));
  assert.equal(rows.length, 4);
});

test('long evidence gaps separate proposals without asserting absence, including conflicted gaps', () => {
  const result = draft([dated('base', '2020-01-01'), dated('base', '2021-01-01')]);
  assert.equal(result.spans.length, 2);
  assert.equal(result.gaps[0].classification, 'long-evidence-gap');
  assert.equal(result.gaps[0].observedAwayFirst, null);
  const conflicted = draftStays({ places: cities, baseKey: 'base',
    batches: [dated('base', '2020-01-01'), dated('base', '2021-01-01')],
    barriers: [{start:'2020-05-01T00:00:00Z',end:'2020-05-02T00:00:00Z'}] });
  assert.equal(conflicted.spans.length, 2);
  assert.equal(conflicted.gaps[0].classification, 'conflicting-evidence');
});

test('country aggregation preserves a Moldova interruption and treats date spreads as evidence only', () => {
  const rows = [dated('base', '2003-06-09', '2003-06-21'), dated('local', '2003-06-21'),
    dated('paris', '2003-06-22', '2003-06-25'), dated('base', '2003-06-26', '2003-06-28')];
  rows[0].location.country = rows[1].location.country = rows[3].location.country = 'RO';
  rows[0].location = {level:'country',name:'Romania',country:'RO'};
  rows[2].location = {level:'country',name:'Moldova',country:'MD'};
  const runs = countryRuns(rows);
  assert.deepEqual(runs.map(run => run.country), ['RO','MD','RO']);
  assert.equal(runs[0].observedDateSpreadDays, 13);
  assert.equal(runs[0].daysSpent, undefined);
});

test('drafting is deterministic, does not mutate input, and respects coarse chronology barriers', () => {
  const rows = [dated('base', '2026-01-01'), dated('local', '2026-01-02'), dated('base', '2026-01-03')];
  const copy = structuredClone(rows);
  assert.deepEqual(draft(rows), draft([...rows].reverse()));
  assert.deepEqual(rows, copy);
  const result = draftStays({places:cities,baseKey:'base',batches:rows,
    barriers:[{start:'2026-01-02T00:00:00Z',end:'2026-01-03T00:00:00Z'}]});
  assert.equal(result.gaps[0].classification, 'conflicting-evidence');
  assert.throws(() => draftStays({places:cities,baseKey:'missing',batches:rows}), /No base/);
  const coarse = [dated('base', '2026-01-01'), dated('la', '2026-01-01')];
  coarse[1].firstPrecision = 'day';
  assert.equal(movementReview(coarse, cities, SPAN_POLICY).length, 0);
});

test('CLI rejects missing input and impossible dates', () => {
  assert.throws(() => parseDraftOptions([]), /Choose/);
  assert.throws(() => parseDraftOptions(['--input','x','--base','base','--from','2026-02-30']), /Invalid/);
  assert.throws(() => parseDraftOptions(['--input','x','--base','base','--from','2026-02-03','--to','2026-02-02']), /exclusive/);
});

test('local CLI stages complete output and preserves full stay context through date selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'timeline-draft-'));
  try {
    const write = (name, value) => writeFile(join(root,name),JSON.stringify(value));
    const rows = [dated('base', '2026-01-01', '2026-01-10'), dated('local', '2026-01-11'),
      dated('base', '2026-01-12', '2026-01-20')];
    await write('manifest.json',{complete:true,from:null,to:null});
    await writeFile(join(root,'batches.ndjson'), rows.map(row=>JSON.stringify(row)).join('\n'));
    await write('places.snapshot.json',cities);
    await write('issues.json',[]);
    const result = await run(['--input',root,'--base','base','--from','2026-01-05','--to','2026-01-06','--out',join(root,'out')]);
    const spans = JSON.parse(await readFile(join(result.output,'stays.json'),'utf8'));
    assert.equal(spans[0].firstLocalDate,'2026-01-01');
    assert.equal(spans[0].lastLocalDate,'2026-01-20');
    const manifest = JSON.parse(await readFile(join(result.output,'manifest.json'),'utf8'));
    assert.equal(manifest.databaseWrites,false);
    assert.equal(manifest.complete,true);
    await write('manifest.json',{complete:true,from:'2026-01-01',to:'2026-02-01'});
    await assert.rejects(run(['--input',root,'--base','base']), /unwindowed/);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test('movement review distinguishes received photos from possible retained airport fixes', () => {
  const before = batch('base','2026-01-01T12:00:00Z');
  const after = batch('la','2026-01-01T12:30:00Z');
  after.firstReviewSignals = ['messaging-app-origin'];
  assert.equal(movementReview([before,after],cities)[0].reason,'received-media-location-conflict');
  delete after.firstReviewSignals;
  before.lastReviewSignals = ['airport-location-with-airborne-labels'];
  assert.equal(movementReview([before,after],cities)[0].reason,'possible-retained-airport-location');
});

test('reviewed boundaries are reused, and extending drafts become conflicts instead of duplicates', async () => {
  const {constrainReviewedStays}=await import('../timeline/spans.js');
  const reviewed={key:'reviewed-stay',kind:'stay',reviewStatus:'reviewed',place:{key:'base'},
    observedFirst:'2005-05-09T12:00:00Z',observedLast:'2005-06-16T12:00:00Z',reason:'Andrew agreed continuity'};
  const proposal={...reviewed,key:'draft-stay',reviewStatus:'draft',observedLast:'2005-07-01T12:00:00Z'};
  const result=constrainReviewedStays([proposal],[reviewed]);
  assert.deepEqual(result.spans,[reviewed]);
  assert.equal(result.conflicts.length,1);
  assert.equal(result.conflicts[0].proposal.key,'draft-stay');
  const same=constrainReviewedStays([{...reviewed,key:'other-key',reviewStatus:'draft'}],[reviewed]);
  assert.deepEqual(same.spans,[reviewed]);
  assert.equal(same.conflicts.length,0);
  assert.equal(parseDraftOptions(['--atlas','--base','base']).atlas,true);
  assert.throws(()=>parseDraftOptions(['--atlas','--input','x','--base','base']),/OR/);
});

test('materialized reviewed spans and their original decisions do not create duplicate stays',async()=>{
  const {constrainReviewedStays}=await import('../timeline/spans.js');
  const span={key:'materialized',kind:'stay',reviewStatus:'reviewed',place:{key:'base'},observedFirst:'2026-01-01T00:00:00Z',observedLast:'2026-01-10T00:00:00Z'};
  const result=constrainReviewedStays([{...span,key:'draft',reviewStatus:'draft'}],[span,{...span,key:'original-decision'}]);
  assert.equal(result.spans.length,1);assert.equal(result.spans[0].key,'materialized');
});
