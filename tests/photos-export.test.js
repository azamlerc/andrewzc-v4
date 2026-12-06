import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MongoClient, BSON } from 'mongodb';
import { normalizePhoto, photoUpsert, earliestNearbyPipeline, photoDateExclusions } from '../photos-cache.js';
import { parseOptions, queryArguments, inventoryMap, checkChunk, refreshPhotos } from '../commands/photos-export.js';
const library = '/fixtures/Photos Library.photoslibrary';
const photo = (uuid, overrides = {}) => ({ uuid, date: '2025-06-01T12:00:00+02:00', latitude: 0, longitude: 0,
  original_filename: 'IMG_0001.JPG', width: 4000, height: 3000,
  exif_info: { camera_make: 'Apple', camera_model: 'iPhone' }, ...overrides });

test('refresh options distinguish full, capture-date windows and safe reconciliation', () => {
  assert.equal(parseOptions([]).since,null);
  assert.equal(parseOptions(['--since','2026-05-01']).since,'2026-05-01');
  assert.equal(parseOptions(['--full','--reconcile','--dryrun']).dryRun,true);
  assert.throws(()=>parseOptions(['--since','2026-02-30']),/valid/);
  assert.throws(()=>parseOptions(['--full','--since','2026-01-01']),/combined/);
  assert.throws(()=>parseOptions(['--since','2026-01-01','--reconcile']),/combined/);
  assert.throws(()=>parseOptions(['--since']),/Missing/);
  assert.throws(()=>parseOptions(['--mystery']),/Unknown/);
});
test('query arguments preserve library paths as one argument and use year inventory templates', () => {
  const args = queryArguments(library,{since:'2026-05-01',inventory:true});
  assert.ok(args.includes(library));
  assert.deepEqual(args.slice(-6),['--field','uuid','{uuid}','--field','year','{created.year}']);
});
test('normalization preserves zero GPS, stable UUID and local/UTC dates without media fields', () => {
  const p=normalizePhoto(photo('one',{path:'/private/original.jpg',description:'irrelevant'}),library);
  assert.deepEqual(p.location,{type:'Point',coordinates:[0,0]});
  assert.equal(p.takenAt.toISOString(),'2025-06-01T10:00:00.000Z');
  assert.equal(p.localDate,'2025-06-01');
  assert.equal(p.uuid,'one'); assert.equal(p.timelineEligible,true);
  assert.equal(p.original_filename,'IMG_0001.JPG');
  assert.equal('path' in p,false); assert.equal('description' in p,false);
  assert.deepEqual(photoUpsert(p).updateOne.filter,{uuid:'one'});
  assert.equal(photoUpsert(p).updateOne.upsert,true);
});
test('non-GPS camera photos remain eligible and explicitly clear stale cached GPS', () => {
  const p=normalizePhoto(photo('one',{latitude:null,longitude:null}),library);
  assert.equal(p.timelineEligible,true); assert.equal('location' in p,false);
  assert.deepEqual(photoUpsert(p).updateOne.update.$unset,{location:''});
  const invalid=normalizePhoto(photo('two',{longitude:181}),library);
  assert.equal('location' in invalid,false);
  assert.ok(invalid.reviewFlags.includes('invalid-or-incomplete-gps'));
});
test('iPad coordinates are accepted regardless of positioning method; named places survive without coordinates', () => {
  const p=normalizePhoto(photo('ipad',{latitude:50.85,longitude:4.35,exif_info:{camera_model:'iPad'},search_info:{city:'Brussels'}}),library);
  assert.equal(p.timelineEligible,true);
  assert.deepEqual(p.location,{type:'Point',coordinates:[4.35,50.85]});
  const unlocated=normalizePhoto(photo('named',{latitude:null,longitude:null,search_info:{city:'Brussels',country_code:'BE'}}),library);
  assert.equal(unlocated.timelineEligible,true);
  assert.equal(unlocated.city,'Brussels'); assert.equal(unlocated.country,'BE');
  assert.equal('location' in unlocated,false);
});
test('screenshots, recordings and explicit browser downloads are excluded without rejecting missing camera alone', () => {
  for(const extra of [{screenshot:true},{screen_recording:true},{search_info:{source:'Safari'}},{search_info:{source:'Google Chrome'}},{intrash:true}]) {
    assert.equal(normalizePhoto(photo('one',extra),library).timelineEligible,false);
  }
  const possible=normalizePhoto(photo('one',{original_filename:'photo.png',exif_info:{}}),library);
  assert.equal(possible.timelineEligible,true);
  assert.ok(possible.reviewFlags.includes('camera-less-png-webp'));
});
test('invalid identities fail and ambiguous/invalid timestamps remain flagged, not fabricated', () => {
  assert.throws(()=>normalizePhoto({date:'2025-01-01'},library),/UUID/);
  for(const date of ['not-a-date','2025-01-01T12:00:00',null]) {
    const p=normalizePhoto(photo('one',{date}),library);
    assert.equal(p.timelineEligible,false); assert.equal(p.takenAt,null);
  }
});
test('pre-1978 dates do not establish Andrew’s whereabouts; the birth year is not discarded', () => {
  for (const date of ['1890-06-01T12:00:00Z', '1977-12-31T23:00:00-05:00']) {
    const p = normalizePhoto(photo('old', { date }), library);
    assert.equal(p.timelineEligible, false);
    assert.ok(p.exclusionReasons.includes('before-birth-year'));
  }
  assert.equal(normalizePhoto(photo('birth-year', { date: '1978-01-01T00:00:00+01:00' }), library).timelineEligible, true);
});
test('future capture years are excluded using a fixed reference year, preserving raw dates', () => {
  const asOf = new Date('2026-11-07T12:00:00Z');
  for (const year of ['2039','2050','2373','4501']) {
    const date = `${year}-06-01T12:00:00+02:00`;
    const p = normalizePhoto(photo('future', { date }), library, asOf);
    assert.equal(p.timelineEligible, false);
    assert.ok(p.exclusionReasons.includes('future-capture-year'));
    assert.equal(p.date, date);
  }
  assert.deepEqual(photoDateExclusions('2026-11-07T12:00:00Z', asOf), []);
  assert.deepEqual(photoDateExclusions('1978-01-01T00:00:00Z', asOf), []);
});
test('inventories and chunks reject duplicates, omissions and unexpected UUIDs', () => {
  assert.throws(()=>inventoryMap([{uuid:'a',year:'2025'},{uuid:'a',year:'2025'}]),/Duplicate/);
  assert.throws(()=>inventoryMap([{uuid:'a',year:'bad'}]),/Invalid/);
  assert.throws(()=>checkChunk([{uuid:'a'}],new Set(['a','b'])),/incomplete/);
  assert.throws(()=>checkChunk([{uuid:'b'}],new Set(['a'])),/differs/);
  assert.throws(()=>checkChunk([{uuid:'a'},{uuid:'a'}],new Set(['a'])),/Duplicate/);
  checkChunk([{uuid:'a'}],new Set(['a']));
});

