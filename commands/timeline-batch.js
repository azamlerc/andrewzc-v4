// First-pass local review outputs ONLY. No source-cache, Atlas or span/journey writes.
import { MongoClient } from 'mongodb';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY, makeResolver } from '../timeline/locations.js';
import { adapt, combineSources } from '../timeline/evidence.js';
import { buildBatches, selectBatches, returnCandidates } from '../timeline/batches.js';
import { readAtlasBatchPolicy } from '../timeline/atlas.js';

export function parseBatchOptions(args) {
  const options={places:null,atlasPlaces:false,policy:null,out:resolve('output/timeline-batch'),from:null,to:null,gapHours:null};
  for(let i=0;i<args.length;i++) {
    const flag=args[i];
    if(flag==='--atlas-places')options.atlasPlaces=true;
    else if(flag==='--dryrun')continue; // This implementation always produces review files, never database writes.
    else if(['--places','--policy','--out','--from','--to','--gap-hours'].includes(flag)) {
      const value=args[++i];if(!value || value.startsWith('--'))throw new Error(`Missing value for ${flag}`);
      if(flag==='--gap-hours')options.gapHours=Number(value);
      else options[flag.slice(2)]=['--places','--policy','--out'].includes(flag)?resolve(value):value;
    }else throw new Error(`Unknown timeline batch option ${flag}`);
  }
  if(Boolean(options.places)===options.atlasPlaces)throw new Error('Choose --places <snapshot.json> OR explicit read-only --atlas-places');
  for(const field of ['from','to'])if(options[field]) {
    const text=options[field],parsed=new Date(text+'T00:00:00Z');
    if(!/^\d{4}-\d\d-\d\d$/.test(text) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0,10)!==text)throw new Error(`Invalid --${field} date`);
  }
  if(options.from && options.to && options.from>=options.to)throw new Error('--to is exclusive and must follow --from');
  if(options.gapHours!==null && (!Number.isFinite(options.gapHours) || options.gapHours<=0))throw new Error('Gap hours must be positive');
  return options;
}
export function loadPolicy(overrides={},gapHours=null) {
  for(const key of Object.keys(overrides))if(!(key in DEFAULT_POLICY))throw new Error(`Unknown policy key ${key}`);
  const policy={...DEFAULT_POLICY,...overrides};
  for(const field of ['aliases','rollups','shoeboxMappings','matches','reviewedExclusions']) {
    if(!Array.isArray(policy[field]))throw new Error(`Policy ${field} must be an array`);
  }
  for (const entry of policy.reviewedExclusions) {
    if (!['shoebox', 'photos'].includes(entry.source) || typeof entry.id !== 'string' || !entry.id
      || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error('Each reviewed exclusion requires source, id and reason');
    }
  }
  if(!policy.countryAliases || typeof policy.countryAliases!=='object' || Array.isArray(policy.countryAliases))throw new Error('countryAliases must be an object');
  if(gapHours!==null)policy.gapHours=gapHours;
  for(const key of ['gapHours','maxReturnHours','maxGpsKm','gpsAmbiguityKm','maxNamedGpsKm','photoMatchSeconds']) {
    if(!Number.isFinite(policy[key]) || policy[key]<=0)throw new Error(`Policy ${key} must be positive`);
  }
  return policy;
}
export function firstPass({shoebox,photos,places,sourceMappings=[],policy=DEFAULT_POLICY,asOf=new Date(),from=null,to=null}) {
  const resolver=makeResolver(places,policy,sourceMappings);
  const s=shoebox.map(row=>adapt(row,'shoebox',resolver,asOf)),p=photos.map(row=>adapt(row,'photos',resolver,asOf));
  const combined=combineSources(s,p,policy);
  const built=buildBatches(combined.observations,policy);
  const accepted=combined.observations.filter(o=>o.valid && !o.excluded.length);
  const batchObservationCount=built.batches.reduce((sum,b)=>sum+b.photoCount,0);
  const barrierObservationCount=built.issues.reduce((sum,b)=>sum+b.photoCount,0);
  if(batchObservationCount+barrierObservationCount+built.unlocatedCount!==accepted.length)throw new Error('Observation accounting failed');
  const batches=selectBatches(built.batches,from,to);
  const lower=from?Date.parse(from+'T00:00:00Z'):-Infinity,upper=to?Date.parse(to+'T00:00:00Z'):Infinity;
  const returns=returnCandidates(built.batches,built.issues,places,policy).filter(row=>Date.parse(row.start)<upper && Date.parse(row.end)>=lower);
  const countReasons=rows=>{
    const counts={};for(const row of rows)for(const reason of row.excluded)counts[reason]=(counts[reason]||0)+1;return counts;
  };
  return {batches,returns,matches:combined.matches,duplicateCandidates:combined.candidates,issues:built.issues,catalogIssues:resolver.catalogIssues,
    summary:{sourceRows:{shoebox:s.length,photos:p.length},canonicalObservations:combined.observations.length,
      automaticMatches:combined.matches.filter(m=>m.basis!=='reviewed-match').length,reviewedMatches:combined.matches.filter(m=>m.basis==='reviewed-match').length,
      duplicateCandidateGroups:combined.candidates.length,exclusionReasons:countReasons(combined.observations),
      observationsExcluded:combined.observations.length-accepted.length,batchObservationCount,barrierObservationCount,unlocatedObservations:built.unlocatedCount,
      allBatches:built.batches.length,selectedBatches:batches.length,chronologyBarriers:built.issues.length,
      gapHours:policy.gapHours,from,to,asOf:asOf.toISOString(),
      note:'Batches are observation runs, not continuous stays. Unlocated observations never split batches; each batch counts those inside its window. Counts can include unresolved duplicate candidates. Return patterns are review cues, not overnight or stay-boundary decisions.'}};
}
const projection={_id:0,uuid:1,sourceId:1,date:1,takenAt:1,localDate:1,precision:1,exclusions:1,exclusionReasons:1,timelineEligible:1,sourceMissing:1,
  originalFilename:1,original_filename:1,width:1,height:1,original_width:1,original_height:1,
  location:1,place:1,city:1,country:1,search_info:1,sourcePlaceCategories:1,locationResolution:1,
  labels:1,syndicated:1};
