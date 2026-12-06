// Read completed local batch output and write a new local span review.
// No MongoDB, Photos, Atlas, model calls or network access.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { draftStays, spanPolicy, constrainReviewedStays } from '../timeline/spans.js';
import { MongoClient } from 'mongodb';
import { readAtlasTimeline } from '../timeline/atlas.js';

export function parseDraftOptions(args) {
  const options = { input: null, atlas: false, base: null, from: null, to: null, policy: null, out: resolve('output/timeline-draft') };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--atlas') { options.atlas = true; continue; }
    if (flag === '--dryrun') continue; // All runs are local proposals only.
    if (!['--input', '--base', '--from', '--to', '--policy', '--out'].includes(flag)) {
      throw new Error(`Unknown timeline draft option: ${flag}`);
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = ['--input', '--policy', '--out'].includes(flag) ? resolve(value) : value;
  }
  if (Boolean(options.input) === options.atlas || !options.base) throw new Error('Choose --input <completed batch directory> OR --atlas, and --base <place-key>');
  for (const field of ['from', 'to']) {
    const value = options[field];
    if (!value) continue;
    const date = new Date(value + 'T00:00:00Z');
    if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
      throw new Error(`Invalid --${field} date`);
    }
  }
  if (options.from && options.to && options.from >= options.to) throw new Error('--to must follow --from (exclusive)');
  return options;
}

const overlapsWindow = (first, last, lower, upper) => Date.parse(first) < upper && Date.parse(last) >= lower;
const day = value => value?.slice(0, 10) || '?';
const safe = value => String(value).replace(/[|\r\n]/g, ' ');

export function reviewMarkdown(result, summary) {
  const lines = [
    `# ${safe(summary.baseName)} stay proposals`, '',
    'Local proposals only. Dates are observed bounds, not arrival/departure dates or continuous physical presence.',
    'All proposals require review. A question marker means that additional unresolved evidence is present.', '',
    '| Observed from | Observed through | Base batches | Review | Boundary after |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const span of result.spans) {
    lines.push(`| ${span.firstLocalDate} | ${span.lastLocalDate} | ${span.baseBatchCount ?? '?'} | ${span.reviewStatus === 'reviewed' ? 'reviewed' : span.needsReview ? '?' : 'draft'} | ${safe(span.followingBoundaryReason || 'evidence ends')} |`);
  }
  lines.push('', '## Away windows and unresolved returns', '',
    '| Last base photo | First base photo back | Away evidence | Interpretation |',
    '| --- | --- | --- | --- |');
  for (const gap of result.gaps.filter(gap => gap.classification !== 'compatible-base-evidence')) {
    const destinations = gap.awayLocations.slice(0, 12).map(location => location.name).join(', ')
      + (gap.awayLocations.length > 12 ? `, … (${gap.awayLocations.length - 12} more)` : '');
    lines.push(`| ${day(gap.departureWindow.after)} | ${day(gap.returnWindow.by)} | ${safe(destinations || 'unresolved')} | ${safe(gap.classification)}${gap.needsReview ? ' (?)' : ''} |`);
  }
  lines.push('', 'Country runs and movement flags are in the companion JSON files. Country date spreads are not days spent.', '');
  return lines.join('\n');
}