function fakeQuery(rows, { changeFinalInventory = false } = {}) {
  let inventories = 0;
  return async args => {
    const fromIndex=args.indexOf('--from-date'), since=fromIndex<0 ? null : args[fromIndex+1];
    let selected=rows.filter(row=>!since || row.date.slice(0,10)>=since);
    const yearIndex=args.indexOf('--year');
    if(yearIndex>=0) selected=selected.filter(row=>row.date.slice(0,4)===args[yearIndex+1]);
    if(args.includes('--field')) {
      inventories++;
      const values=selected.map(row=>({uuid:row.uuid,year:row.date.slice(0,4)}));
      if(changeFinalInventory && inventories>1) values.push({uuid:'new-during-run',year:'2025'});
      return values;
    }
    return selected;
  };
}
const mongoUri=process.env.PHOTOS_EXPORT_TEST_URI;
test('isolated MongoDB: stable upserts, unique UUID, stale GPS, flags, snapshots, dry run, reconciliation and failed-run semantics',
  {skip:!mongoUri}, async () => {
    const client=new MongoClient(mongoUri,{serverSelectionTimeoutMS:3000});
    const name='photos_export_test_'+randomUUID().replaceAll('-','');
    const out=await mkdtemp(join(tmpdir(),'photos-export-test-'));
    let connected=false;
    try {
      await client.connect(); connected=true; const db=client.db(name), col=db.collection('photos');
      await col.insertMany([
        {uuid:'one',date:'2024-01-01T00:00:00Z',location:{type:'Point',coordinates:[0,0]},manualNote:'preserve'},
        {uuid:'stale',date:'2024-01-01T00:00:00Z'},
      ]);
      const rows=[photo('one',{latitude:null,longitude:null}),photo('two'),photo('screen',{screenshot:true})];
      const options={library,out,since:null,reconcile:false,dryRun:false};
      const run=await refreshPhotos({db,query:fakeQuery(rows),options,log:()=>{}});
      assert.equal(run.complete,true); assert.equal(run.inserted,2); assert.equal(run.modified,1);
      assert.equal(await col.countDocuments(),4);
      const one=await col.findOne({uuid:'one'});
      assert.equal(one.manualNote,'preserve'); assert.equal('location' in one,false);
      assert.ok(one.takenAt instanceof Date);
      assert.equal((await col.findOne({uuid:'screen'})).timelineEligible,false);
      assert.ok((await col.indexes()).some(index=>index.key.uuid===1 && index.unique));
      await assert.rejects(col.insertOne({uuid:'one'}),/duplicate key/i);
      const snapshot=(await readFile(join(run.folder,'before.ejson.ndjson'),'utf8')).trim().split('\n');
      assert.equal(snapshot.length,2);
      assert.equal(BSON.EJSON.deserialize(JSON.parse(snapshot[0])).uuid,'one');
      const rerun=await refreshPhotos({db,query:fakeQuery(rows),options,log:()=>{}});
      assert.equal(rerun.modified,0); assert.equal(rerun.inserted,0); assert.equal(rerun.matched,3);
      const runCount=await db.collection('runs').countDocuments();
      const preview=await refreshPhotos({db,query:fakeQuery(rows),options:{...options,dryRun:true},log:()=>{}});
      assert.equal(preview.status,'preview'); assert.equal(await db.collection('runs').countDocuments(),runCount);
      assert.equal(await col.countDocuments(),4);
      const full=await refreshPhotos({db,query:fakeQuery(rows),options:{...options,reconcile:true},log:()=>{}});
      assert.equal(full.markedMissing,1); assert.equal((await col.findOne({uuid:'stale'})).sourceMissing,true);
      await col.insertOne({uuid:'new-stale',date:'2024-01-01T00:00:00Z',sourceMissing:false});
      await assert.rejects(refreshPhotos({db,query:fakeQuery(rows,{changeFinalInventory:true}),options:{...options,reconcile:true},log:()=>{}}),/Library changed/);
      assert.equal((await col.findOne({uuid:'new-stale'})).sourceMissing,false);
      const failed=await db.collection('runs').findOne({status:'failed'});
      assert.equal(failed.complete,false);
      await col.insertMany([
        {uuid:'earlier-local-later',date:'2025-01-01T00:30:00+02:00',location:{type:'Point',coordinates:[0,0]}},
        {uuid:'later-local-earlier',date:'2024-12-31T23:00:00Z',location:{type:'Point',coordinates:[0,0]}},
        {uuid:'excluded-oldest',date:'1970-01-01T00:00:00Z',location:{type:'Point',coordinates:[0,0]},timelineEligible:false},
      ]);
      const earliest=await col.aggregate(earliestNearbyPipeline({lon:0,lat:0},100)).next();
      assert.equal(earliest.uuid,'earlier-local-later');
    } finally { if(connected) await client.db(name).dropDatabase(); await client.close(); await rm(out,{recursive:true,force:true}); }
  });
