#!/usr/bin/env node
// Local cache only. Add date exclusions without another Photos export.
import { MongoClient, BSON } from 'mongodb';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { photoDateExclusions } from '../photos-cache.js';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--dryrun')) throw new Error('Usage: node migrations/exclude-implausible-photo-dates.js [--dryrun]');
const dryRun = args.includes('--dryrun'), asOf = new Date();
const client = new MongoClient('mongodb://127.0.0.1:27017', { serverSelectionTimeoutMS: 5000 });
try {
  await client.connect();
  const collection = client.db('photos').collection('photos'), candidates = [];
  const summary = { asOf: asOf.toISOString(), dryRun, affected: 0, alreadyExcluded: 0, modified: 0, reasons: {} };
  for await (const doc of collection.find({}, { projection: { uuid: 1, date: 1, exclusionReasons: 1, timelineEligible: 1 } })) {
    const reasons = photoDateExclusions(doc.date, asOf);
    if (!reasons.length) continue;
    for (const reason of reasons) summary.reasons[reason] = (summary.reasons[reason] || 0) + 1;
    if (doc.timelineEligible === false && reasons.every(reason => doc.exclusionReasons?.includes(reason))) summary.alreadyExcluded++;
    else candidates.push({ doc, reasons });
  }
  summary.affected = candidates.length;
  if (!dryRun && candidates.length) {
    const directory = resolve('output/photo-date-exclusions', asOf.toISOString().replaceAll(':', '-'));
    await mkdir(directory, { recursive: true });
    const prior = await collection.find({ _id: { $in: candidates.map(({ doc }) => doc._id) } }).toArray();
    await writeFile(join(directory, 'before.ejson.ndjson'), prior.map(doc => JSON.stringify(BSON.EJSON.serialize(doc, { relaxed: false }))).join('\n') + '\n');
    for (const { doc, reasons } of candidates) {
      const guard = { _id: doc._id, date: doc.date,
        exclusionReasons: 'exclusionReasons' in doc ? doc.exclusionReasons : { $exists: false },
        timelineEligible: 'timelineEligible' in doc ? doc.timelineEligible : { $exists: false } };
      const result = await collection.updateOne(guard, { $set: { timelineEligible: false }, $addToSet: { exclusionReasons: { $each: reasons } } });
      if (result.matchedCount !== 1) throw new Error('A candidate changed during date classification; rerun safely.');
      summary.modified += result.modifiedCount;
    }
    summary.output = directory;
    await writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  }
  console.log(JSON.stringify(summary, null, 2));
} finally { await client.close(); }
