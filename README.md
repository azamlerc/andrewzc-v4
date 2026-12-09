# andrewzc-v4

Unified CLI for the andrewzc.net MongoDB database.

## Setup

```bash
cp .env.example .env
# fill in MONGODB_URI and OPENAI_API_KEY
npm install
```

## Usage

```bash
node andrewzc.js <command> [args] [options]
node andrewzc.js --help
```

## Commands

### Backfill locations from legacy coordinates

```bash
node andrewzc.js location backfill --dryrun  # preview the whole entities collection
node andrewzc.js location backfill           # apply across all lists/pages
node andrewzc.js location backfill bridges   # restrict to one list key
```

Only entities with an absent or null `location` and an existing `coords` field
are examined. Valid latitude/longitude strings become GeoJSON Points with
`[longitude, latitude]` coordinates. Decimal and DMS strings are supported.
Unknown/empty values are skipped; invalid values are reported without guessing.
Existing locations and legacy `coords` are preserved. Writes recheck the source
coordinates and missing location to protect concurrent edits. No enrichment or
external lookup runs. `--dryrun` (also `--test`) reports without writing.
Run again after applying: zero candidates means no convertible records remain.

### Entity location storage

`location` is the only supported location field: a GeoJSON Point with numeric
`[longitude, latitude]` coordinates, or null when unknown. Imports/upserts must
supply GeoJSON (a JSON object in JSON files, a JSON-encoded `location` cell in CSV).
Legacy `coords` input is rejected. Existing database `coords` values remain
untouched during the observation period; only `location backfill` reads them.
The existing `no-coords` page tag still disables location enrichment.

### Enrichment

The enrichment pipeline cascades name → link → location → city → reference.
Steps can be run individually or all at once.

```bash
node andrewzc.js enrich set-link <list>           # name → Wikipedia link
node andrewzc.js enrich set-location <list>         # link → coordinates
node andrewzc.js enrich set-city <list>           # location → nearest city
node andrewzc.js enrich set-reference <list>      # city → reference
node andrewzc.js enrich run <list>                # full cascade in sequence
```

`enrich set-location` options: `--test` (report only), `--dryrun` (preview). Missing/null locations are eligible; unsuccessful lookups leave location unset.

### Fill cities by searching outward

```bash
node andrewzc.js enrich set-city-from-cities --dryrun          # preview all cities
node andrewzc.js enrich set-city-from-cities                    # apply all cities
node andrewzc.js enrich set-city-from-cities brussels --dryrun # preview one city key
node andrewzc.js enrich set-city-from-cities brussels          # apply one city
```

For each source entity in `cities`, search eligible lists within **20 km**, sharing the
radius used by `enrich set-city`. Only entities whose `city` field is absent are
eligible; existing values, including null and empty strings, remain untouched.
Candidates need an indexed GeoJSON `location` (the existing location 2dsphere index).
The city’s display name is written to `city`; reference and other fields are unchanged.
Targets on `places`, `all-cities`, and `cities` are excluded, including in dry runs.
The `cities` list still supplies the source cities. Exclusions are checked again when writing.

With all cities, overlapping matches go to the nearest source city, with the city key
breaking exact-distance ties. With a city key, only that city’s radius participates:
nearby entities get that city even if another city is closer. An unknown city key or
invalid selected city fails without writes; an all-cities run reports and skips cities
without valid names/Point locations. Writes preserve concurrent changes to city/location.
`--dryrun` (also `--test`) performs the searches and reports assignments without writing.

### Keys

```bash
node andrewzc.js keys rekey <list> [--dryrun]     # regenerate keys from page tags
```

When a rekeyed entity would clash with an existing one, the two are merged
using per-field rules (longer wikiSummary wins, GeoJSON locations within 0.001° are
compatible, URL-decoded links compared, props deep-merged).

### Props

```bash
node andrewzc.js props update <list> <file.json> [--dryrun]
node andrewzc.js props merge <main-list> <detail-list> [--dryrun]
node andrewzc.js props cleanup <canonical-page> [--dryrun]
node andrewzc.js props update-schema <list>
node andrewzc.js props delete <list> <prop>
node andrewzc.js props rename <list> <old-prop> <new-prop>
node andrewzc.js props make-numeric <list> <prop>
```

`props update` expects `{ "entity-key": { "prop": value, ... }, ... }`.
`props merge` merges a detail list (e.g. `metro-prices`) into props of a main list (e.g. `metros`).
`props rename` supports dot notation: `props rename countries left-to-right.prefix left-to-right.year`.
`props make-numeric` handles `$`, `K`, and `M` suffixes.

