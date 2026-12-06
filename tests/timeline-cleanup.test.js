import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanNoise, destinationVisits, buildHierarchy, compressDestinationAlternation, mergeConsecutiveInnerSpans } from '../timeline/cleanup.js';
import { businessEvidenceFromPhotos, buildCleanupPlan } from '../commands/timeline-cleanup.js';

const placeRows = [
  ['brussels','Brussels','BE'],['mons','Mons','BE'],['new-york-city','New York','US'],
  ['hague','Den Haag','NL'],['amsterdam','Amsterdam','NL'],['bologna','Bologna','IT'],
  ['paris','Paris','FR'],['dakar','Dakar','SN'],['saint-louis','Saint Louis','SN'],
  ['valletta','Valletta','MT'],['tirana','Tirana','AL'],['pristina','Pristina','XK'],['milan','Milan','IT'],
  ['delhi','Delhi','IN'],['tel-aviv','Tel Aviv','IL'],['southampton','Southampton','US'],
];
const places = placeRows.map(([key,name,country])=>({list:'places',key,name,country,location:{type:'Point',coordinates:[0,0]}}));
const homes = ['brussels','new-york-city','hague','dakar'].map(key=>{
  const p=places.find(p=>p.key===key);return{...p,list:'homes',key:key==='new-york-city'?'new-york':key,city:p.name};
});
function batch(key, from, to=from, photoCount=100, extra={}) {
  const p=places.find(p=>p.key===key);
  return { _id:`${key}:${from}`,key:`${key}:${from}`,first:from,last:to,firstLocalDate:from.slice(0,10),lastLocalDate:to.slice(0,10),
    firstPrecision:'second',lastPrecision:'second',photoCount,location:{level:'city',place:{list:'places',key},name:p.name,country:p.country},sources:['photos'],...extra };
}
const row=(key,from,to=from,n=100,extra={})=>batch(key,`${from}T12:00:00Z`,`${to}T12:00:00Z`,n,extra);

test('dense A / sparse B / dense A is removed, merged and fully accounted, while dense excursions remain',()=>{
  const input=[row('brussels','2026-10-15','2026-10-17',100),row('paris','2026-10-18','2026-10-18',3),row('brussels','2026-10-19','2026-10-20',100)];
  const result=cleanNoise(input);
  assert.equal(result.batches.length,1);assert.equal(result.noise.length,1);assert.equal(result.batches[0].photoCount,200);
  assert.equal(input[0].last,'2026-10-17T12:00:00Z');
  input[1].photoCount=222;
  assert.equal(cleanNoise(input).noise.length,0);
});

test('noise decisions respect protected observations, long gaps, meaningful counts and coarse evidence',()=>{
  const a=row('brussels','2026-10-01','2026-10-02'),b=row('paris','2026-10-03','2026-10-03',2),c=row('brussels','2026-10-04');
  assert.equal(cleanNoise([a,{...b,reviewStatus:'reviewed'},c]).noise.length,0);
  assert.equal(cleanNoise([a,b,row('brussels','2026-11-01')]).noise.length,0);
  const coarse={...b,key:'coarse',_id:'coarse',location:{level:'region',country:'BE',name:'Belgium region'},photoCount:30};
  const result=cleanNoise([a,coarse,b,c]);
  assert.equal(result.noise.length,1);assert.ok(result.batches.some(r=>r.key==='coarse'));
  assert.equal(destinationVisits(result.batches).length,3);
});

test('cleanup reaches a stable fixed point and keeps source counts out of photo identifier arrays',()=>{
  const result=cleanNoise([row('brussels','2026-10-01'),row('paris','2026-10-02','2026-10-02',2),row('brussels','2026-10-03'),row('brussels','2026-10-04')]);
  const again=cleanNoise(result.batches);
  assert.deepEqual(again.batches,result.batches);assert.equal(again.actions.length,0);
  assert.equal(result.batches[0].photoIds,undefined);
});

test('home stay contains the genuine Mons day trip and retains the destination underneath it',()=>{
  const result=buildHierarchy([
    batch('brussels','2026-10-15T12:00:00Z','2026-10-18T08:00:00Z'),
    batch('mons','2026-10-18T10:00:00Z','2026-10-18T16:00:00Z',222),
    batch('brussels','2026-10-18T19:00:00Z','2026-10-20T10:00:00Z'),
  ],{places,homes});
  const top=result.spans.filter(s=>s.level==='top');assert.equal(top.length,1);assert.equal(top[0].activity,'home');
  const trip=result.spans.find(s=>s.kind==='trip');assert.equal(trip.tripType,'day-trip');assert.equal(trip.parentKey,top[0].key);
  assert.equal(result.spans.find(s=>s.name==='Mons').parentKey,trip.key);
});

