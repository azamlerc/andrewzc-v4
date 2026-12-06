// commands/photos-shoebox-tags.js
//
// Writes Shoebox categories into photo files as keywords, so Apple Photos can
// search them after import. Early photos have no GPS, so the Shoebox category
// hierarchy (Places/North America/United States/New Mexico/Santa Fe) is the
// only record of where they were taken.
//
// Reads the Shoebox database (Photos.sbox, a Core Data SQLite file) read-only
// and walks the files under <folder>/<year>/ on disk. For each file it finds
// the matching ZPHOTO row(s), collects every category the photo is in, and
// expands each into its full ancestor chain. Written tags:
//
//   IPTC:Keywords, XMP-dc:Subject   flat, de-duplicated, alphabetical names
//                                   (what Shoebox itself wrote; what Photos reads)
//   XMP-lr:HierarchicalSubject      "Places|Europe|Italy|Veneto|Venice" paths
//   XMP-xmp:Rating                  Shoebox star rating (1-5), when set
//
// Photos rated 4 or 5 stars also get a "4Star" / "5Star" keyword. Photos does
// not import star ratings, so after import a Smart Album matching either
// keyword finds them to select and mark as Favorites. ("Favorite" itself
// is avoided: searching for it in Photos finds the Favorite flag instead.)
//
// Existing values of those three tags are replaced (the database is the source
// of truth; older Shoebox runs left stale names). Files whose tags already match
// are left untouched. File modification dates are preserved.
//
// Category rules, matching what Shoebox wrote:
//   - names use ZLONGNAME when set ("Andrew Hallock" rather than "Andrew")
//   - abstract top-level roots are not keywords (Places, People, Things, Styles)
//   - Dates, Trash, Unfiled, Imported and Discs subtrees are skipped entirely
//   - aliases: a category also gets the ancestor chains of each of its aliases,
//     and a photo linked to an alias is treated as linked to the original
//   - Places/Our Cities/<City> also gets the chain of the one other Places
//     category with the same name (Our Cities/Den Haag → Europe/…/Den Haag)
//
// Only <folder>/<year>/ is touched. Concert days were moved out to a sibling
// Concerts folder and are never written; they are counted in the report.
//
// Usage:
//   node andrewzc.js photos shoebox-tags --db <Photos.sbox> --folder <Shoebox dir>
//        --years <2008 | 2008-2010 | early> [--jobs N] [--dryrun] [--verbose]
//
// --jobs runs that many exiftool processes in parallel, one folder each
// (default 1: on the X9 drive, 4 jobs wrote about half as fast as 1).
//
// A JSON report (files not in the DB, DB photos not found, errors) is written
// to output/shoebox-tags/<years>-<timestamp>.json.

import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_ROOTS = new Set(["Dates", "Trash", "Unfiled", "Imported", "Discs"]);
const WRITABLE = new Set([".jpg", ".jpeg", ".tif", ".tiff", ".png", ".dng", ".heic", ".nef", ".cr2", ".orf", ".psd"]);
const EARLY = "Early Photos";
// Keywords for Shoebox star ratings: Photos ignores XMP Rating, so these let a
// Smart Album (Keyword is 4Star / 5Star) find them to mark as Favorites.
const STAR_KEYWORDS = { 4: "4Star", 5: "5Star" };

// ── Arguments ────────────────────────────────────────────────────────────────

function parseArgs(args) {
  const opts = { dryRun: false, verbose: false, jobs: 1 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--db") opts.db = args[++i];
    else if (a === "--folder") opts.folder = args[++i];
    else if (a === "--years") opts.years = args[++i];
    else if (a === "--dryrun" || a === "--test") opts.dryRun = true;
    else if (a === "--verbose") opts.verbose = true;
    else if (a === "--jobs") opts.jobs = Math.max(1, Math.min(16, Number(args[++i]) || 1));
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.db || !opts.folder || !opts.years) {
    throw new Error("Usage: photos shoebox-tags --db <Photos.sbox> --folder <Shoebox dir> --years <2008|2008-2010|early> [--dryrun] [--verbose]");
  }
  return opts;
}

