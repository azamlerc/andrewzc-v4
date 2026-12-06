import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BSON } from 'mongodb';
import { buildAtlasPlan, bsonDates, importAtlasPlan, snapshotTimeline } from '../timeline/atlas.js';
import { parseImportOptions } from '../commands/timeline-atlas-import.js';

test('native date conversion preserves civil precision, text and nulls', () => {
  const value = bsonDates({first:'2005-04-01T12:00:00Z',firstLocalDate:'2005-04-01',start:null,
    window:{after:'2005-04-01T12:00:00Z',by:null},reason:'2005-04-01T12:00:00Z'});
  assert.ok(value.first instanceof Date);
  assert.ok(value.window.after instanceof Date);
  assert.equal(value.firstLocalDate,'2005-04-01');
  assert.equal(value.start,null);
  assert.equal(typeof value.reason,'string');
});

async function fixture(root) {
  const write=(name,value)=>writeFile(join(root,name),JSON.stringify(value));
  await write('manifest.json',{complete:true,from:null,to:null});
  await write('policy.json',{reviewedExclusions:[{source:'shoebox',id:'shoebox:excluded',reason:'Andrew attributed to another photographer'}]});
  await write('summary.json',{allBatches:1,selectedBatches:1});
  for(const name of ['matches','duplicate-candidates','issues','catalog-issues','return-candidates'])await write(name+'.json',[]);
  await writeFile(join(root,'batches.ndjson'),JSON.stringify({key:'batch-one',first:'2005-04-01T12:00:00Z',last:'2005-04-03T12:00:00Z',
    firstLocalDate:'2005-04-01',lastLocalDate:'2005-04-03',photoCount:5,
    location:{level:'city',place:{list:'places',key:'example'},name:'Example',country:'NL'}})+'\n');
}

test('bootstrap plan is deterministic, imports unresolved data and exclusions, and refuses clipped inputs', async () => {
  const root=await mkdtemp(join(tmpdir(),'timeline-plan-'));
  try {
    await fixture(root);
    const a=await buildAtlasPlan({input:root}),b=await buildAtlasPlan({input:root});
    assert.equal(a.planHash,b.planHash);
    assert.equal(a.counts.batches,1);
    assert.equal(a.counts.journeys,0);
    assert.ok(a.documents.batches[0].first instanceof Date);
    assert.equal(a.documents.timeline.find(row=>row.kind==='source-exclusion').reviewStatus,'reviewed');
    assert.equal(a.documents.timeline.find(row=>row._id==='config:timeline').canonicalSource,'Atlas');
    await writeFile(join(root,'manifest.json'),JSON.stringify({complete:true,from:'2005-01-01'}));
    await assert.rejects(buildAtlasPlan({input:root}),/full-history/);
  } finally { await rm(root,{recursive:true,force:true}); }
});

function fakeDatabase({state=null,existing={},failCollection=null}={}) {
  let records=new Map(Object.entries(existing).map(([key,value])=>[key,structuredClone(value)]));
  if(state)records.set('timeline',[state]);
  const session={withTransaction:async callback=>{
    const before=structuredClone(records);
    try{return await callback();}catch(error){records=before;throw error;}
  },endSession:async()=>{}};
  return {
    databaseName:'test',client:{startSession:()=>session},
    listCollections:()=>({toArray:async()=>[...records.keys()].map(name=>({name}))}),
    createCollection:async name=>records.set(name,[]),
    collection:name=>({
      findOne:async filter=>(records.get(name)||[]).find(row=>row._id===filter._id)||null,
      find:()=>({toArray:async()=>structuredClone(records.get(name)||[])}),
      listIndexes:()=>({toArray:async()=>[]}),createIndex:async()=>{},
      countDocuments:async filter=>(records.get(name)||[]).filter(row=>!filter.generation||row.generation===filter.generation).length,
      insertMany:async rows=>{
        if(name===failCollection)throw new Error('Injected write failure');
        records.get(name).push(...structuredClone(rows));
      },
      insertOne:async row=>records.get(name).push(structuredClone(row)),
    }),
    records:()=>records,
  };
}

test('BSON snapshots round-trip dates and preserve prior record identities', async () => {
  const root=await mkdtemp(join(tmpdir(),'timeline-backup-'));
  try {
    const db=fakeDatabase({existing:{spans:[{_id:'reviewed',reviewStatus:'reviewed',observedFirst:new Date('2005-01-01')} ]}});
    const manifest=await snapshotTimeline(db,root);
    assert.equal(manifest.complete,true);
    const rows=BSON.EJSON.parse(await readFile(join(root,'spans.ejson'),'utf8'));
    assert.ok(rows[0].observedFirst instanceof Date);
    assert.equal(rows[0]._id,'reviewed');
  } finally {await rm(root,{recursive:true,force:true});}
});

test('initial publication is atomic and reruns preserve reviewed edits', async () => {
  const root=await mkdtemp(join(tmpdir(),'timeline-import-'));
  try {
    const generation='example';
    const plan={planHash:generation,inputHash:'hash',counts:{batches:1,spans:1,journeys:0,timeline:1},documents:{
      batches:[{_id:'b',key:'b',generation}],spans:[{_id:'s',key:'s',generation,reviewStatus:'draft'}],journeys:[],
      timeline:[{_id:'config:timeline',generation}],
    }};
    const failed=fakeDatabase({failCollection:'spans'});
    await assert.rejects(importAtlasPlan(failed,plan,{backupDirectory:join(root,'failed')}),/Injected/);
    assert.equal(failed.records().get('batches').length,0);
    assert.equal(failed.records().get('timeline').length,0);
    const db=fakeDatabase();
    await importAtlasPlan(db,plan,{backupDirectory:join(root,'success')});
    const reviewed=db.records().get('spans')[0];reviewed.reviewStatus='reviewed';reviewed.reason='Andrew corrected this';
    const rerun=await importAtlasPlan(db,plan,{backupDirectory:join(root,'rerun')});
    assert.equal(rerun.alreadyImported,true);
    assert.equal(db.records().get('spans')[0].reason,'Andrew corrected this');
    await assert.rejects(importAtlasPlan(db,{...plan,planHash:'different'},{backupDirectory:join(root,'different')}),/already authoritative/);
    const untracked=fakeDatabase({existing:{spans:[{_id:'manual',reviewStatus:'reviewed'}]}});
    await assert.rejects(importAtlasPlan(untracked,plan,{backupDirectory:join(root,'untracked')}),/reconciliation/);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('import options default to preview and retain multiple draft inputs', () => {
  assert.equal(parseImportOptions(['--input','x']).apply,false);
  assert.equal(parseImportOptions(['--input','x','--drafts','a','--drafts','b','--apply']).drafts.length,2);
  assert.throws(()=>parseImportOptions(['--apply']),/required/);
});

test('Atlas batching uses the live exclusion decisions instead of a stale policy copy', async () => {
  const {readAtlasBatchPolicy}=await import('../timeline/atlas.js');
  let live=[{source:'shoebox',id:'current',reason:'Andrew reviewed'}];
  const db={collection:()=>({
    findOne:async filter=>filter._id==='state:timeline'?{activeGeneration:'g'}:
      {batchPolicy:{gapHours:72,reviewedExclusions:[{id:'stale'}]}},
    find:filter=>{assert.equal(filter.kind,'source-exclusion');assert.equal(filter.reviewStatus,'reviewed');return{toArray:async()=>live};},
  })};
  assert.deepEqual((await readAtlasBatchPolicy(db)).reviewedExclusions,live);
  live=[];
  assert.deepEqual((await readAtlasBatchPolicy(db)).reviewedExclusions,[]);
});