test('international country-only observations extend a real trip instead of disappearing into a city stay',()=>{
  const input=[row('brussels','2026-04-01','2026-04-22'),row('bologna','2026-04-23'),
    row('bologna','2026-04-24','2026-04-25',30,{key:'country',location:{level:'country',country:'IT',name:'Italy'}}),row('brussels','2026-04-26','2026-05-03')];
  const r=buildHierarchy(input,{places,homes});
  assert.equal(r.spans.filter(s=>s.kind==='stay').length,2);
  const trip=r.spans.find(s=>s.kind==='trip');assert.equal(trip.lastLocalDate,'2026-04-25');assert.equal(trip.tripType,'longer-trip');
});

test('a few photos between two homes become a transition rather than a vacation',()=>{
  const r=buildHierarchy([row('brussels','2026-10-01','2026-10-02'),row('paris','2026-10-03','2026-10-03',3),row('new-york-city','2026-10-04','2026-10-10')],{places,homes});
  const transition=r.spans.find(s=>s.kind==='transit');assert.ok(transition);assert.equal(transition.purpose,'unknown');assert.equal(transition.tripType,null);
});

test('Evropa Jugore retains four destination countries under a named continuous parent trip',()=>{
  const rows=[row('brussels','2026-09-20','2026-09-29'),row('valletta','2026-10-01','2026-10-02'),row('tirana','2026-10-03','2026-10-07'),
    row('pristina','2026-10-07','2026-10-08'),row('milan','2026-10-09','2026-10-14'),row('brussels','2026-10-15','2026-10-20')];
  const r=buildHierarchy(rows,{places,homes,tripPages:[{key:'evropa-jugore',name:'Evropa Jugore',include:{countries:['mt'],cities:['tirana','pristina','milan']}}]});
  const trip=r.spans.find(s=>s.tripPage?.key==='evropa-jugore');assert.equal(trip.level,'top');assert.deepEqual(trip.coreCountries,['MT','AL','XK','IT']);assert.equal(trip.childKeys.length,4);
  const keys=new Set(r.spans.map(s=>s.key));for(const s of r.spans)for(const key of s.childKeys)assert.ok(keys.has(key));
});

test('business purposes apply to India/Israel and source-confirmed UK Southampton, not the US namesake',()=>{
  const evidence=businessEvidenceFromPhotos([
    {uuid:'uk',date:'2026-10-05T12:00:00Z',localDate:'2026-10-05',city:'Southampton',country:'GB',timelineEligible:true},
    {uuid:'us',date:'2026-10-05T12:00:00Z',localDate:'2026-10-05',city:'Southampton',country:'US',timelineEligible:true},
  ]);assert.equal(evidence.length,1);
  const uk=row('paris','2026-10-04','2026-10-06',100,{key:'uk',location:{level:'country',country:'GB',name:'United Kingdom'}});
  const r=buildHierarchy([uk,row('delhi','2026-10-08'),row('tel-aviv','2026-10-10'),row('southampton','2026-10-12')],{places,homes,businessEvidence:evidence});
  assert.equal(r.spans.find(s=>s.location?.place?.key==='delhi').purpose,'business');
  assert.equal(r.spans.find(s=>s.location?.place?.key==='tel-aviv').purpose,'business');
  assert.equal(r.spans.find(s=>s.location?.place?.key==='southampton').purpose,'unknown');
  assert.equal(r.spans.find(s=>s.location?.name==='Southampton'&&s.location.country==='GB').purpose,'business');
});

test('reviewed continuity blocks crossing a known boundary and is not silently replaced',()=>{
  const input=[row('brussels','2026-04-01','2026-04-03'),row('paris','2026-04-04','2026-04-04',50),row('brussels','2026-04-06','2026-04-10')];
  const r=buildHierarchy(input,{places,homes,metadata:[{_id:'review',kind:'stay-continuity',reviewStatus:'reviewed',place:{key:'brussels'},observedFirst:input[0].first,observedLast:input[0].last}]});
  assert.equal(r.spans.filter(s=>s.kind==='stay').length,2);assert.equal(r.spans.find(s=>s.kind==='stay').reviewStatus,'reviewed');
});