async function getPlaces(options) {
  if(options.places) {
    const contents=JSON.parse(await readFile(options.places,'utf8'));
    return {entities:Array.isArray(contents)?contents:contents.entities,page:contents.page || null};
  }
  if(!process.env.MONGODB_URI)throw new Error('MONGODB_URI is required for the explicitly requested read-only places snapshot');
  const client=new MongoClient(process.env.MONGODB_URI,{serverSelectionTimeoutMS:10000});
  try {
    await client.connect();
    const db=client.db(process.env.MONGODB_DB || 'andrewzc');
    const page=await db.collection('pages').findOne({key:'places'});
    if(!page)throw new Error('Canonical places page is missing');
    const entities=await db.collection('entities').find({list:'places'},
      {projection:{_id:0,list:1,key:1,name:1,country:1,countries:1,city:1,location:1}}).toArray();
    const timelinePolicy = await readAtlasBatchPolicy(db);
    return {entities,page,timelinePolicy};
  }finally{await client.close();}
}
export async function run(args) {
  try {
    const options=parseBatchOptions(args);
    const placeInput=await getPlaces(options),places=placeInput.entities;
    const overrides=options.policy?JSON.parse(await readFile(options.policy,'utf8')):{};
    const merged={...(placeInput.timelinePolicy || {}),...overrides};
    if(placeInput.timelinePolicy) {
      const exclusions=new Map((overrides.reviewedExclusions || []).map(row=>[`${row.source}:${row.id}`,row]));
      for(const row of placeInput.timelinePolicy.reviewedExclusions)exclusions.set(`${row.source}:${row.id}`,row);
      merged.reviewedExclusions=[...exclusions.values()];
    }
    const policy=loadPolicy(merged,options.gapHours);
    if(!Array.isArray(places) || !places.length)throw new Error('Places snapshot is empty or malformed');
    const local=new MongoClient('mongodb://127.0.0.1:27017',{serverSelectionTimeoutMS:5000});
    let shoebox,photos,sourceMappings;
    try {
      await local.connect();const db=local.db('photos');
      [shoebox,photos,sourceMappings]=await Promise.all([
        db.collection('shoebox').find({},{projection}).toArray(),db.collection('photos').find({},{projection}).toArray(),
        db.collection('shoeboxPlaces').find({reviewStatus:'reviewed'},{projection:{_id:0}}).toArray(),
      ]);
    }finally{await local.close();}
    console.log(`Read ${shoebox.length} Shoebox and ${photos.length} Photos metadata rows. Building local review output…`);
    // Process the whole stream before selecting the display window: no clipped batches or lost boundary context.
    const result=firstPass({shoebox,photos,places,sourceMappings,policy,from:options.from,to:options.to});
    const runId=new Date().toISOString().replaceAll(':','-')+'-'+randomUUID().slice(0,8);
    const staging=join(options.out,'.pending-'+runId),folder=join(options.out,runId);
    await mkdir(staging,{recursive:true});
    const json=async(name,value)=>writeFile(join(staging,name),JSON.stringify(value,null,2)+'\n');
    await writeFile(join(staging,'batches.ndjson'),result.batches.map(row=>JSON.stringify(row)).join('\n')+(result.batches.length?'\n':''));
    await json('summary.json',result.summary);await json('return-candidates.json',result.returns);
    await json('matches.json',result.matches);await json('duplicate-candidates.json',result.duplicateCandidates);
    await json('issues.json',result.issues);await json('catalog-issues.json',result.catalogIssues);
    await json('policy.json',policy);await json('places.snapshot.json',places);
    await json('places.page.json',placeInput.page);
    await json('manifest.json',{complete:true,createdAt:new Date().toISOString(),source:'local photos.shoebox + photos.photos',
      placeInput:options.places || 'explicit read-only Atlas snapshot',from:options.from,to:options.to,
      databaseWrites:false,windowSelection:'UTC bounds; whole batches overlap selection; diagnostics include full-stream context'});
    await rename(staging,folder);
    console.log(JSON.stringify(result.summary,null,2));console.log(`Review files: ${folder}`);
  }catch(error){console.error(`Timeline first pass failed: ${error.message}`);process.exitCode=1;}
}
