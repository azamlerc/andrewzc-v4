// timeline/evidence.js
//
// Turns local Shoebox and Photos cache rows into comparable observations, then
// links duplicates between the two libraries and applies source precedence.

import { photoDateExclusions, photoReviewSignals } from "../photos-cache.js";

const HOUR = 3600000;
const MAX_OFFSET_HOURS = 14;

const basename = name => String(name || "").split(/[\\/]/).at(-1).toLowerCase();

export function adapt(row, source, resolver, asOf) {
  const isShoebox = source === "shoebox";
  const date = row.localDate || row.date?.slice(0, 10);
  const parsed = row.takenAt instanceof Date ? +row.takenAt : Date.parse(row.takenAt || row.date);
  const precision = isShoebox ? row.precision : "second";
  const valid = Number.isFinite(parsed) && typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date);

  let start = parsed;
  let end = parsed;
  if (valid && isShoebox && precision !== "second") {
    start = Date.parse(date + "T00:00:00Z");
    const upper = new Date(start);
    if (precision === "day") upper.setUTCDate(upper.getUTCDate() + 1);
    else if (precision === "month") upper.setUTCMonth(upper.getUTCMonth() + 1);
    else if (precision === "year") upper.setUTCFullYear(upper.getUTCFullYear() + 1);
    else return { id: row.sourceId, source, excluded: ["unknown-date-precision"], valid: false };
    end = +upper;
  }

  // Untagged Shoebox photos stay in as dated-but-unlocated evidence.
  const blocked = isShoebox
    ? (row.exclusions || []).filter(reason => !["missing-geographic-tag", "conflicting-geographic-tags"].includes(reason))
    : [...(row.exclusionReasons || [])];
  blocked.push(...photoDateExclusions(row.date || date, asOf));
  if (row.sourceMissing) blocked.push("missing-from-source");
  if (!valid) blocked.push("unresolved-date");
  if (!isShoebox && row.timelineEligible === false && !blocked.length) blocked.push("excluded-in-source-cache");

  const located = valid
    ? (isShoebox ? resolver.shoebox(row) : resolver.photos(row))
    : { location: null, reason: "unresolved-date" };
  const id = isShoebox ? row.sourceId : row.uuid;
  if (typeof id !== "string" || !id) throw new Error(`Missing ${source} identity`);
  const width = isShoebox ? row.width : row.original_width || row.width;
  const height = isShoebox ? row.height : row.original_height || row.height;

  return {
    id, source, start, end, time: parsed, date, precision, valid,
    location: located.location,
    locationBasis: located.basis,
    issue: located.location ? null : located.reason,
    candidates: located.candidates || [],
    excluded: [...new Set(blocked)],
    filename: basename(isShoebox ? row.originalFilename : row.original_filename),
    dimensions: width > 0 && height > 0 ? [width, height].sort((a, b) => a - b).join("x") : null,
    photoId: isShoebox ? null : row.uuid,
    sources: [source],
    reviewSignals: isShoebox ? [] : photoReviewSignals(row),
    legacyOrdering: isShoebox && precision === "second",
  };
}

function signature(observation) {
  if (!observation.valid || !observation.filename || !observation.dimensions) return null;
  return JSON.stringify([observation.filename, observation.date, observation.dimensions]);
}

// Shoebox and Photos read the same EXIF clock but assumed different time zones
// at import, so true duplicates differ by a whole number of hours (mostly 5-7).
// Returns that offset when minutes and seconds agree within the tolerance.
export function wholeHourOffset(shoeboxTime, photosTime, toleranceSeconds) {
  const difference = photosTime - shoeboxTime;
  const hours = Math.round(difference / HOUR);
  if (Math.abs(hours) > MAX_OFFSET_HOURS) return null;
  return Math.abs(difference - hours * HOUR) <= toleranceSeconds * 1000 ? hours : null;
}

function indexBySignature(observations) {
  const map = new Map();
  for (const o of observations) {
    const key = signature(o);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(o);
  }
  return map;
}