test('an applied cleanup plan is stable on rerun and protects reviewed spans',()=>{
  const source={state:{activeGeneration:'g'},batches:[row('brussels','2026-10-01'),row('paris','2026-10-02','2026-10-02',2),row('brussels','2026-10-03')],
    spans:[],metadata:[{_id:'config:timeline',kind:'configuration',generation:'g',recordStatus:'active',batchPolicy:{
      gapHours:72,maxReturnHours:336,maxGpsKm:5,gpsAmbiguityKm:1,maxNamedGpsKm:50,photoMatchSeconds:2,
      aliases:[],rollups:[],countryAliases:{},shoeboxMappings:[],matches:[],reviewedExclusions:[],
    }}],places,homes,tripPages:[]};
  source.batches=source.batches.map(r=>({...r,generation:'g',recordStatus:'active'}));
  const p=buildCleanupPlan(source);
  const next={...source,batches:[...source.batches.filter(r=>!p.retireBatches.some(x=>x._id===r._id)),...p.newBatches].sort((a,b)=>Date.parse(a.first)-Date.parse(b.first)),
    spans:p.desiredSpans,metadata:[...source.metadata.filter(r=>!p.retireMetadata.includes(r._id)&&!p.writeMetadata.some(x=>x._id===r._id)),...p.writeMetadata]};
  next.metadata=next.metadata.map(r=>r._id==='config:timeline'?{...r,cleanupPolicy:p.policy,hierarchyVersion:1}:r);
  const again=buildCleanupPlan(next);
  assert.equal(again.noChanges,true,JSON.stringify({b:again.newBatches,r:again.retireBatches,s:again.writeSpans,m:again.writeMetadata,rm:again.retireMetadata},null,2));
  const reviewed={...next.spans.find(s=>s.kind==='stay'),reviewStatus:'reviewed',note:'Manual review'};
  next.spans=next.spans.map(s=>s.key===reviewed.key?reviewed:s);
  assert.equal(buildCleanupPlan(next).writeSpans.some(s=>s.key===reviewed.key),false);
});


test('named regions cannot disappear into an earlier city in the same country',()=>{
  const madrid=row('paris','2026-11-01','2026-11-04',400,{location:{level:'city',place:{list:'places',key:'madrid'},name:'Madrid',country:'ES'}});
  const regional=(key,name,from,to,n)=>row('paris',from,to,n,{key,location:{level:'region',name,country:'ES'}});
  const input=[madrid,regional('canary1','Canary Islands','2026-11-04','2026-11-05',300),
    regional('province','Las Palmas','2026-11-05','2026-11-05',13),regional('canary2','Canary Islands','2026-11-06','2026-11-07',300)];
  const visits=destinationVisits(input,undefined,[{kind:'region-containment',country:'ES',child:'Las Palmas',parent:'Canary Islands'}]);
  assert.deepEqual(visits.map(v=>v.name),['Madrid','Canary Islands']);
  assert.equal(visits[1].firstLocalDate,'2026-11-04');assert.equal(visits[1].lastLocalDate,'2026-11-07');
  assert.equal(visits[1].photoCount,613);assert.equal(input[2].location.name,'Las Palmas');
});
test('a brief return stop stays visible but does not name a multi-day trip',()=>{
  const r=buildHierarchy([row('new-york-city','2026-10-25','2026-11-01'),row('paris','2026-11-02','2026-11-06'),
    row('mons','2026-11-07','2026-11-07',2),row('brussels','2026-11-07')],{places,homes});
  const trip=r.spans.find(s=>s.kind==='trip');assert.equal(trip.name,'Paris');
  assert.equal(r.spans.find(s=>s.name==='Mons').role,'approach-or-return');assert.equal(trip.childKeys.length,2);
});
test('reviewed home-place feedback recognizes a short observed stay without inventing an acquisition date',()=>{
  const metadata=[{kind:'home-place',reviewStatus:'reviewed',place:{key:'paris'},scope:'all-observed-visits'}];
  const r=buildHierarchy([row('paris','2026-09-27','2026-09-30')],{places,homes:[...homes,{list:'homes',key:'paris',name:'Paris',country:'FR'}],metadata});
  assert.equal(r.spans.find(s=>s.level==='top').activity,'home');
  assert.equal(r.spans.find(s=>s.kind==='home').firstLocalDate,'2026-09-27');
});

