// Synthetic fixtures only. No cache/Atlas reads and no pipeline execution on personal data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, makeResolver, locationKey } from '../timeline/locations.js';
import { adapt, combineSources } from '../timeline/evidence.js';
import { buildBatches, selectBatches, returnCandidates } from '../timeline/batches.js';
import { firstPass, loadPolicy, parseBatchOptions } from '../commands/timeline-batch.js';
const asOf=new Date('2026-11-07T00:00:00Z');
const entity=(key,name,country,xy,extra={})=>({list:'places',key,name,country,...(xy?{location:{type:'Point',coordinates:xy}}:{}),...extra});
const places=[
  entity('hague','Den Haag','NL',[4.3,52.07]),entity('delft','Delft','NL',[4.36,52.01]),
  entity('rotterdam','Rotterdam','NL',[4.48,51.92]),entity('amsterdam','Amsterdam','NL',[4.9,52.37]),
  entity('utrecht','Utrecht','NL',[5.12,52.09]),entity('luxembourg','Luxembourg','LU',[6.13,49.61]),
  entity('djibouti-city','Djibouti City','DJ',[43.15,11.59],{city:'Djibouti'}),
  entity('paris','Paris','FR',[2.35,48.85]),entity('new-york-city','New York, NY','US',[-74,40.7],{city:'New York'}),
];
const city=key=>({level:'city',place:{list:'places',key},name:places.find(p=>p.key===key).name,country:places.find(p=>p.key===key).country});
function observation(id,key,date,extra={}) {
  const time=Date.parse(date);
  return {id,source:'photos',sources:['photos'],start:time,end:time,time,date:date.slice(0,10),valid:true,
    precision:'second',location:key?city(key):null,photoId:id,excluded:[],...extra};
}
const sb=(id,time,key='hague',extra={})=>({sourceId:'shoebox:'+id,date:time,localDate:time.slice(0,10),takenAt:new Date(time),
  precision:'second',originalFilename:'same.jpg',width:4000,height:3000,exclusions:[],place:{list:'places',key},locationResolution:'reviewed-area-rollup',...extra});
const ap=(id,time,name='Den Haag',extra={})=>({uuid:id,date:time,takenAt:new Date(time),original_filename:'same.jpg',original_width:4000,original_height:3000,
  city:name,country:'NL',exclusionReasons:[],timelineEligible:true,...extra});