export function combineSources(shoebox, photos, policy) {
  const photoById = new Map(photos.map(o => [o.id, o]));
  const shoeboxById = new Map(shoebox.map(o => [o.id, o]));
  if (photoById.size !== photos.length || shoeboxById.size !== shoebox.length) {
    throw new Error("Duplicate source IDs in input caches");
  }

  const paired = new Map();
  const usedPhotos = new Set();
  const matches = [];
  const candidates = [];

  function pair(s, p, basis, extra = {}) {
    if (paired.has(s.id) || usedPhotos.has(p.id)) {
      throw new Error("Duplicate match assignment; reviewed matches must be one-to-one");
    }
    paired.set(s.id, p);
    usedPhotos.add(p.id);
    matches.push({ shoebox: s.id, photos: p.id, basis, ...extra });
  }

  for (const link of policy.matches) {
    const s = shoeboxById.get(link.shoebox);
    const p = photoById.get(link.photos);
    if (!s || !p) throw new Error("Reviewed duplicate match references a missing source ID");
    pair(s, p, "reviewed-match");
  }

  const photosIndex = indexBySignature(photos);
  for (const [key, shoeboxRows] of indexBySignature(shoebox)) {
    const photosRows = photosIndex.get(key);
    if (!photosRows) continue;
    const a = shoeboxRows.filter(s => !paired.has(s.id));
    const b = photosRows.filter(p => !usedPhotos.has(p.id));
    if (!a.length || !b.length) continue;

    const unique = a.length === 1 && b.length === 1 && a[0].precision === "second" && b[0].precision === "second";
    const offset = unique ? wholeHourOffset(a[0].time, b[0].time, policy.photoMatchSeconds) : null;
    if (offset !== null) {
      pair(a[0], b[0], "unique-filename-day-dimensions-time", { offsetHours: offset });
    } else {
      candidates.push({
        signature: JSON.parse(key),
        shoeboxCount: a.length,
        photosCount: b.length,
        shoebox: a.slice(0, 10).map(s => s.id),
        photos: b.slice(0, 10).map(p => p.id),
        reason: "possible-duplicate-needs-review",
      });
    }
  }

  const combined = [];
  for (const s of shoebox) {
    const p = paired.get(s.id);
    if (!p) {
      combined.push(s);
      continue;
    }
    // Other-photographer evidence must not be laundered through an untagged Photos import.
    if (s.excluded.includes("other-photographer")) {
      combined.push({ ...s, photoId: p.photoId, sources: ["shoebox", "photos"] });
      continue;
    }
    // Shoebox wins time and place when usable: its local time is the corrected one.
    const usableS = s.valid && !s.excluded.length;
    const usableP = p.valid && !p.excluded.length;
    const timed = usableS ? s : usableP ? p : s;
    const located = usableS && s.location ? s : usableP && p.location ? p : timed;
    combined.push({
      ...timed,
      id: s.id,
      location: located.location,
      issue: located.issue,
      locationBasis: located.locationBasis,
      photoId: p.photoId,
      sources: ["shoebox", "photos"],
      reviewSignals: [...new Set([...(s.reviewSignals || []), ...(p.reviewSignals || [])])],
      excluded: usableS || usableP ? [] : [...new Set([...s.excluded, ...p.excluded])],
    });
  }
  // A loop, not push(...array): spreading ~330k Photos rows overflows the call stack.
  for (const p of photos) {
    if (!usedPhotos.has(p.id)) combined.push(p);
  }

  // Apply explicit review decisions to the canonical observation after matching,
  // so a copy in the other library cannot reintroduce excluded evidence.
  const canonicalById = new Map(combined.map((o, index) => [o.id, index]));
  const shoeboxForPhoto = new Map(matches.map(m => [m.photos, m.shoebox]));
  for (const entry of policy.reviewedExclusions || []) {
    const sourceIndex = entry.source === 'shoebox' ? shoeboxById : photoById;
    if (!sourceIndex.has(entry.id)) {
      throw new Error(`Reviewed exclusion references a missing ${entry.source} ID: ${entry.id}`);
    }
    const id = entry.source === 'photos' ? shoeboxForPhoto.get(entry.id) || entry.id : entry.id;
    const index = canonicalById.get(id);
    const observation = combined[index];
    combined[index] = {
      ...observation,
      excluded: [...new Set([...observation.excluded, 'reviewed-other-photographer'])],
    };
  }
  return { observations: combined, matches, candidates };
}
