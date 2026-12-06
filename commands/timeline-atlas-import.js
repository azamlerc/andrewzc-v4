import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { MongoClient, BSON } from 'mongodb';
import { buildAtlasPlan, importAtlasPlan } from '../timeline/atlas.js';

export function parseImportOptions(args) {
  const options = { input: null, drafts: [], decisions: null, apply: false, out: resolve('output/timeline-atlas-import') };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply') { options.apply = true; continue; }
    if (flag === '--dryrun') continue;
    if (!['--input', '--drafts', '--decisions', '--out'].includes(flag)) throw new Error(`Unknown import option ${flag}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--drafts') options.drafts.push(resolve(value));
    else options[flag.slice(2)] = resolve(value);
  }
  if (!options.input) throw new Error('--input is required');
  return options;
}

export async function run(args, { dryRun = false } = {}) {
  const options = parseImportOptions(args);
  const decisions = options.decisions ? JSON.parse(await readFile(options.decisions, 'utf8')) : [];
  const plan = await buildAtlasPlan({ ...options, decisions });
  const folder = join(options.out, plan.planHash);
  await mkdir(folder, { recursive: true });
  const exportFile = join(folder, 'plan.ejson');
  await writeFile(exportFile, BSON.EJSON.stringify(plan, { relaxed: false }) + '\n');
  const restored = BSON.EJSON.parse(await readFile(exportFile, 'utf8'));
  if (restored.planHash !== plan.planHash || restored.documents.batches.length !== plan.counts.batches) throw new Error('Plan snapshot verification failed');
  console.log(JSON.stringify({ generation: plan.planHash, counts: plan.counts, apply: options.apply && !dryRun, planFile: exportFile }, null, 2));
  if (!options.apply || dryRun) return { folder, plan };
  if (!process.env.MONGODB_URI) throw new Error('Atlas connection is not configured');
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const result = await importAtlasPlan(client.db(process.env.MONGODB_DB || 'andrewzc'), plan,
      { backupDirectory: join(folder, 'before-import') });
    await writeFile(join(folder, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
    return result;
  } finally { await client.close(); }
}