test('command requires explicit place input, rejects invalid windows and policy thresholds',()=>{
  assert.throws(()=>parseBatchOptions([]),/Choose/);
  assert.throws(()=>parseBatchOptions(['--places','x.json','--atlas-places']),/Choose/);
  assert.throws(()=>parseBatchOptions(['--places','x.json','--from','2026-02-30']),/Invalid/);
  assert.throws(()=>parseBatchOptions(['--places','x.json','--from','2026-02-01','--to','2026-02-01']),/exclusive/);
  assert.equal(parseBatchOptions(['--atlas-places','--gap-hours','48']).gapHours,48);
  assert.throws(()=>loadPolicy({maxGpsKm:0}),/positive/);
});
test('Delft rolls up while Rotterdam, Amsterdam and Utrecht remain distinct',()=>{
  const resolver=makeResolver(places);
  assert.equal(resolver.photos({city:'Delft',country:'NL'}).location.place.key,'hague');
  for(const key of ['rotterdam','amsterdam','utrecht'])assert.equal(resolver.photos({city:key,country:'NL'}).location.place.key,key);
  assert.equal(resolver.photos({city:'New York',country:'US'}).location.place.key,'new-york-city');
});
test('buildings resolve through their town ancestor; country-only evidence stays coarse',()=>{
  const resolver=makeResolver(places);
  const r=resolver.shoebox({sourcePlaceCategories:[{id:1,geographicPaths:[['Europe','Netherlands','Zuid Holland','Den Haag','Concert hall','Room']]}]});
  assert.equal(r.location.place.key,'hague');
  const coarse=resolver.shoebox({sourcePlaceCategories:[{id:2,geographicPaths:[['Europe','Luxembourg']]}]});
  assert.equal(coarse.location.level,'country');assert.equal(coarse.location.country,'LU');
});
test('a place that is its own city anchors suburbs naming that city, without catching state paths',()=>{
  const dc=entity('washington-dc','Washington, D.C.','US',[-77.04,38.9],{city:'Washington'});
  const sj=entity('san-jose','San Jose','US',[-121.89,37.34],{city:'San Jose, CA'});
  const resolver=makeResolver([...places,dc,sj,entity('bethesda','Bethesda','US',[-77.1,38.98],{city:'Washington'}),
    entity('sunnyvale','Sunnyvale','US',[-122.04,37.37],{city:'San Jose, CA'})]);
  assert.equal(resolver.photos({city:'Bethesda',country:'US'}).location.place.key,'washington-dc');
  assert.equal(resolver.photos({city:'Sunnyvale',country:'US'}).location.place.key,'san-jose');
  assert.equal(resolver.catalogIssues.length,0);
  const state=resolver.shoebox({sourcePlaceCategories:[{id:5,geographicPaths:[['North America','United States','Washington','Puget Sound']]}]});
  assert.equal(state.location.level,'country');
});
test('reviewed source mappings override a cached area assignment',()=>{
  const policy=loadPolicy({shoeboxMappings:[{id:1,location:{place:{list:'places',key:'rotterdam'}}}]});
  const resolver=makeResolver(places,policy);
  const resolved=resolver.shoebox({place:{list:'places',key:'hague'},locationResolution:'reviewed-area-rollup',
    sourcePlaceCategories:[{id:1,geographicPaths:[['Europe','Netherlands','Den Haag','Room']]}]});
  assert.equal(resolved.location.place.key,'rotterdam');
});
test('unknown canonical parents are reported instead of guessing a rollup',()=>{
  const resolver=makeResolver([...places,entity('village','Village','NL',null,{city:'Missing town'})]);
  assert.equal(resolver.photos({city:'Village',country:'NL'}).location,null);
  assert.equal(resolver.catalogIssues.length,1);
});
test('nearby ambiguity and contradictory named/GPS evidence are not forced into a town',()=>{
  const resolver=makeResolver([...places,entity('other','Other','NL',[4.481,51.92])]);
  assert.equal(resolver.photos({country:'NL',location:{type:'Point',coordinates:[4.48,51.92]}}).reason,'ambiguous-nearby-places');
  assert.equal(resolver.photos({city:'Amsterdam',country:'NL',location:{type:'Point',coordinates:[2.35,48.85]}}).reason,'named-place-coordinate-conflict');
});
test('500 concert photos create one batch; midnight/building source detail does not split it',()=>{
  const rows=Array.from({length:500},(_,i)=>observation(String(i),'hague',new Date(Date.parse('2009-01-01T23:58:00Z')+i*1000).toISOString()));
  const {batches}=buildBatches(rows,DEFAULT_POLICY);
  assert.equal(batches.length,1);assert.equal(batches[0].photoCount,500);
  assert.equal(batches[0].first,rows[0].start?new Date(rows[0].start).toISOString():null);
  assert.equal('photoIds' in batches[0],false);
  assert.equal(batches[0].lastPhotoId,'499');
});
test('day trips stay distinct in observations and produce review cues, not stay decisions',()=>{
  const rows=[];let hour=7;
  for(const key of ['hague','rotterdam','hague','amsterdam','hague','utrecht','hague']) {
    rows.push(observation(String(hour),key,`2009-06-01T${String(hour++).padStart(2,'0')}:00:00Z`));
  }
  const result=buildBatches(rows,DEFAULT_POLICY),returns=returnCandidates(result.batches,result.issues);
  const hague=returns.filter(r=>r.baseCandidate.place.key==='hague');
  assert.equal(hague.length,3);assert.ok(hague.every(r=>r.observationPattern==='same-day-return' && r.interruptsStay===null));
  assert.equal(result.batches.length,7);
});
test('Luxembourg leave-and-return across days does not turn every overnight into a universal rule',()=>{
  const rows=[observation('a','hague','2009-06-01T08:00:00Z'),observation('b','luxembourg','2009-06-01T17:00:00Z'),
    observation('c','luxembourg','2009-06-02T10:00:00Z'),observation('d','hague','2009-06-02T20:00:00Z')];
  const result=buildBatches(rows,DEFAULT_POLICY),r=returnCandidates(result.batches,result.issues)[0];
  assert.equal(result.batches.length,3);assert.equal(r.observationPattern,'return-across-calendar-days');
  assert.equal(r.overnightConfirmed,false);assert.equal(r.interruptsStay,null);
});
test('return-pattern features generalize when destinations are renamed',()=>{
  const rows=[observation('a','hague','2009-06-01T08:00:00Z'),observation('b','rotterdam','2009-06-01T12:00:00Z'),
    observation('c','amsterdam','2009-06-02T10:00:00Z'),observation('d','hague','2009-06-02T20:00:00Z')];
  const original=buildBatches(rows,DEFAULT_POLICY);
  const renamedRows=rows.map(row=>({...row,location:{...row.location,name:'Arbitrary '+row.location.name,
    place:{list:'places',key:'renamed-'+row.location.place.key}}}));
  const renamedPlaces=places.map(place=>({...place,key:'renamed-'+place.key}));
  const renamed=buildBatches(renamedRows,DEFAULT_POLICY);
  const a=returnCandidates(original.batches,original.issues,places)[0];
  const b=returnCandidates(renamed.batches,renamed.issues,renamedPlaces)[0];
  assert.equal(a.awayBatchCount,2);
  assert.deepEqual(a.features,b.features);
  assert.equal(a.observationPattern,b.observationPattern);
  assert.equal(a.interruptsStay,null);assert.equal(b.interruptsStay,null);
});
test('unlocated photos never split a batch; they are counted inside its window',()=>{
  const rows=[observation('a','hague','2009-06-01T08:00:00Z'),observation('unknown',null,'2009-06-01T09:00:00Z'),observation('b','hague','2009-06-01T10:00:00Z')];
  const result=buildBatches(rows,DEFAULT_POLICY);
  assert.equal(result.batches.length,1);assert.equal(result.issues.length,0);
  assert.equal(result.unlocatedCount,1);assert.equal(result.batches[0].unlocatedInWindow,1);assert.equal(result.batches[0].photoCount,2);
});
test('a day-dated photo joins the same-place batch that day; only a conflicting row is reported',()=>{
  const dayEnd=Date.parse('2009-06-03T00:00:00Z');
  const day=observation('day','hague','2009-06-02T00:00:00Z',{precision:'day',end:dayEnd});
  const timed=[observation('t1','hague','2009-06-02T09:00:00Z'),observation('u',null,'2009-06-02T10:00:00Z'),observation('t2','hague','2009-06-02T18:00:00Z')];
  const joined=buildBatches([day,...timed],DEFAULT_POLICY);
  assert.equal(joined.batches.length,1);assert.equal(joined.batches[0].photoCount,3);assert.equal(joined.batches[0].coarseDatedCount,1);
  assert.equal(joined.issues.length,0);
  const conflict=buildBatches([day,observation('other','rotterdam','2009-06-02T12:00:00Z')],DEFAULT_POLICY);
  assert.equal(conflict.batches.length,1);assert.equal(conflict.batches[0].location.place.key,'rotterdam');
  assert.equal(conflict.issues.length,1);assert.equal(conflict.issues[0].photoCount,1);
  assert.equal(conflict.issues[0].reason,'coarse-date-place-not-in-timed-evidence');
});
test('day-only dates form their own batch when they agree and an issue when they do not',()=>{
  const end=Date.parse('2009-06-03T00:00:00Z');
  const a=observation('a','hague','2009-06-02T00:00:00Z',{precision:'day',end});
  const b=observation('b','hague','2009-06-02T00:00:00Z',{precision:'day',end});
  const agree=buildBatches([a,b,observation('next','hague','2009-06-03T09:00:00Z')],DEFAULT_POLICY);
  assert.equal(agree.batches.length,1);assert.equal(agree.batches[0].photoCount,3);
  assert.equal(agree.batches[0].firstPrecision,'day');assert.equal(agree.batches[0].firstPhotoId,null);
  const disagree=buildBatches([a,{...b,location:city('rotterdam')}],DEFAULT_POLICY);
  assert.equal(disagree.batches.length,0);assert.equal(disagree.issues[0].reason,'overlapping-times-with-different-locations');
});
test('returns are bounded: visits weeks apart are not a return cue',()=>{
  const rows=[observation('a','hague','2009-06-01T08:00:00Z'),observation('b','paris','2009-06-05T08:00:00Z'),observation('c','hague','2009-08-01T08:00:00Z')];
  const result=buildBatches(rows,DEFAULT_POLICY);
  assert.equal(returnCandidates(result.batches,result.issues,places,DEFAULT_POLICY).length,0);
  assert.equal(returnCandidates(result.batches,result.issues,places,{maxReturnHours:24*90}).length,1);
});
test('a town sharing its country name resolves to the town',()=>{
  const resolver=makeResolver(places);
  const r=resolver.shoebox({sourcePlaceCategories:[{id:3,geographicPaths:[['Europe','Western Europe','Luxembourg','Luxembourg','Centre Européen']]}]});
  assert.equal(r.location.level,'city');assert.equal(r.location.place.key,'luxembourg');
  const d=resolver.shoebox({sourcePlaceCategories:[{id:4,geographicPaths:[['Africa','East Africa','Djibouti','Djibouti']]}]});
  assert.equal(d.location.place.key,'djibouti-city');
});
test('duplicates match across a whole-hour time zone difference, not an arbitrary one',()=>{
  const resolver=makeResolver(places);
  const s=adapt(sb('1','2009-01-01T12:00:00Z'),'shoebox',resolver,asOf);
  const p=adapt(ap('p','2009-01-01T18:00:01Z'),'photos',resolver,asOf);
  const result=combineSources([s],[p],DEFAULT_POLICY);
  assert.equal(result.matches.length,1);assert.equal(result.matches[0].offsetHours,6);
  assert.equal(result.observations[0].time,s.time);
  const off=adapt(ap('q','2009-01-01T18:20:00Z'),'photos',resolver,asOf);
  assert.equal(combineSources([s],[off],DEFAULT_POLICY).matches.length,0);
});
test('large inputs do not overflow the call stack',()=>{
  const resolver=makeResolver(places);
  const many=Array.from({length:200000},(_,i)=>({id:'p'+i,source:'photos',sources:['photos'],valid:true,excluded:[],start:i,end:i,time:i,date:'2009-01-01',precision:'second',location:null}));
  const result=combineSources([adapt(sb('1','2009-01-01T12:00:00Z'),'shoebox',resolver,asOf)],many,DEFAULT_POLICY);
  assert.equal(result.observations.length,200001);
  assert.equal(buildBatches(result.observations,DEFAULT_POLICY).unlocatedCount,200000);
});
test('whole-stream batching preserves boundary context, singleton points and deterministic output',()=>{
  const rows=[observation('a','hague','2009-06-01T08:00:00Z'),observation('b','hague','2009-06-02T10:00:00Z')];
  const a=buildBatches(rows,DEFAULT_POLICY).batches,b=buildBatches([...rows].reverse(),DEFAULT_POLICY).batches;
  assert.deepEqual(a,b);assert.equal(selectBatches(a,'2009-06-02','2009-06-03').length,1);
  assert.ok(a[0].first.startsWith('2009-06-01'));
  const singleton=buildBatches([rows[0]],DEFAULT_POLICY).batches;
  assert.equal(selectBatches(singleton,'2009-06-01','2009-06-02').length,1);
});
test('strong duplicate matching is one-to-one and preserves Shoebox location over patchy Photos geography',()=>{
  const resolver=makeResolver(places);
  const s=adapt(sb('1','2009-01-01T12:00:00Z'),'shoebox',resolver,asOf);
  const p=adapt(ap('p','2009-01-01T12:00:00Z','Rotterdam'),'photos',resolver,asOf);
  const result=combineSources([s],[p],DEFAULT_POLICY);
  assert.equal(result.matches.length,1);assert.equal(result.observations.length,1);
  assert.equal(result.observations[0].location.place.key,'hague');assert.equal(result.observations[0].photoId,'p');
  const weak={...p,time:p.time+1800000};
  const unresolved=combineSources([s],[weak],DEFAULT_POLICY);
  assert.equal(unresolved.matches.length,0);assert.equal(unresolved.candidates.length,1);
});
test('other-photographer exclusion follows a matched import; excluded downloads do not erase an own original',()=>{
  const resolver=makeResolver(places);
  const s=adapt(sb('1','2009-01-01T12:00:00Z','hague',{exclusions:['other-photographer']}),'shoebox',resolver,asOf);
  const p=adapt(ap('p','2009-01-01T12:00:00Z'),'photos',resolver,asOf);
  const result=combineSources([s],[p],DEFAULT_POLICY);
  assert.ok(result.observations[0].excluded.includes('other-photographer'));
  const own=adapt(sb('2','2009-01-01T12:00:00Z'),'shoebox',resolver,asOf);
  const download={...p,excluded:['browser-download']};
  assert.deepEqual(combineSources([own],[download],DEFAULT_POLICY).observations[0].excluded,[]);
});
test('full orchestration uses synthetic source rows only and produces no span/journey records',()=>{
  const result=firstPass({shoebox:[sb('1','2009-01-01T12:00:00Z')],photos:[ap('p','2009-01-01T12:00:00Z')],places,asOf});
  assert.equal(result.batches.length,1);assert.equal(result.batches[0].photoCount,1);
  assert.equal(result.summary.automaticMatches,1);assert.equal('spans' in result,false);assert.equal('journeys' in result,false);
});

