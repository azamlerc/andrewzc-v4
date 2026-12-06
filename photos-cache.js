// Shared local Photos cache normalization and read rules. No network/model calls.
export const PHOTOS_CACHE_VERSION = 1;
export const PHOTO_ELIGIBILITY = { timelineEligible: { $ne: false }, sourceMissing: { $ne: true } };
const pick = (object, fields) => Object.fromEntries(fields.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
const firstString = (...values) => values.flat().find(value => typeof value === 'string' && value.trim()) || null;
const array = value => Array.isArray(value) ? value : [];

export function photoDateExclusions(date, asOf = new Date()) {
  if (typeof date !== 'string' || !/^\d{4}-/.test(date)) return [];
  const year = Number(date.slice(0, 4));
  if (year < 1978) return ['before-birth-year'];
  if (year > asOf.getUTCFullYear()) return ['future-capture-year'];
  return [];
}

// Provenance/transit clues, never automatic exclusions. Recompute on cached
// rows too, so a timeline run does not require another full Photos export.
export function photoReviewSignals(photo) {
  const signals = [];
  const source = String(photo.search_info?.source || '').replace(/[\u200e\u200f]/g, '').trim().toLowerCase();
  if (['messages', 'whatsapp', 'messenger', 'telegram', 'signal'].includes(source)) {
    signals.push('messaging-app-origin');
  }
  if (photo.syndicated) signals.push('shared-with-you');
  const airport = /airport|aéroport|aeropuerto|flughafen|aeroporto/i.test(String(photo.place?.name || ''));
  const aerial = array(photo.labels).some(label => ['aerial photography', 'wing', 'airplane cabin', 'aircraft cabin']
    .includes(String(label).toLowerCase()));
  if (airport && aerial) signals.push('airport-location-with-airborne-labels');
  return signals;
}

export function normalizePhoto(photo, library, asOf = new Date()) {
  if (typeof photo.uuid !== 'string' || !photo.uuid.trim()) throw new Error('Photo is missing a UUID');
  const date = typeof photo.date === 'string' ? photo.date : null;
  const validDate = date && /(?:Z|[+-]\d\d:\d\d)$/i.test(date) && Number.isFinite(Date.parse(date));
  const search = pick(photo.search_info || {}, ['city','state','country','country_code','region','continent','locality_names','neighborhoods','venues','landmarks','place_names','camera','source','file_type']);
  const exif = pick(photo.exif_info || {}, ['camera_make','camera_model','date','tzname','tzoffset']);
  const place = pick(photo.place || {}, ['address','address_str','name','names','country_code']);
  const hasCoordinates = typeof photo.latitude === 'number' && Number.isFinite(photo.latitude) && Math.abs(photo.latitude) <= 90
    && typeof photo.longitude === 'number' && Number.isFinite(photo.longitude) && Math.abs(photo.longitude) <= 180;
  const exclusionReasons = [];
  if (!validDate) exclusionReasons.push('invalid-or-offsetless-date');
  if (validDate) exclusionReasons.push(...photoDateExclusions(date, asOf));
  if (photo.screenshot) exclusionReasons.push('screenshot');
  if (photo.screen_recording) exclusionReasons.push('screen-recording');
  if (photo.intrash) exclusionReasons.push('in-trash');
  const browserSources = new Set(['safari','com.apple.safari','google chrome','chrome','com.google.chrome',
    'firefox','org.mozilla.firefox','microsoft edge','edge','com.microsoft.edgemac','brave','com.brave.browser','chromium']);
  if (browserSources.has(String(search.source || '').trim().toLowerCase())) exclusionReasons.push('browser-download');
  const flags = photoReviewSignals(photo);
  const name = firstString(photo.original_filename, photo.filename) || '';
  const camera = firstString(exif.camera_make, exif.camera_model, search.camera);
  if (!camera && (/\.(png|webp)$/i.test(name) || /png|webp/i.test(String(photo.uti || '')))) flags.push('camera-less-png-webp');
  if (!hasCoordinates && (photo.latitude != null || photo.longitude != null)) flags.push('invalid-or-incomplete-gps');
  const normalized = {
    uuid: photo.uuid, source: 'apple-photos', sourceLibrary: library, cacheVersion: PHOTOS_CACHE_VERSION,
    date, takenAt: validDate ? new Date(date) : null, localDate: validDate ? date.slice(0, 10) : null,
    tzoffset: photo.tzoffset ?? null, tzname: photo.tzname ?? null,
    original_filename: photo.original_filename ?? null, filename: photo.filename ?? null,
    width: photo.width ?? null, height: photo.height ?? null,
    original_width: photo.original_width ?? null, original_height: photo.original_height ?? null,
    fingerprint: photo.fingerprint ?? null, date_added: photo.date_added ?? null, date_modified: photo.date_modified ?? null,
    place, search_info: search, exif_info: exif,
    persons: array(photo.persons), labels: array(photo.labels), keywords: array(photo.keywords),
    city: firstString(place.address?.city, search.city),
    country: firstString(place.country_code, place.address?.iso_country_code, search.country_code),
    screenshot: !!photo.screenshot, screen_recording: !!photo.screen_recording, intrash: !!photo.intrash,
    shared: !!photo.shared, syndicated: !!photo.syndicated, shared_library: !!photo.shared_library,
    hidden: !!photo.hidden, burst: !!photo.burst, isphoto: photo.isphoto ?? null, ismovie: photo.ismovie ?? null,
    uti: photo.uti ?? null, sourceMissing: false,
    timelineEligible: !exclusionReasons.length, exclusionReasons, reviewFlags: flags,
  };
  if (hasCoordinates) normalized.location = { type: 'Point', coordinates: [photo.longitude, photo.latitude] };
  return normalized;
}

export function photoUpsert(photo) {
  const update = { $set: photo };
  if (!photo.location) update.$unset = { location: '' };
  return { updateOne: { filter: { uuid: photo.uuid }, update, upsert: true } };
}

// The fallback preserves chronological reads while a legacy cache is being enriched.
export function earliestNearbyPipeline(coords, radius) {
  return [
    { $geoNear: { near: { type: 'Point', coordinates: [coords.lon, coords.lat] }, spherical: true,
      distanceField: '_photoDistance', maxDistance: radius, query: PHOTO_ELIGIBILITY } },
    { $set: { _photoTakenAt: { $ifNull: ['$takenAt', { $convert: { input: '$date', to: 'date', onError: null, onNull: null } }] } } },
    { $match: { _photoTakenAt: { $ne: null } } },
    { $sort: { _photoTakenAt: 1, uuid: 1 } }, { $limit: 1 },
  ];
}