export async function run(args) {
  const options = parseDraftOptions(args);
  let atlas = null;
  if (options.atlas) {
    if (!process.env.MONGODB_URI) throw new Error('Atlas connection is not configured');
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    try {
      await client.connect();
      atlas = await readAtlasTimeline(client.db(process.env.MONGODB_DB || 'andrewzc'));
    } finally { await client.close(); }
  }
  const json = async name => JSON.parse(await readFile(join(options.input, name), 'utf8'));
  const manifest = atlas ? { complete: true, from: null, to: null, source: 'Atlas', generation: atlas.state.activeGeneration } : await json('manifest.json');
  if (!manifest.complete) throw new Error('Input batch run is incomplete');
  // Require full history so date selection cannot manufacture stay boundaries.
  if (manifest.from || manifest.to) throw new Error('Drafting needs an unwindowed batch run; select draft dates with --from/--to');
  const text = atlas ? atlas.batches.map(row => JSON.stringify(row)).join('\n')
    : await readFile(join(options.input, 'batches.ndjson'), 'utf8');
  const batches = atlas ? atlas.batches : text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const keys = new Set();
  for (const batch of batches) {
    if (!batch.key || keys.has(batch.key) || !Number.isFinite(Date.parse(batch.first))
      || !Number.isFinite(Date.parse(batch.last)) || Date.parse(batch.last) < Date.parse(batch.first)
      || !/^\d{4}-\d\d-\d\d$/.test(batch.firstLocalDate || '')
      || !/^\d{4}-\d\d-\d\d$/.test(batch.lastLocalDate || '')) {
      throw new Error('Invalid or duplicate batch input');
    }
    keys.add(batch.key);
  }
  const places = atlas ? atlas.places : await json('places.snapshot.json');
  const barriers = atlas ? atlas.barriers : await json('issues.json');
  const policy = spanPolicy(options.policy ? JSON.parse(await readFile(options.policy, 'utf8')) : atlas?.policy || {});
  const all = draftStays({ batches, places, baseKey: options.base, barriers, policy });
  const continuity = (atlas?.decisions || []).filter(row => row.kind === 'stay-continuity').map(row => ({
    ...row, key: row._id, kind: 'stay', reviewStatus: 'reviewed',
  }));
  const constrained = constrainReviewedStays(all.spans, [...(atlas?.reviewedSpans || []), ...continuity]);
  all.spans = constrained.spans;
  const lower = options.from ? Date.parse(options.from + 'T00:00:00Z') : -Infinity;
  const upper = options.to ? Date.parse(options.to + 'T00:00:00Z') : Infinity;
  const selected = {
    spans: all.spans.filter(span => overlapsWindow(span.observedFirst, span.observedLast, lower, upper)),
    gaps: all.gaps.filter(gap => overlapsWindow(gap.departureWindow.after, gap.returnWindow.by, lower, upper)),
    movements: all.movements.filter(issue => overlapsWindow(issue.before.last, issue.after.first, lower, upper)),
    countryRuns: all.countryRuns.filter(run => overlapsWindow(run.observedFirst, run.observedLast, lower, upper)),
    reviewConflicts: constrained.conflicts.filter(issue => overlapsWindow(issue.proposal.observedFirst, issue.proposal.observedLast, lower, upper)),
  };
  const summary = {
    base: options.base, baseName: all.spans[0].name, from: options.from, to: options.to,
    inputBatches: batches.length, allStayProposals: all.spans.length,
    selectedStayProposals: selected.spans.length,
    proposalsWithUnresolvedEvidence: selected.spans.filter(span => span.needsReview).length,
    selectedReturnWindows: selected.gaps.length,
    internationalSplits: selected.gaps.filter(gap => gap.classification === 'multi-day-international-absence').length,
    movementFlags: selected.movements.length, countryRuns: selected.countryRuns.length,
    source: atlas ? 'Atlas' : 'local snapshot', reviewedBoundaryConflicts: selected.reviewConflicts.length,
    note: 'Contextual stay proposals only. No home inference, physical-presence totals, established journeys or database writes.',
  };
  const runId = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`;
  await mkdir(options.out, { recursive: true });
  const pending = join(options.out, `.pending-${runId}`), output = join(options.out, runId);
  await mkdir(pending);
  const write = (name, value) => writeFile(join(pending, name), JSON.stringify(value, null, 2) + '\n');
  await write('stays.json', selected.spans);
  await write('return-windows.json', selected.gaps);
  await write('movement-review.json', selected.movements);
  await write('country-runs.json', selected.countryRuns);
  await write('review-conflicts.json', selected.reviewConflicts);
  await write('policy.json', policy);
  await write('summary.json', summary);
  await writeFile(join(pending, 'review.md'), reviewMarkdown(selected, summary));
  await write('manifest.json', {
    complete: true, input: options.atlas ? 'Atlas' : options.input,
    inputBatchSha256: createHash('sha256').update(text).digest('hex'),
    inputManifest: manifest, databaseWrites: false, policy,
    evidenceSelection: 'Process all batches first; retain whole proposals overlapping the requested window.',
    scope: 'Local contextual-stay proposals; source may be authoritative Atlas. This command never writes to Atlas.',
  });
  await rename(pending, output);
  console.log(JSON.stringify(summary, null, 2));
  console.log(`Review files: ${output}`);
  return { output, summary };
}