test('reviewed authorship exclusions apply to both copies without excluding other visits', () => {
  const resolver = makeResolver(places);
  const s = adapt(sb('reviewed', '2009-01-01T12:00:00Z'), 'shoebox', resolver, asOf);
  const p = adapt(ap('copy', '2009-01-01T12:00:00Z'), 'photos', resolver, asOf);
  const own = adapt(ap('own', '2009-01-02T12:00:00Z'), 'photos', resolver, asOf);
  for (const entry of [{source:'shoebox', id:s.id}, {source:'photos', id:p.id}]) {
    const policy = loadPolicy({reviewedExclusions:[{...entry, reason:'Andrew identified another photographer'}]});
    const result = combineSources([s], [p, own], policy);
    assert.deepEqual(result.observations.find(o => o.id === s.id).excluded, ['reviewed-other-photographer']);
    assert.deepEqual(result.observations.find(o => o.id === own.id).excluded, []);
  }
  assert.throws(() => loadPolicy({reviewedExclusions:[{source:'photos',id:'copy'}]}), /requires/);
  assert.throws(() => combineSources([s], [p], loadPolicy({reviewedExclusions:[
    {source:'shoebox',id:'missing',reason:'Other photographer'},
  ]})), /missing/);
});

test('simultaneous different places never become arbitrary journeys or duplicate batch keys', () => {
  const rows = [observation('a','hague','2005-01-01T12:00:00Z'),
    observation('b','paris','2005-01-01T12:00:00Z'),
    observation('c','hague','2005-01-01T12:00:00Z'),
    observation('d','hague','2005-01-02T12:00:00Z')];
  const result = buildBatches(rows,DEFAULT_POLICY);
  assert.equal(result.batches.length,1);
  assert.equal(result.batches[0].photoCount,1);
  assert.equal(result.issues[0].photoCount,3);
  assert.equal(result.issues[0].reason,'simultaneous-locations-unordered');
  assert.equal(result.batches.reduce((n,b)=>n+b.photoCount,0)+result.issues.reduce((n,b)=>n+b.photoCount,0),rows.length);
  const coarse = observation('e','hague','2005-01-01T00:00:00Z',{
    precision:'day',end:Date.parse('2005-01-02T00:00:00Z')});
  const withCoarse = buildBatches([...rows,coarse],DEFAULT_POLICY);
  assert.equal(withCoarse.issues.reduce((n,b)=>n+b.photoCount,0),4);
  assert.equal(new Set(withCoarse.batches.map(b=>b.key)).size,withCoarse.batches.length);
});