Run `node andrewzc.js props cleanup stations --dryrun` to preview a cleanup.
The command finds direct `propertyOf` pages and writes their complete legacy
documents to `backup/stations/<run>/<detail-page>.json` in the current directory,
one MongoDB Extended JSON document per line. Each run uses a separate directory.
The files can be read by `mongoimport` for the `entities` collection. Dry runs
write backups and report eligibility without writing to MongoDB.

Deletion requires a unique canonical match with the relevant page prop. The
command checks the legacy key, the canonical page’s key rules, names, city or
reference, and links. Missing or ambiguous matches and records still used by a
route or a downstream detail page are reported and retained. Running without
`--dryrun` verifies the saved backups, rechecks eligibility in a transaction,
and deletes the verified legacy records by list and document ID.

Reviewed exceptions live in `commands/data/props-cleanup/<canonical-page>.json`.
Each entry lists the SHA-256 hash of the legacy document ID, detail page, legacy key, canonical key,
and optional variant name. The command still checks for a unique target and
the relevant prop or variant before marking a reviewed row eligible.

### Wikipedia / Embeddings

```bash
node andrewzc.js wiki load [list]                 # fetch summaries + embeddings
node andrewzc.js wiki clear <list> [--junk-only]  # clear all wiki data
node andrewzc.js wiki clear-embeddings <list>     # clear only embeddings (keep summaries)
node andrewzc.js wiki clear-embeddings --all      # clear embeddings across all lists
```

After `wiki clear-embeddings`, re-running `wiki load` regenerates embeddings
without hitting Wikipedia again.

### Stats

```bash
node andrewzc.js stats completion                 # visited/total % for all lists
node andrewzc.js stats links                      # Wikipedia link language breakdown
```

### Upsert

```bash
node andrewzc.js upsert <file.csv|json> [list]
```

Reads a CSV or JSON file and upserts each entity with full enrichment:
key computation, Wikipedia link search, coord fetching, city lookup, reference derivation.

For CSV, use dot-notation headers for nested fields (`props.year`, `icons.0`).
JSON can be an array or a key→entity object (legacy andrewzc.net format).
The `key` field must NOT be present — it is computed from `name`/`reference`/`country`.

### Images

```bash
node andrewzc.js image upload <list> <key> <file...>
```

Uploads one or more local images to the website image bucket using the API's
presigned upload flow. The CLI logs into the API, allocates the next numbered
filenames for the entity, converts each source image to JPEG, generates a
square `600x600` thumbnail, uploads both, then calls the API to append the
filenames to the entity's `images` array.

Examples:

```bash
node andrewzc.js image upload hamburgers bareburger image.heic
node andrewzc.js image upload hamburgers bareburger IMG_1234.HEIC IMG_1235.HEIC
node andrewzc.js image upload hamburgers bareburger IMG_*.HEIC
```

Globs are practical and supported. In normal shell usage, `zsh` expands
wildcards before invoking the script. The command also expands glob patterns
itself, so quoted patterns work too.

Add these variables to `.env`:

```bash
ANDREWZC_API_BASE=https://api.andrewzc.net
ANDREWZC_ADMIN_SESSION=...
```

`ANDREWZC_ADMIN_SESSION` should be the raw value of the `admin_session` cookie
from `api.andrewzc.net`. If you prefer, the command can still fall back to:

```bash
ANDREWZC_ADMIN_USERNAME=...
ANDREWZC_ADMIN_PASSWORD=...
```

### Photos

Refresh the local Apple Photos metadata cache from Terminal (osxphotos 0.77+
and Terminal’s Photos library access are required):

```bash
node andrewzc.js photos export --full
node andrewzc.js photos export --since 2026-05-01
node andrewzc.js photos export --full --reconcile
node andrewzc.js photos export --since 2026-11-01 --dryrun
```

Run `--full` first to enrich existing records and include photos without
coordinates. The default without `--full` or `--since` is also a full refresh.
`--since` is an inclusive **capture-date** window, not an import/edit watermark:
use periodic full refreshes to pick up older imports and corrections.