test('source-backed city/region membership preserves context without swallowing another region',()=>{
  const input=[row('paris','2026-10-20'),row('paris','2026-10-21','2026-10-21',15,{key:'region',location:{level:'region',country:'FR',name:'Île-de-France'}}),row('paris','2026-10-22')];
  const metadata=[{kind:'city-region',place:{key:'paris'},country:'FR',region:'Île-de-France'}];
  assert.equal(destinationVisits(input,undefined,metadata).length,1);
  assert.equal(destinationVisits(input).length,3);
});

test('reviewed territory identities survive regional grouping and trip country summaries',()=>{
  const input=[row('paris','2026-11-01','2026-11-03',200,{location:{level:'city',place:{list:'places',key:'madrid'},name:'Madrid',country:'ES'}}),
    row('paris','2026-11-04','2026-11-07',650,{key:'islands',location:{level:'region',country:'ES',name:'Islands'}})];
  const metadata=[{kind:'territory-country',reviewStatus:'reviewed',name:'Islands',parentCountry:'ES',country:'ES-CN'}];
  const result=buildHierarchy(input,{places,homes,metadata});
  assert.equal(result.spans.find(s=>s.name==='Islands').location.country,'ES-CN');
  assert.deepEqual(result.spans.find(s=>s.kind==='trip').countries,['ES','ES-CN']);
  assert.equal(input[1].location.country,'ES');
});
test('reviewed visit roles keep a busy connecting-day visit and name the primary trip without dropping transit',()=>{
  const input=[row('mons','2026-01-03','2026-01-03',5),row('delhi','2026-01-04','2026-01-10',600),
    row('amsterdam','2026-01-11','2026-01-11',237),row('paris','2026-01-12','2026-01-12',9)];
  const window={observedFirst:'2026-01-03T00:00:00Z',observedLast:'2026-01-12T23:59:59Z',reviewStatus:'reviewed'};
  const metadata=[{...window,_id:'airport',kind:'visit-role',place:{key:'mons'},role:'airport-connection'},
    {...window,_id:'visit',kind:'visit-role',place:{key:'amsterdam'},role:'day-visit'},
    {...window,_id:'return',kind:'visit-role',place:{key:'paris'},role:'return-transit'},
    {...window,_id:'trip',kind:'trip-identity',primaryPlace:{key:'delhi'},name:'Main business destination'}];
  const result=buildHierarchy(input,{places,homes,metadata});const trip=result.spans.find(s=>s.kind==='trip');
  assert.equal(trip.name,'Main business destination');assert.equal(trip.childKeys.length,4);
  assert.equal(result.spans.find(s=>s.name==='Amsterdam').role,'day-visit');
  assert.equal(result.spans.find(s=>s.name==='Mons').role,'airport-connection');
  assert.equal(result.spans.find(s=>s.name==='Paris').role,'return-transit');
  const outside=buildHierarchy([row('mons','2026-06-03')],{places,homes,metadata});
  assert.equal(outside.spans.find(s=>s.kind==='destination').role,undefined);
});

test('reviewed day excursion nests under one continuous destination stay without erasing child evidence',()=>{
  const input=[row('delhi','2026-01-04','2026-01-08',501),row('bologna','2026-01-08','2026-01-08',245),row('delhi','2026-01-08','2026-01-11',165)];
  const metadata=[{_id:'excursion',kind:'stay-excursion',reviewStatus:'reviewed',basePlace:{key:'delhi'},excursionPlace:{key:'bologna'},
    observedFirst:'2026-01-03T00:00:00Z',observedLast:'2026-01-12T23:59:59Z',reason:'Confirmed day trip within the base stay'}];
  const result=buildHierarchy(input,{places,homes,metadata});
  const base=result.spans.filter(s=>s.kind==='destination'&&s.place?.key==='delhi');assert.equal(base.length,1);
  assert.equal(base[0].firstLocalDate,'2026-01-04');assert.equal(base[0].lastLocalDate,'2026-01-11');
  assert.equal(base[0].photoCount,666);assert.equal(base[0].contextPhotoCount,911);
  const child=result.spans.find(s=>s.place?.key==='bologna');assert.equal(child.parentKey,base[0].key);
  assert.equal(child.tripType,'day-trip');assert.equal(child.photoCount,245);
  const top=result.spans.find(s=>s.level==='top');assert.deepEqual(top.childKeys,[base[0].key]);assert.equal(top.photoCount,911);
  assert.equal(base[0].parentKey,top.key);assert.equal(input[0].parentKey,undefined);
});