test('isolated MongoDB: an existing duplicate cache fails before metadata imports', {skip:!mongoUri}, async()=>{
  const client=new MongoClient(mongoUri,{serverSelectionTimeoutMS:3000});
  const name='photos_export_test_'+randomUUID().replaceAll('-','');
  const out=await mkdtemp(join(tmpdir(),'photos-export-test-'));
    let connected=false;
  try {
    await client.connect(); connected=true; const db=client.db(name);
    await db.collection('photos').insertMany([{uuid:'duplicate'},{uuid:'duplicate'}]);
    await assert.rejects(refreshPhotos({db,query:fakeQuery([photo('new')]),options:{library,out,since:null,reconcile:false,dryRun:false},log:()=>{}}),/duplicate\/missing UUIDs/);
    assert.equal(await db.collection('photos').countDocuments(),2);
    assert.equal((await db.collection('runs').findOne({status:'failed'})).complete,false);
  } finally {if(connected) await client.db(name).dropDatabase(); await client.close(); await rm(out,{recursive:true,force:true});}
});

test('received media and possible stale airport locations are retained with review flags', () => {
  const r=normalizePhoto({uuid:'review-only',date:'2026-10-06T12:00:00+02:00',
    original_filename:'IMG_1234.HEIC',search_info:{source:'Messages'},syndicated:true,
    place:{name:'Example Airport'},labels:['Aerial Photography'],
    exif_info:{camera_model:'Example camera'},latitude:50,longitude:4,
  },'/example/library',new Date('2026-11-24'));
  assert.equal(r.timelineEligible,true);
  assert.deepEqual(r.exclusionReasons,[]);
  assert.deepEqual(r.reviewFlags,['messaging-app-origin','shared-with-you','airport-location-with-airborne-labels']);
});