This command reads a UUID/year inventory, queries metadata by capture year,
then upserts local `photos.photos` by stable `uuid`, protected by a unique index.
It preserves legacy fields and adds actual BSON `takenAt`, original filename,
dimensions, import/edit dates, camera information, and named-place/source data.
Existing duplicate/missing UUIDs stop the import rather than being merged silently.
Missing coordinates clear stale cached `location`; valid coordinates include
Wi-Fi/location-services estimates, not just satellite GPS. Named places and
dated photos without coordinates are retained. No original media is exported.

Screenshots, screen recordings, explicitly browser-sourced downloads and trashed
items have `timelineEligible: false`. Missing coordinates/camera metadata alone
do not exclude a photo. Camera-less PNG/WEBP files get review flags, since their
extension alone does not establish that they were downloaded. The existing
`photos set-dates` and `photos suggest` queries respect exclusion/missing flags
and order chronologically, including older records not yet enriched.

Dates before Andrew’s birth year (1978) or after the refresh’s current year are
also excluded, with original dates retained. To apply these date rules to an
already-exported local cache without reading Photos again:

```bash
node migrations/exclude-implausible-photo-dates.js --dryrun
node migrations/exclude-implausible-photo-dates.js
```

The migration adds exclusion flags only, preserves other reasons, saves affected
records as EJSON before updating, and is safe to rerun. It does not delete photos
or attempt to correct dates.

Each write run saves a BSON-preserving cache snapshot and compact year files under
`output/photos-export/<run>/`, with a `run.json` summary; local `photos.runs`
records completion/failure. Final inventory reconciliation must succeed before a
run is complete. Interrupted runs may have applied earlier chunks; rerun safely.
`--dryrun` reads and validates metadata and writes preview files, but does not
change MongoDB records/indexes. `--library "<path>"` selects a Photos library and
`--out "<directory>"` changes the output root. Mixing libraries in one cache is rejected.

`--reconcile` is full-run-only and optionally marks cached UUIDs absent from the
verified complete inventory as `sourceMissing: true`; it never deletes records.
Recent/failed runs never mark absent records missing. Reappearing UUIDs clear the
flag. A nonempty cache cannot be reconciled against an empty inventory. No Atlas
or model calls are used: the only database connection is local MongoDB at
`127.0.0.1:27017`. The osxphotos version check over the network is disabled.

The timeline’s Shoebox extractor reads the source SQLite library read-only and
exports all photo metadata under `output/timeline-shoebox` by default:

```bash
node migrations/import-shoebox.js
node migrations/import-shoebox.js --write-local
node migrations/import-shoebox.js --scope den-haag
node --test migrations/import-shoebox.test.js
```

`--write-local` additionally upserts source records into local `photos.shoebox`
and updates draft mapping proposals in `photos.shoeboxPlaces`, preserving
reviewed mappings. It snapshots both prior local collections as canonical EJSON
before writes. It never connects to Atlas or changes either photo library.
The default source is `~/Pictures/Photos.sbox`; `--source` and `--out` override
the source file and output directory. `--scope den-haag` includes Delft under
Andrew’s timeline rollup and defaults to `output/timeline-den-haag`. No scope
creates batches/spans or matches Apple Photos duplicates.

`photos.ndjson` includes every source photo row with `eligible` and exclusion
reasons. `summary.json` contains counts, observed days, yearly coverage and
observation gaps; `issues.json` lists ineligible candidates for review;
`places.json` contains mapping proposals; `categories.json` contains only the
safe category identity/name/parent/alias fields; `manifest.json` records
source/rule metadata. `eligible` means usable date and non-conflicting geographic
evidence; `batchReady` also requires a resolved working place. Most source places
still need town/region/country matching. Original geographic paths are preserved,
including reverse aliases. Den Haag buildings and Delft roll up to `places/hague`;
other towns are not guessed. Conflicts/missing tags remain available for review,
and other-photographer photos are ineligible. Creation times order category dates
only under the documented Amsterdam convention. No media, passwords or complete
source table dumps are exported. All processing uses local files and local
MongoDB; there are no model calls or external network requests in this extractor.

```bash
node andrewzc.js photos export-album <AlbumName> <list> [--force] [--no-import] [import-album options...]
node andrewzc.js photos import-album <list> [album-json] [--radius <m>] [--originals <dir>] [--resume]
node andrewzc.js photos set-dates <list> [--key <key>] [--radius <m>] [--dryrun]
node andrewzc.js photos suggest <list> [--start <key>] [--radius <m>]
```