test('reviewed back-to-back trip split preserves every child without requiring a home or time gap',()=>{
  const input=[row('paris','2026-07-27','2026-08-02',200),row('milan','2026-08-02','2026-08-04',300),row('bologna','2026-08-04','2026-08-05',100)];
  const original=buildHierarchy(input,{places,homes});const parent=original.spans.find(s=>s.level==='top');
  const split=parent.childKeys[1];
  const decision={_id:'handoff',kind:'trip-split',reviewStatus:'reviewed',spanKey:parent.key,splitBeforeKey:split,
    parts:[{name:'First trip',tripPage:{key:'first'},countries:['FR']},{name:'Second trip',countries:['IT']}]};
  const result=buildHierarchy(input,{places,homes,metadata:[decision]});const top=result.spans.filter(s=>s.level==='top');
  assert.equal(top.length,2);assert.deepEqual(top.map(s=>s.name),['First trip','Second trip']);assert.equal(top[1].tripPage,null);
  assert.deepEqual(top.flatMap(s=>s.childKeys),parent.childKeys);
  assert.equal(top.reduce((n,s)=>n+s.photoCount,0),parent.photoCount);
  assert.equal(top[0].lastLocalDate,top[1].firstLocalDate);
  for(const child of result.spans.filter(s=>s.kind==='destination'))assert.ok(top.some(s=>s.key===child.parentKey&&s.childKeys.includes(child.key)));
});

test('reviewed non-travel batch exclusion joins surrounding home observations and keeps an audit trail',()=>{
  const input=[row('brussels','2026-04-01','2026-04-02',100),row('paris','2026-04-02','2026-04-02',1),row('brussels','2026-04-03','2026-04-05',100)];
  const source={state:{activeGeneration:'g'},batches:input,spans:[],metadata:[{_id:'config:timeline',batchPolicy:undefined}],places,homes,tripPages:[]};
  const review={_id:'not-travel',kind:'batch-exclusion',batchKey:input[1].key,reviewStatus:'reviewed',reason:'Confirmed not travel'};
  const plan=buildCleanupPlan(source,{},[],[review]);
  assert.equal(plan.summary.noisePhotos,1);assert.equal(plan.summary.homeStays,1);assert.equal(plan.summary.trips,0);
  assert.equal(plan.retireBatches.find(r=>r._id===input[1]._id).recordStatus,'noise');
  assert.ok(plan.writeMetadata.some(r=>r._id==='not-travel'&&r.reviewStatus==='reviewed'));
  assert.equal(input.length,3);
});

test('reviewed consolidation moves a nested trip into its named parent and compresses city/region repeats',()=>{
  const coarse=row('paris','2026-01-02','2026-01-02',3,{key:'coarse',location:{level:'region',country:'FR',name:'Province'}});
  const input=[row('paris','2026-01-01'),coarse,row('brussels','2026-01-03'),row('mons','2026-01-04','2026-01-04',222),row('brussels','2026-01-05')];
  const options={places,homes,tripPages:[{key:'named',name:'Named trip',include:{cities:['paris']}}]};
  const before=buildHierarchy(input,options);const target=before.spans.find(s=>s.tripPage?.key==='named');
  const source=before.spans.find(s=>s.kind==='trip'&&s.parentKey);
  const metadata=[{_id:'merge',kind:'trip-consolidation',reviewStatus:'reviewed',tripPage:{key:'named'},mergeTripKeys:[source.key],
    destinationGroups:[{place:{key:'paris'},memberKeys:target.childKeys}]}];
  const after=buildHierarchy(input,{...options,metadata});const merged=after.spans.find(s=>s.tripPage?.key==='named');
  assert.equal(merged.lastLocalDate,'2026-01-04');assert.equal(merged.photoCount,target.photoCount+source.photoCount);
  assert.equal(merged.childKeys.length,2);assert.ok(!after.spans.some(s=>s.key===source.key));
  assert.equal(after.spans.find(s=>s.name==='Mons').parentKey,merged.key);
  assert.equal(after.spans.filter(s=>s.location?.name==='Province').length,0);
  assert.equal(after.spans.find(s=>s.name==='Paris').photoCount,103);
});