function parseYears(spec) {
  if (/^early$/i.test(spec)) return [EARLY];
  const m = spec.match(/^(\d{4})(?:-(\d{4}))?$/);
  if (!m) throw new Error(`Bad --years "${spec}" (use 2008, 2008-2010 or early)`);
  const from = Number(m[1]), to = Number(m[2] ?? m[1]);
  if (to < from) throw new Error(`Bad --years range "${spec}"`);
  return Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
}

// ── Categories ───────────────────────────────────────────────────────────────

function loadCategories(db) {
  const rows = db.prepare(
    "SELECT Z_PK pk, ZNAME name, ZLONGNAME longName, ZPARENT parent, ZALIAS alias, ZORIGINAL original, ZISABSTRACT abstract FROM ZCATEGORY"
  ).all();
  const byPk = new Map(rows.map(r => [r.pk, r]));
  const aliasesOf = new Map();
  for (const r of rows) {
    if (r.alias === 1 && r.original) {
      if (!aliasesOf.has(r.original)) aliasesOf.set(r.original, []);
      aliasesOf.get(r.original).push(r);
    }
  }
  const root = rows.find(r => r.parent == null && r.name === "Categories");
  const places = rows.find(r => r.parent === root?.pk && r.name === "Places");
  const ourCities = rows.find(r => r.parent === places?.pk && r.name === "Our Cities");
  return { byPk, aliasesOf, rootPk: root?.pk, placesPk: places?.pk, ourCitiesPk: ourCities?.pk };
}

// Ancestor chain from the top-level root down to pk (excluding "Categories").
function chainOf(cats, pk) {
  const chain = [];
  const seen = new Set();
  let c = cats.byPk.get(pk);
  while (c && c.pk !== cats.rootPk && !seen.has(c.pk)) {
    seen.add(c.pk);
    chain.unshift(c);
    c = cats.byPk.get(c.parent);
  }
  return chain;
}

function displayName(c) {
  return (c.longName && c.longName.trim()) || (c.name ?? "").trim();
}

function makeResolver(cats) {
  const memo = new Map();

  // Our Cities/<City> → the one other Places category with the same name.
  const bridge = new Map();
  if (cats.ourCitiesPk) {
    for (const city of cats.byPk.values()) {
      if (city.parent !== cats.ourCitiesPk) continue;
      const matches = [...cats.byPk.values()].filter(o =>
        o.pk !== city.pk && o.name === city.name && o.alias !== 1 &&
        chainOf(cats, o.pk)[0]?.pk === cats.placesPk &&
        !chainOf(cats, o.pk).some(a => a.pk === cats.ourCitiesPk));
      if (matches.length === 1) bridge.set(city.pk, matches[0].pk);
    }
  }

  // Returns { names:Set, paths:Set } for one category, following aliases.
  function resolve(pk, visiting = new Set()) {
    if (memo.has(pk)) return memo.get(pk);
    const empty = { names: new Set(), paths: new Set() };
    if (visiting.has(pk)) return empty;
    visiting.add(pk);

    let cat = cats.byPk.get(pk);
    if (cat?.alias === 1 && cat.original && cats.byPk.has(cat.original)) {
      const r = resolve(cat.original, visiting);
      memo.set(pk, r);
      return r;
    }

    const chain = chainOf(cats, pk);
    if (!chain.length || SKIP_ROOTS.has(chain[0].name)) {
      memo.set(pk, empty);
      return empty;
    }

    const out = { names: new Set(), paths: new Set() };
    chain.forEach((c, i) => {
      if (!(i === 0 && c.abstract === 1)) out.names.add(displayName(c));
    });
    out.paths.add(chain.map(displayName).join("|"));

    chain.forEach((c, i) => {
      // Aliases of any category in the chain place it elsewhere too: the
      // alias's parent paths, continued with this chain from c downwards.
      const fromHere = chain.slice(i).map(displayName).join("|");
      for (const a of cats.aliasesOf.get(c.pk) ?? []) {
        if (a.parent == null) continue;
        const r = resolve(a.parent, visiting);
        r.names.forEach(n => out.names.add(n));
        r.paths.forEach(p => out.paths.add(`${p}|${fromHere}`));
      }
      if (bridge.has(c.pk)) {
        const below = chain.slice(i + 1).map(displayName).join("|");
        const r = resolve(bridge.get(c.pk), visiting);
        r.names.forEach(n => out.names.add(n));
        r.paths.forEach(p => out.paths.add(below ? `${p}|${below}` : p));
      }
    });

    visiting.delete(pk);
    memo.set(pk, out);
    return out;
  }

  return resolve;
}

