#!/usr/bin/env node
// From andrewzc-v4: node migrations/migrate-route-countries.mjs [--dryrun]
// Writes by default. Uses only first/last stops and explicit exceptions.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COUNTRY_OVERRIDES = {
  'bruxelles-midi-milano-porta-garibaldi': ['IT', 'CH', 'DE', 'BE'],
};
const id = stop => JSON.stringify([stop.list, stop.key]);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function endpointReferences(routes) {
  const refs = new Map();
  for (const route of routes) {
    if (COUNTRY_OVERRIDES[route.key] || !Array.isArray(route.stops)) continue;
    for (const stop of [route.stops[0], route.stops.at(-1)]) {
      if (stop?.list && stop?.key) refs.set(id(stop), {list: stop.list, key: stop.key});
    }
  }
  return [...refs.values()];
}

function codes(point) {
  // Match entities: countries, when present, is the multi-country form.
  const values = point.countries != null && (!Array.isArray(point.countries) || point.countries.length) ? point.countries
    : point.country !== undefined ? [point.country] : [];
  if (!Array.isArray(values) || !values.length) throw new Error('missing country data');
  if (values.some(v => typeof v !== 'string' || !/^[A-Z]{2}(?:-[A-Z0-9]+)?$/.test(v))) {
    throw new Error('invalid country code (expected uppercase entity country codes)');
  }
  return values;
}

export function planMigration(routes, entities) {
  const index = new Map();
  for (const entity of entities) {
    const key = id(entity);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(entity);
  }
  const changes = [], skipped = [];
  let unchanged = 0;
  for (const route of routes) {
    try {
      let countries = COUNTRY_OVERRIDES[route.key];
      if (!countries) {
        if (!Array.isArray(route.stops) || route.stops.length < 2) throw new Error('fewer than two stops');
        const endpoints = [route.stops[0], route.stops.at(-1)];
        countries = [...new Set(endpoints.flatMap((stop, i) => {
          let point = stop;
          if (stop?.list && stop?.key) {
            const matches = index.get(id(stop)) || [];
            if (matches.length !== 1) throw new Error(`endpoint ${i + 1}: ${matches.length} matching entities`);
            point = matches[0];
          }
          try { return codes(point || {}); }
          catch (error) { throw new Error(`endpoint ${i + 1}: ${error.message}`); }
        }))];
      }
      const field = countries.length === 1 ? 'country' : 'countries';
      const other = field === 'country' ? 'countries' : 'country';
      const value = field === 'country' ? countries[0] : countries;
      if (JSON.stringify(route[field]) === JSON.stringify(value) && !own(route, other)) {
        unchanged++;
        continue;
      }
      // Guard against changes to the route between planning and writing.
      const filter = {_id: route._id, stops: route.stops};
      for (const key of ['country', 'countries']) filter[key] = own(route, key) ? route[key] : {$exists: false};
      changes.push({key: route.key, filter, update: {$set: {[field]: value}, $unset: {[other]: ''}}});
    } catch (error) { skipped.push({key: route.key, reason: error.message}); }
  }
  return {total: routes.length, unchanged, changes, skipped};
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(a => a !== '--dryrun')) throw new Error('Usage: node migrations/migrate-route-countries.mjs [--dryrun]');
  const apply = !args.includes('--dryrun');
  await import('dotenv/config');
  const {MongoClient, BSON} = await import('mongodb');
  const {mkdirSync, writeFileSync} = await import('node:fs');
  if (!process.env.MONGODB_URI) throw new Error('Missing MONGODB_URI');
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || 'andrewzc');
    const collection = db.collection('routes');
    const routes = await collection.find({}).toArray();
    const refs = endpointReferences(routes);
    const entities = [];
    // Query only endpoint identities, with a narrow projection; no embeddings.
    for (let i = 0; i < refs.length; i += 200) entities.push(...await db.collection('entities').find(
      {$or: refs.slice(i, i + 200)}, {projection: {list: 1, key: 1, country: 1, countries: 1}}
    ).toArray());
    const plan = planMigration(routes, entities);
    console.log(JSON.stringify({total: plan.total, changed: plan.changes.length,
      unchanged: plan.unchanged, skipped: plan.skipped.length, skippedRoutes: plan.skipped}, null, 2));
    if (!apply) {
      for (const change of plan.changes) console.log(JSON.stringify({key: change.key, ...change.update}));
      console.log('DRY RUN: no changes written. Run without --dryrun to write.');
      return;
    }
    // Save a complete BSON-preserving routes snapshot before touching the collection.
    mkdirSync('output', {recursive: true});
    const backup = `output/routes-before-country-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(backup, BSON.EJSON.stringify(routes, null, 2), {flag: 'wx'});
    console.log(`Backup: ${backup}`);
    if (plan.changes.length) {
      const result = await collection.bulkWrite(plan.changes.map(({filter, update}) => ({updateOne: {filter, update}})), {ordered: true});
      if (result.matchedCount !== plan.changes.length) throw new Error('Some routes changed concurrently; inspect and rerun');
      console.log(`Updated ${result.modifiedCount} routes.`);
    }
    const after = await collection.find({}).toArray();
    const remaining = planMigration(after, entities);
    if (remaining.changes.length) throw new Error('Verification failed: updates remain');
    console.log(`Verified: ${remaining.unchanged} classified routes; ${remaining.skipped.length} skipped unchanged.`);
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {console.error(error.message); process.exitCode = 1;});
}