test('scoped reviewed consolidation can resolve coarse evidence to a canonical city without a city observation',()=>{
  const input=[row('paris','2025-11-13','2025-11-14',100,{key:'regional',location:{level:'region',country:'FR',name:'Regional label'}})];
  const original=buildHierarchy(input,{places,homes});const parent=original.spans.find(s=>s.level==='top');
  const metadata=[{_id:'resolution',kind:'trip-consolidation',reviewStatus:'reviewed',spanKey:parent.key,
    destinationGroups:[{place:{list:'places',key:'paris'},name:'Paris',memberKeys:parent.childKeys}]}];
  const result=buildHierarchy(input,{places,homes,metadata});const city=result.spans.find(s=>s.kind==='destination');
  assert.equal(city.name,'Paris');assert.equal(city.location.place.key,'paris');assert.equal(city.photoCount,100);
  assert.equal(input[0].location.level,'region');
});


test('automatic city/continent alternation joins evidence without promoting coarse photos or losing them',()=>{
  const inputs=[row('delhi','2025-02-18','2025-02-19',194),row('delhi','2025-02-19','2025-02-19',35,{key:'coarse',location:{level:'region',country:'IN',name:'Asia'}}),row('delhi','2025-02-20','2025-02-22',63)];
  const visits=destinationVisits(inputs);const result=compressDestinationAlternation(visits);
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].photoCount,257);assert.equal(result.rows[0].contextPhotoCount,292);
  assert.equal(result.rows[0].lastLocalDate,'2025-02-22');assert.equal(inputs[1].location.name,'Asia');
  assert.equal(compressDestinationAlternation(result.rows).retired.length,0);
  const specific=visits.map((s,i)=>i===1?{...s,location:{level:'region',country:'IN',name:'Kerala'}}:s);
  assert.equal(compressDestinationAlternation(specific).rows.length,3);
  assert.equal(compressDestinationAlternation(visits.map((s,i)=>i===1?{...s,reviewStatus:'reviewed'}:s)).rows.length,3);
  assert.equal(compressDestinationAlternation([visits[0],visits[1],{...visits[2],observedFirst:'2025-03-20',observedLast:'2025-03-22'}]).rows.length,3);
});

test('reviewed cities can be stored privately when the public places catalog has no entry',()=>{
  const input=[row('paris','2025-02-18','2025-02-22',100,{key:'region',location:{level:'region',country:'CO',name:'Bogotá'}})];
  const before=buildHierarchy(input,{places,homes});const parent=before.spans.find(s=>s.level==='top');
  const metadata=[{_id:'city',kind:'trip-consolidation',reviewStatus:'reviewed',spanKey:parent.key,
    destinationGroups:[{location:{level:'city',name:'Bogotá',country:'CO'},memberKeys:parent.childKeys}]}];
  const result=buildHierarchy(input,{places,homes,metadata});const city=result.spans.find(s=>s.kind==='destination');
  assert.equal(city.location.level,'city');assert.equal(city.location.name,'Bogotá');assert.equal(city.place,null);
});

test('a loop trip is named after its start and its main other destination, not "X → X"', async () => {
  const { tripName } = await import('../timeline/cleanup.js');
  assert.equal(tripName([{ name: 'Paris', photoCount: 3 }, { name: 'Lagos', photoCount: 50 }, { name: 'Abuja', photoCount: 5 }, { name: 'Paris', photoCount: 2 }]), 'Paris → Lagos');
  assert.equal(tripName([{ name: 'Seattle', photoCount: 3 }]), 'Seattle');
  assert.equal(tripName([{ name: 'Brussels', photoCount: 3 }, { name: 'Oslo', photoCount: 3 }]), 'Brussels → Oslo');
});