// ── Photos ───────────────────────────────────────────────────────────────────

// Normalises a ZPATH (relative "Shoebox/2008/…" or an old absolute
// "/Volumes/Media/Photos/Shoebox/2008/…") to "<year>/<rest>", lower-cased.
function normaliseKey(zpath) {
  const m = zpath?.match(/(?:^|\/)Shoebox\/((?:\d{4}|Early Photos)\/.+)$/);
  return m ? m[1].toLowerCase() : null;
}

function loadPhotos(db, years) {
  const wanted = new Set(years.map(y => y.toLowerCase()));
  // Joined in JS: the join table's untyped columns make SQLite scan it in full
  // for every photo row instead of using its index.
  const catsByPhoto = new Map();
  for (const j of db.prepare("SELECT Z_3PHOTOS photo, Z_2CATEGORIES1 cat FROM Z_2PHOTOS").all()) {
    if (j.photo == null || j.cat == null) continue;
    const pk = Number(j.photo);
    if (!catsByPhoto.has(pk)) catsByPhoto.set(pk, []);
    catsByPhoto.get(pk).push(Number(j.cat));
  }
  const rows = db.prepare("SELECT Z_PK pk, ZPATH path, ZRATING rating FROM ZPHOTO WHERE ZPATH LIKE '%Shoebox/%'").all();
  const photos = new Map(); // key → { paths:Set, cats:Set }
  for (const r of rows) {
    const key = normaliseKey(r.path);
    if (!key || !wanted.has(key.split("/")[0])) continue;
    if (!photos.has(key)) photos.set(key, { paths: new Set(), cats: new Set(), rating: 0 });
    const p = photos.get(key);
    p.paths.add(r.path);
    const rating = Number(r.rating) || 0;
    if (rating >= 1 && rating <= 5 && rating > p.rating) p.rating = rating;
    for (const c of catsByPhoto.get(Number(r.pk)) ?? []) p.cats.add(c);
  }
  return photos;
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue; // AppleDouble ._*, .ShoeboxTags, ..tmp-*
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

// ── exiftool (stay_open) ─────────────────────────────────────────────────────

class ExifTool {
  constructor() {
    this.proc = spawn("exiftool", ["-stay_open", "True", "-@", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    this.n = 0;
    this.out = "";
    this.err = "";
    this.pending = null;
    this.proc.stdout.setEncoding("utf8").on("data", d => { this.out += d; this.check(); });
    this.proc.stderr.setEncoding("utf8").on("data", d => { this.err += d; this.check(); });
  }

  check() {
    const p = this.pending;
    if (!p) return;
    const so = this.out.indexOf(`{ready${p.n}}`);
    const se = this.err.indexOf(`{done${p.n}}`);
    if (so === -1 || se === -1) return;
    const stdout = this.out.slice(0, so);
    const stderr = this.err.slice(0, se);
    this.out = this.out.slice(so + `{ready${p.n}}`.length).replace(/^\r?\n/, "");
    this.err = this.err.slice(se + `{done${p.n}}`.length).replace(/^\r?\n/, "");
    this.pending = null;
    p.resolve({ stdout, stderr: stderr.trim() });
  }

  run(args) {
    if (args.some(a => /[\r\n]/.test(a))) throw new Error("exiftool argument contains a newline");
    const n = ++this.n;
    return new Promise(resolve => {
      this.pending = { n, resolve };
      this.proc.stdin.write([...args, "-echo4", `{done${n}}`, `-execute${n}`].join("\n") + "\n");
    });
  }

  async close() {
    this.proc.stdin.write("-stay_open\nFalse\n");
    await new Promise(r => this.proc.on("close", r));
  }
}

const asList = v => (v == null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const sameSet = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const sorted = s => [...s].sort(collator.compare);

async function readExisting(et, files) {
  const { stdout } = await et.run(["-j", "-charset", "iptc=UTF8", "-IPTC:Keywords", "-XMP-dc:Subject", "-XMP-lr:HierarchicalSubject", "-XMP-xmp:Rating", ...files]);
  const map = new Map();
  if (!stdout.trim()) return map;
  for (const r of JSON.parse(stdout)) {
    map.set(path.resolve(r.SourceFile), {
      keywords: asList(r.Keywords),
      subject: asList(r.Subject),
      hier: asList(r.HierarchicalSubject),
      rating: r.Rating ?? null,
    });
  }
  return map;
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function run(rawArgs) {
  const opts = parseArgs(rawArgs);
  const years = parseYears(opts.years);
  const folder = path.resolve(opts.folder);
  const concertsFolder = path.join(path.dirname(folder), "Concerts");

  if (!fs.existsSync(opts.db)) throw new Error(`Database not found: ${opts.db}`);
  if (!fs.existsSync(folder)) throw new Error(`Folder not found: ${folder}`);

  const db = new DatabaseSync(opts.db, { readOnly: true });
  const cats = loadCategories(db);
  const resolve = makeResolver(cats);
  const photos = loadPhotos(db, years);
  db.close();

  console.log(`\n📷 Shoebox tags — ${years.join(", ")}${opts.dryRun ? "  (dry run)" : ""}`);
  console.log(`   ${photos.size} photos in the database for these years\n`);

  const report = {
    years, db: opts.db, folder, dryRun: opts.dryRun, startedAt: new Date().toISOString(),
    counts: { files: 0, starred: 0, written: 0, unchanged: 0, noCategories: 0, notInDb: 0, unsupported: 0, errors: 0, dbNotOnDisk: 0, dbInConcerts: 0 },
    notInDb: [], noCategories: [], unsupported: [], errors: [], dbMissing: [], samples: [],
  };
  const C = report.counts;
  const seenKeys = new Set();
  const ets = Array.from({ length: opts.jobs }, () => new ExifTool());

  // One folder: decide what each file should carry, read what it has, write the difference.
  async function processDir(et, dirFiles, tally) {
    const plans = [];
    for (const file of dirFiles) {
      C.files++;
      const rel = path.relative(folder, file);
      const key = rel.split(path.sep).join("/").toLowerCase();
      const ext = path.extname(file).toLowerCase();
      const photo = photos.get(key);
      if (photo) seenKeys.add(key);
      if (!WRITABLE.has(ext)) { C.unsupported++; report.unsupported.push(rel); continue; }
      if (!photo) { C.notInDb++; report.notInDb.push(rel); continue; }

      const names = new Set(), paths = new Set();
      for (const pk of photo.cats) {
        const r = resolve(pk);
        r.names.forEach(n => n && names.add(n));
        r.paths.forEach(p => p && paths.add(p));
      }
      const rating = photo.rating;
      if (STAR_KEYWORDS[rating]) { names.add(STAR_KEYWORDS[rating]); C.starred++; }
      if (!names.size && !rating) { C.noCategories++; report.noCategories.push(rel); continue; }
      plans.push({ file, rel, keywords: sorted(names), hier: sorted(paths), rating });
    }
    if (!plans.length) return;

    const existing = await readExisting(et, plans.map(p => p.file));
    for (const p of plans) {
      const ex = existing.get(path.resolve(p.file)) ?? { keywords: [], subject: [], hier: [], rating: null };
      const ratingOk = !p.rating || Number(ex.rating) === p.rating;
      if (ratingOk && sameSet(sorted(ex.keywords), p.keywords) && sameSet(sorted(ex.subject), p.keywords) && sameSet(sorted(ex.hier), p.hier)) {
        C.unchanged++;
        continue;
      }
      if (report.samples.length < 25) report.samples.push({ file: p.rel, before: ex.keywords, after: p.keywords, hierarchical: p.hier, rating: p.rating || undefined });
      if (opts.verbose) console.log(`    ${p.rel}: ${p.keywords.join(", ")}${p.rating ? `  ★${p.rating}` : ""}`);

      if (opts.dryRun) { C.written++; tally.n++; continue; }

      const args = ["-charset", "iptc=UTF8", "-IPTC:CodedCharacterSet=UTF8", "-P", "-overwrite_original", "-m",
        "-IPTC:Keywords=", "-XMP-dc:Subject=", "-XMP-lr:HierarchicalSubject="];
      for (const k of p.keywords) args.push(`-IPTC:Keywords=${k}`, `-XMP-dc:Subject=${k}`);
      for (const h of p.hier) args.push(`-XMP-lr:HierarchicalSubject=${h}`);
      if (p.rating) args.push(`-XMP-xmp:Rating=${p.rating}`);
      args.push(p.file);

      const { stdout, stderr } = await et.run(args);
      if (/\b1 image files? updated/.test(stdout)) {
        C.written++; tally.n++;
        if (stderr) report.errors.push({ file: p.rel, warning: stderr });
      } else {
        C.errors++;
        report.errors.push({ file: p.rel, error: (stderr || stdout).trim() });
        console.log(`\n    ✗ ${p.rel}: ${(stderr || stdout).trim()}`);
      }
    }
  }

  try {
    for (const year of years) {
      const files = walk(path.join(folder, year)).sort();
      if (!files.length) { console.log(`  ${year}: no files on disk`); continue; }

      // Group by directory; each worker takes whole folders from the queue.
      const byDir = new Map();
      for (const f of files) {
        const d = path.dirname(f);
        if (!byDir.has(d)) byDir.set(d, []);
        byDir.get(d).push(f);
      }
      const queue = [...byDir.values()];
      const tally = { n: 0 };
      const verb = opts.dryRun ? "to write" : "written";
      await Promise.all(ets.map(async et => {
        while (queue.length) {
          await processDir(et, queue.shift(), tally);
          process.stdout.write(`\r  ${year}: ${tally.n} ${verb} …   `);
        }
      }));
      process.stdout.write(`\r  ${year}: ${tally.n} ${verb}        \n`);
    }
  } finally {
    await Promise.all(ets.map(et => et.close()));
  }

  // DB photos for these years that weren't found under the folder.
  for (const [key, p] of photos) {
    if (seenKeys.has(key)) continue;
    if (fs.existsSync(path.join(concertsFolder, ...key.split("/"))) || existsCaseInsensitive(concertsFolder, key)) {
      C.dbInConcerts++;
    } else {
      C.dbNotOnDisk++;
      report.dbMissing.push([...p.paths][0]);
    }
  }

  report.finishedAt = new Date().toISOString();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const outDir = path.join(here, "..", "output", "shoebox-tags");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${opts.years.replace(/\s+/g, "_")}-${report.startedAt.replace(/[:.]/g, "-")}${opts.dryRun ? "-dryrun" : ""}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  console.log(`
  Files on disk          ${C.files}
  4/5 star photos        ${C.starred}
  ${opts.dryRun ? "Would write" : "Written"}            ${C.written}
  Already up to date     ${C.unchanged}
  No usable categories   ${C.noCategories}
  Not in database        ${C.notInDb}
  Unsupported type       ${C.unsupported}
  Errors                 ${C.errors}

  DB photos in Concerts  ${C.dbInConcerts}  (skipped)
  DB photos not on disk  ${C.dbNotOnDisk}

  Report: ${path.relative(process.cwd(), outFile)}
`);
}

// exFAT/APFS are usually case-insensitive, but don't rely on it.
const dirCache = new Map();
function existsCaseInsensitive(base, key) {
  let dir = base;
  for (const part of key.split("/")) {
    if (!dirCache.has(dir)) {
      try { dirCache.set(dir, fs.readdirSync(dir)); } catch { dirCache.set(dir, []); }
    }
    const entries = dirCache.get(dir);
    const hit = entries.find(e => e.toLowerCase() === part);
    if (!hit) return false;
    dir = path.join(dir, hit);
  }
  return true;
}