test('received-media clues stay review signals and survive source matching without excluding own evidence', () => {
  const resolver = makeResolver(places);
  const s = adapt(sb('received-copy','2009-01-01T12:00:00Z'),'shoebox',resolver,asOf);
  const p = adapt(ap('message-copy','2009-01-01T12:00:00Z','Den Haag',{
    search_info:{source:'Messages'},syndicated:true,
  }),'photos',resolver,asOf);
  const combined = combineSources([s],[p],DEFAULT_POLICY);
  assert.deepEqual(combined.observations[0].excluded,[]);
  assert.deepEqual(combined.observations[0].reviewSignals,['messaging-app-origin','shared-with-you']);
  const built = buildBatches(combined.observations,DEFAULT_POLICY);
  assert.equal(built.batches[0].reviewSignals['messaging-app-origin'],1);
  assert.deepEqual(built.batches[0].lastReviewSignals,['messaging-app-origin','shared-with-you']);
});

test('airport location plus airborne metadata is a transit clue, not an authorship exclusion', () => {
  const resolver = makeResolver(places);
  const p = adapt(ap('airborne','2009-01-01T12:00:00Z','Den Haag',{
    place:{name:'Example Airport'},labels:['Wing','Aerial Photography'],
  }),'photos',resolver,asOf);
  assert.deepEqual(p.excluded,[]);
  assert.deepEqual(p.reviewSignals,['airport-location-with-airborne-labels']);
  const ground = adapt(ap('terminal','2009-01-01T12:00:00Z','Den Haag',{
    place:{name:'Example Airport'},labels:['Terminal'],
  }),'photos',resolver,asOf);
  assert.deepEqual(ground.reviewSignals,[]);
});

test('national Photos country hints match canonical places with subdivision codes',()=>{
  const resolver=makeResolver([...places,entity('island-city','Island City','ES-CN',[-15.4,28.1])]);
  const found=resolver.photos({city:'Island City',country:'ES',location:{type:'Point',coordinates:[-15.4,28.1]}});
  assert.equal(found.location.place.key,'island-city');assert.equal(found.location.country,'ES-CN');
});