test('back-and-forth between grouped homes becomes one span; a single stay or a long trip is left alone', async () => {
  const { groupHomes } = await import('../timeline/cleanup.js');
  const t = (d, h = 12) => `2025-07-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
  const span = (key, kind, a, b, extra = {}) => ({ key, kind, observedFirst: t(a), observedLast: t(b), firstLocalDate: t(a).slice(0, 10),
    lastLocalDate: t(b).slice(0, 10), photoCount: 1, countries: [], childKeys: [], parentKey: null, ...extra });
  const home = key => ({ home: { list: 'homes', key }, place: { list: 'places', key } });
  const rows = [
    span('b1', 'stay', 1, 3, home('brussels')), span('x1', 'transit', 3, 3, { fromHome: { key: 'brussels' }, toHome: { key: 'guise' } }),
    span('g1', 'stay', 4, 5, home('guise')), span('day', 'trip', 6, 6, { tripType: 'day-trip' }), span('b2', 'stay', 7, 9, home('brussels')),
    span('long', 'trip', 10, 20, { tripType: 'longer-trip' }), span('b3', 'stay', 21, 22, home('brussels')),
  ];
  const top = [...rows], nodes = [...rows];
  groupHomes(top, nodes, { _id: 'review:test', homes: ['brussels', 'guise'], name: 'Brussels & Guise' });
  const group = top.find(row => row.homeGroupReviewDecision);
  assert.deepEqual(group.childKeys, ['b1', 'x1', 'g1', 'day', 'b2']);
  assert.equal(group.name, 'At home: Brussels & Guise');
  assert.deepEqual(top.map(row => row.key).sort(), [group.key, 'b3', 'long'].sort());
});


test('consecutive inner stays merge across gaps, reparent children and stop at a different place',()=>{
  const home=(key,name,first,children=[])=>({_id:key,key,kind:'stay',activity:'home',purpose:null,name,observedFirst:first,observedLast:first,firstLocalDate:first.slice(0,10),lastLocalDate:first.slice(0,10),photoCount:1,countries:['FR'],home:{key:name},parentKey:'root',childKeys:children,modes:[]});
  const a=home('a','Paris','2013-10-30T12:00:00Z',['da']),b=home('b','Paris','2013-11-23T12:00:00Z',['db']),c=home('c','Le Feuil','2013-12-02T12:00:00Z');
  const leaf=(key,parent)=>({...home(key,'Paris','2013-10-30T12:00:00Z'),kind:'destination',activity:'stay',parentKey:parent});
  const parent={key:'root',childKeys:['a','b','c']};const nodes=[parent,a,b,c,leaf('da','a'),leaf('db','b')];
  mergeConsecutiveInnerSpans(nodes);assert.equal(parent.childKeys.length,2);
  const merged=nodes.find(row=>row.key===parent.childKeys[0]);assert.equal(merged.name,'Paris');assert.equal(merged.lastLocalDate,'2013-11-23');
  assert.equal(merged.photoCount,2);assert.equal(merged.childKeys.length,1);
  assert.equal(nodes.find(row=>row.key===merged.childKeys[0]).parentKey,merged.key);
  const before=JSON.stringify(nodes);mergeConsecutiveInnerSpans(nodes);assert.equal(JSON.stringify(nodes),before);
});

test('reviewed Israel visit-year scope excludes false early evidence but preserves real and future visits',()=>{
  const israel=(key,date)=>row('paris',date,date,10,{key,location:{level:'country',country:'IL',name:'Israel'}});
  const batches=[israel('old','2004-08-03'),israel('real','2014-05-16'),israel('future','2027-05-01')];
  const source={state:{activeGeneration:'g'},batches,spans:[],metadata:[{_id:'config:timeline'}],places,homes,tripPages:[]};
  const scope={_id:'visits',kind:'country-visit-scope',reviewStatus:'reviewed',country:'IL',allowedYears:[2013,2014],through:'2026-11-28',reason:'Not Andrew travel'};
  const plan=buildCleanupPlan(source,{},[],[scope]);assert.equal(plan.summary.noisePhotos,10);
  assert.equal(plan.retireBatches.find(row=>row._id===batches[0]._id).recordStatus,'noise');
  assert.ok(!plan.retireBatches.some(row=>row._id===batches[1]._id||row._id===batches[2]._id));
});

test('reviewed return reparent shortens a trip and extends the following home without losing photos',()=>{
  const input=[row('paris','2026-01-01'),row('mons','2026-01-02'),row('brussels','2026-01-09','2026-01-10')];
  const before=buildHierarchy(input,{places,homes});const trip=before.spans.find(s=>s.kind==='trip'), home=before.spans.find(s=>s.kind==='stay');
  const child=before.spans.find(s=>s.name==='Mons');const metadata=[{_id:'return',kind:'span-reparent',reviewStatus:'reviewed',childKey:child.key,parentKey:home.key,sourceName:'Paris',sourceCountries:['FR']}];
  const result=buildHierarchy(input,{places,homes,metadata});const updated=result.spans.find(s=>s.key===trip.key), target=result.spans.find(s=>s.key===home.key);
  assert.equal(updated.lastLocalDate,'2026-01-01');assert.equal(target.firstLocalDate,'2026-01-02');
  assert.equal(updated.photoCount+target.photoCount,trip.photoCount+home.photoCount);
  assert.equal(result.spans.find(s=>s.key===child.key).parentKey,home.key);
});

test('place-specific single-day exclusion keeps one-day batches belonging to a multi-day visit',()=>{
  const batches=[row('paris','2025-01-01'),row('paris','2025-01-02'),row('paris','2025-03-01')];
  const source={state:{activeGeneration:'g'},batches,spans:[],metadata:[{_id:'config:timeline'}],places,homes,tripPages:[]};
  const review={_id:'rule',kind:'place-visit-rule',reviewStatus:'reviewed',place:{key:'paris'},excludeSingleDay:true,through:'2026-11-28',reason:'Borrowed isolated photos'};
  const plan=buildCleanupPlan(source,{},[],[review]);
  assert.equal(plan.summary.noisePhotos,100);
  assert.equal(plan.retireBatches.find(row=>row._id===batches[2]._id).recordStatus,'noise');
  assert.ok(plan.cleaned.batches.some(row=>row.firstLocalDate==='2025-01-01'&&row.lastLocalDate==='2025-01-02'));
  assert.ok(!plan.cleaned.noise.some(row=>row.key===batches[0].key||row.key===batches[1].key));
});

test('reviewed destination consolidation nests typed excursions and preserves evidence',()=>{
  const input=[row('paris','2007-07-06','2007-07-16'),row('mons','2007-07-17','2007-07-18'),row('paris','2007-07-19','2007-07-20')];
  const before=buildHierarchy(input,{places,homes:[]});const root=before.spans.find(s=>s.level==='top');
  const members=before.spans.filter(s=>s.parentKey===root.key&&s.name==='Paris');const excursion=before.spans.find(s=>s.name==='Mons');
  const review={_id:'nested',kind:'trip-consolidation',reviewStatus:'reviewed',spanKey:root.key,destinationGroups:[{place:{key:'paris'},memberKeys:members.map(s=>s.key),nestedVisits:[{key:excursion.key,tripType:'overnight-trip'}]}]};
  const after=buildHierarchy(input,{places,homes:[],metadata:[review]});const base=after.spans.find(s=>s.name==='Paris');const child=after.spans.find(s=>s.name==='Mons');
  assert.equal(child.parentKey,base.key);assert.equal(child.tripType,'overnight-trip');assert.equal(base.photoCount,200);assert.equal(base.contextPhotoCount,300);
  assert.equal(after.spans.find(s=>s.level==='top').photoCount,300);assert.equal(input[1].location.name,'Mons');
  assert.throws(()=>buildHierarchy(input,{places,homes:[],metadata:[{...review,destinationGroups:[{...review.destinationGroups[0],nestedVisits:[{key:members[0].key,tripType:'day-trip'}]}]}]}),/Invalid nested/);
});

test('coarse visit roles require explicit matching location, never absent place keys',()=>{
  const input=[row('paris','2007-07-05','2007-07-05',100,{location:{level:'country',country:'RU',name:'Russia'}}),row('mons','2007-07-06','2007-07-06',100,{location:{level:'country',country:'KR',name:'South Korea'}})];
  const metadata=[{_id:'role',kind:'visit-role',reviewStatus:'reviewed',location:{name:'Russia',country:'RU'},observedFirst:'2007-07-01',observedLast:'2007-07-31',role:'approach-or-return'}];
  const result=buildHierarchy(input,{places,homes:[],metadata});assert.equal(result.spans.find(s=>s.name==='Russia').role,'approach-or-return');assert.equal(result.spans.find(s=>s.name==='South Korea').role,undefined);
});

test('top trip flags omit transit-only countries while retaining destinations and reviewed territories',async()=>{
  const {destinationCountries}=await import('../timeline/cleanup.js');
  const nodes=[{key:'es',countries:['ES']},{key:'ic',countries:['ES-CN']},{key:'crl',countries:['BE'],role:'approach-or-return'},
    {key:'lhr',countries:['GB'],role:'airport-connection'},{key:'seoul',countries:['KR'],childKeys:['dmz']},{key:'dmz',countries:['KP']},
    {key:'moscow',countries:['RU'],role:'approach-or-return'}];
  assert.deepEqual(destinationCountries({countries:['ES','ES-CN','BE','GB'],childKeys:['es','ic','crl','lhr']},nodes),['ES','ES-CN']);
  assert.deepEqual(destinationCountries({coreCountries:['KR','KP','RU'],childKeys:['seoul','moscow']},nodes),['KR','KP']);
  assert.deepEqual(destinationCountries({coreCountries:['CN','HK','MO'],childKeys:[]},nodes),['CN','HK','MO']);
  nodes.push({key:'belgium',countries:['BE']});
  assert.deepEqual(destinationCountries({countries:['BE'],childKeys:['crl','belgium']},nodes),['BE']);
});