`export-album` is the one command to run for a new album. It wraps `osxphotos`
(requires it on PATH — `pipx install osxphotos`) to produce a JSON metadata
dump and a folder of full-resolution originals for a named Photos album, then
chains straight into `import-album` with the right paths already filled in —
the JSON file and originals folder are internal plumbing between the two
steps, not something to manage by hand. Pass `--no-import` to stop after the
export instead of continuing; any other flags (`--radius`, `--resume`, ...)
are forwarded through to `import-album`.

If `<list>.json` already exists from a previous run, it asks whether to
re-query Photos or keep the existing file and skip straight to exporting
originals (`--force` skips that prompt and always re-queries).

`import-album`'s `<album-json>` and `--originals` both default from `<list>`
to what `export-album` writes (`import-progress/<list>.json` and
`import-progress/<list>-originals/`), so `node andrewzc.js photos
import-album urinals` is enough on its own — pass them explicitly only to
use something else. It clusters the album's photos by location and calendar
day (a revisit on a different day is its own cluster, so it never re-uploads
an earlier visit's photos), and for each cluster prompts interactively for a
name (suggesting Photos place names, nearby entities already in the DB, and
the AI caption), then creates the entity — setting GeoJSON `location` from
the cluster's GPS, `dateVisited` from the photo date, and the country flag
icon from reverse-geocoded country — and uploads the photos. Progress is
saved after each cluster, so `--resume` picks up where you left off. Run it
directly (rather than via `export-album`) to resume a session or re-process
an export you already have.

`set-dates` and `suggest` are unrelated to a specific album: they query a
**local** MongoDB `photos.photos` collection (the broader cache refreshed by
`photos export`) to backfill
`dateVisited` or surface unlinked photos for existing entities on any list.
See `andrewzc-context/album-import-workflow.md` for the full walkthrough.

Example:

```bash
node andrewzc.js photos export-album Urinals urinals
```

### Timeline first pass — local review outputs

`timeline batch` was reviewed and fixed by Claude, then run on the source caches.
It writes new local review files, never source-cache updates or Atlas
batches/spans/journeys. Full-history and pilot outputs are documented in the
context repository’s `timeline/STATUS.md`.

Choose a canonical place snapshot or explicitly fetch one read-only:

```bash
node andrewzc.js timeline batch --places output/places.snapshot.json --from 2004-01-01 --to 2012-01-01
node andrewzc.js timeline batch --atlas-places --from 2004-01-01 --to 2012-01-01
node --test tests/timeline-batch.test.js
```

The snapshot is an array of `places` entities, or `{ entities, page }`, with
`key`, `name`, `country`/`countries`, `city`, and GeoJSON `location`. Include the
page’s notes/schema for review. `--atlas-places` explicitly reads page/entity
metadata using the existing `MONGODB_URI`/`MONGODB_DB`; no private photo records
are sent to Atlas. With `--places`, all reads/processing stay local. The two
photo inputs always come from local `photos.shoebox` and `photos.photos`.

The first pass resolves working geography, conservatively matches cross-source
duplicates, and groups chronological observations into compact batches. Filename,
same civil day, dimensions and a unique whole-hour clock offset of at most 14 hours
with minutes/seconds agreeing within two seconds are required for automatic
matching; weaker/ambiguous groups remain review candidates.
Matched imports prefer usable Shoebox geography. Other-photographer exclusions
follow a matched import, while a browser-downloaded copy does not erase a valid
own original. Country-only evidence is retained at country level. Unlocated photos
never split batches; their counts are reported separately. Coarse dates attach to
compatible same-place timed evidence. Different places at exactly the same timestamp
are reported as unordered evidence, preserving counts and avoiding invented journeys
or duplicate batch keys. A few hundred concert photos produce one same-place batch.

`--policy <json>` overrides `timeline/locations.js` defaults; `--gap-hours <n>`
overrides the provisional 72-hour evidence-gap threshold; `--out <directory>`
changes the output root. Initial coordinate-only matching uses a 5 km radius,
1 km ambiguity margin and a 50 km named-place/coordinate consistency threshold.
These are pilot settings for review, not established rules. Policy arrays replace
their defaults. Aliases and rollups are identity/grouping configuration (including
the reviewed Delft → Den Haag choice), separate from excursion classification.
Reviewed source mappings use `{ id, location: { place: { list, key } } }`, or a
coarse `{ level, country, name }`; `{ id, ignore: true }` ignores a thematic tag.
Reviewed duplicate pairs use `{ shoebox: "shoebox:<id>", photos: "<uuid>" }`.

The algorithm processes the complete stream before selecting whole batches
overlapping `[--from, --to)`, so window boundaries never truncate batches. Output
folders under `output/timeline-batch/` contain `batches.ndjson`, `summary.json`,
`matches.json`, `duplicate-candidates.json`, `issues.json`, `catalog-issues.json`,
`return-candidates.json`, policy/place snapshots and a manifest. Diagnostics and
matching files cover the complete source stream; selected batches and return
cues overlap the requested window. Issue IDs are bounded samples. Batches store
no photo-ID arrays, only optional actual first/last Photos identifiers. Unresolved
duplicate candidates can still inflate first-pass photo counts; counts do not
measure duration or determine a stay.

Return cues describe general repeated-place patterns, including multi-stop
excursions. Their features include transition windows, observed time away,
local-calendar spread, coarse-time flags and known straight-line distances between
representative place points. These are observation bounds/features, not exact
absence duration, route distance or proof of an overnight. Names are labels, not
classification inputs. Human examples guide later general span-grouping rules;
no destination-specific day-trip/overnight exceptions or learned classifier are
installed by this first pass. All cues leave `interruptsStay: null` for discussion.

Review entry points: `commands/timeline-batch.js`, `timeline/locations.js`,
`timeline/evidence.js`, `timeline/batches.js`, and `tests/timeline-batch.test.js`.

## Architecture

```
andrewzc-v4/
  andrewzc.js       — entry point and command dispatcher
  database.js       — MongoDB operations (open/close per call; CLI pattern)
  utilities.js      — pure functions: simplify, computeKey, parseCoords, etc.
  commands/
    enrich-set-link.js
    enrich-set-location.js
    enrich-set-city.js
    enrich-set-reference.js
    enrich-run.js
    keys-rekey.js
    props-update.js
    props-merge.js
    props-update-schema.js
    props-delete.js
    props-rename.js
    props-make-numeric.js
    wiki-load.js
    wiki-clear.js
    wiki-clear-embeddings.js
    stats-completion.js
    stats-links.js
    upsert.js
    image-upload.js
```

### Shared code with andrewzc-api

`wiki.js` lives in `andrewzc-api/` and is imported by v4 using a relative path:
```js
import { getLocationFromUrl } from "../../andrewzc-api/wiki.js";
```

`utilities.js` in this folder is the canonical version of the shared pure functions.
`andrewzc-api/utils.js` should import from here for any functions they share
(simplify, computeKey, etc.) — or be kept in sync manually.

`database.js` in each project is intentionally different: the API uses a persistent
connection pool (correct for a server), while v4 opens/closes per call (correct for CLI).
# andrewzc-v4

Timeline pilot authorship review: a `--policy` JSON file can contain `reviewedExclusions`, an array of `{ "source": "shoebox", "id": "shoebox:123", "reason": "Andrew identified another photographer" }` records (`source` can also be `photos`, with its UUID). These are explicit source-record exclusions, applied after duplicate matching to both copies. Missing IDs fail the run. Keep this policy when rerunning; there are no built-in bans on destinations or people appearing in photos. This local review input does not write review decisions to Atlas.

### Timeline contextual stay drafts

`timeline draft` reads a **completed, unwindowed** batch output directory and
writes new local review files. It does not access MongoDB, Photos, Atlas, a model
or the network. Use `--from`/`--to` here to select whole contextual proposals after
processing the full input, preserving boundary context.

```sh
node andrewzc.js timeline draft --input output/timeline-batch/<full-run> --base hague --from 2005-04-01 --to 2005-11-15
node --test tests/timeline-batch.test.js tests/timeline-draft.test.js
```

`--base` is an existing `places` key, not an inferred home relationship. Output
includes `stays.json`, `return-windows.json`, `movement-review.json`,
`country-runs.json`, `review.md`, policy, summary and an input-hash manifest.
Dates on stays are `observedFirst`/`observedLast`, **not** arrival/departure dates.
No records are ready for automatic Atlas publication or physical-presence totals.

The provisional default splits multi-day international absence proposals when
foreign observations span at least three local calendar dates. This operational
threshold is for review, not a universal interpretation of Andrew’s word
“several.” Same-day domestic returns can overlap a stay; short international and
multi-day domestic visits retain unresolved continuity. Conflicting evidence is
flagged and never automatically discarded. Gaps longer than 14 days separate
evidence episodes without asserting absence. Coarse observations in the same
country do not imply departure from the base city. Country runs preserve country
changes, including returns, and report observed date spreads rather than days spent.

`--policy <json>` overrides positive numerical settings in `timeline/spans.js`.
Distant city transitions are screened at 1,200 km/h plus a provisional 30-minute
allowance for legs over 200 km. Place coordinates are reference points: flags
may reflect borrowed images, stale airport locations or clock offsets as well
as errors. Nothing is deleted or automatically re-dated. `--out` selects another
local output root; `--dryrun` has the same local-proposals-only behavior.

Existing Photos cache rows are also checked for review signals at batch time:
messaging-app origin, Shared with You, and airport locations accompanied by
Apple airborne labels. Batches store signal counts and endpoint signals; draft
movement review distinguishes possible received-media conflicts from possible
retained airport locations. These are review cues, not new exclusions. The same
signals are saved as `reviewFlags` by future Photos exports.

### Atlas timeline: authoritative working data

Atlas became authoritative on 24 November 2026. The initial import includes all
4,986 batches, 28 current stay drafts, country observation runs, return cues,
duplicate links/candidates, chronology/location issues and agreed review decisions.
Core collections are `batches`, `spans`, `journeys`; the supporting `timeline`
collection holds configuration, decisions, diagnostics and import state. The
`journeys` collection is empty because dated physical journeys have not yet been
generated. Raw photo caches remain local.

Use Atlas for ongoing analysis:

```sh
node andrewzc.js timeline draft --atlas --base hague --from 2005-04-01 --to 2005-07-02
```

This reads current Atlas batches and places, and respects reviewed stay records
and continuity decisions. Conflicting automatic envelopes go to
`review-conflicts.json`, not a competing active proposal. Existing source/timing
flags remain visible even when continuity is reviewed. It writes local review
files; it does not replace Atlas spans. Offline `--input` mode remains available
for experiments, and is labelled as a snapshot rather than authoritative data.

`timeline batch --atlas-places` now also reads the authoritative batch policy and
live reviewed source exclusions from Atlas. Local policy files cannot remove
those exclusions. New batch outputs are still local proposals until reconciled
with Atlas; running a local command does not silently reset live decisions.

`timeline atlas-import --input <full-run> --drafts <draft-run> ...
--decisions <review-decisions.json>` prepares a canonical EJSON import plan;
`--apply` publishes it. This is a **one-time bootstrap**. It writes and verifies a
pre-import snapshot, uses a transaction and records completion after count checks.
Repeating the same import is a no-op; a different local generation is refused once
Atlas is authoritative. Further refresh publication needs reconciliation rather
than another blind import. The plan hash and backup are under
`output/timeline-atlas-import/`.

Date fields use BSON Date; local-day/precision fields stay explicit. Draft stay
bounds remain observations rather than exact arrivals/departures. Public entity
and route collections are untouched, and no public timeline API has been added.
`timeline/state:timeline` counts describe the initial imported records (the state
record itself is extra); use live queries for current counts after repairs.

The normal `backup` command now includes all four timeline collections with
canonical EJSON dates, preserving future review edits for restoration.

### Hierarchical timeline cleanup

`timeline cleanup` reads the current Atlas timeline, previews sparse A–B–A noise
removal and contextual home/trip hierarchy generation, and writes local review
artifacts. `--apply` snapshots the four timeline collections and applies changes
in a transaction after a source-hash concurrency check. Original records are
archived, not deleted; reviewed spans are protected. An unchanged rerun is a no-op.

```sh
node andrewzc.js timeline cleanup
node andrewzc.js timeline cleanup --apply
node --test tests/timeline-cleanup.test.js
```

The active policy is `timeline/config:timeline.cleanupPolicy`; optional
`--policy <json>` overrides numerical settings. Dense/sparse thresholds, evidence
gaps and home inference are provisional and configurable. The business-purpose
rule is a reviewed Atlas record; it covers Israel, India and Southampton in GB,
without changing the US namesake. A one-time `--business-evidence <json>` imports
source-named Southampton observations; later runs use the persisted evidence.

Span hierarchy fields are `level`, `parentKey`, `childKeys`, `activity`,
`tripType`, `purpose`, `modes` and review/uncertainty fields. Home relationships
are separate from at-home contexts. Destinations/excursions sit below larger
trips/stays; brief travel between homes can be a transition, with no vacation
inference. Observation envelopes are not a physical presence chain, and nested
span durations must not be added together. The admin read UI/API live in the
site/API repositories; they are not deployed by this CLI.
