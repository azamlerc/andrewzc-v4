// Conservative working-place resolution. All geometry and names are processed locally.
export const DEFAULT_POLICY = {
  gapHours: 72, maxReturnHours: 336, maxGpsKm: 5, gpsAmbiguityKm: 1, maxNamedGpsKm: 50, photoMatchSeconds: 2,
  aliases: [
    { country: 'NL', name: 'Den Haag', key: 'hague' },
    { country: 'NL', name: 'The Hague', key: 'hague' },
    { country: 'US', name: 'New York', key: 'new-york-city' },
  ],
  rollups: [{ country: 'NL', name: 'Delft', key: 'hague' }],
  countryAliases: { 'Czech Republic': 'CZ', 'United States of America': 'US', 'Canary Islands': 'ES-CN' },
  shoeboxMappings: [], matches: [], reviewedExclusions: [],
};
export const nameKey = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const locationKey = location => location?.level === 'city' && location.place?.key ? `places:${location.place.key}`
  : location ? `${location.level}:${location.country || ''}:${nameKey(location.name)}` : null;
export const point = location => location?.type === 'Point' && Array.isArray(location.coordinates)
  && location.coordinates.length === 2 && location.coordinates.every(Number.isFinite)
  && Math.abs(location.coordinates[0]) <= 180 && Math.abs(location.coordinates[1]) <= 90 ? location.coordinates : null;
export function distanceKm(a, b) {
  const rad = n => n * Math.PI / 180;
  const [lon1, lat1] = a, [lon2, lat2] = b;
  const h = Math.sin(rad(lat2-lat1)/2)**2 + Math.cos(rad(lat1))*Math.cos(rad(lat2))*Math.sin(rad(lon2-lon1)/2)**2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1,h)));
}
const withinCountry = (code, parent) => code === parent || code.startsWith(parent + '-');
const codes = entity => [...new Set([...(Array.isArray(entity.countries) ? entity.countries : []), entity.country].filter(Boolean))];
export function makeResolver(places, policy = DEFAULT_POLICY, sourceMappings = []) {
  if (!Array.isArray(places) || !places.length) throw new Error('A nonempty canonical places snapshot is required');
  const byKey = new Map(), names = new Map(), countryNames = new Map(), cityAliases = new Map();
  // "San Jose, CA" -> "san jose": the city field sometimes carries a state suffix.
  const cityName = value => typeof value==='string' ? nameKey(value.split(',')[0]) : '';
  const display = new Intl.DisplayNames(['en'], { type: 'region' });
  for (let a=65;a<=90;a++) for(let b=65;b<=90;b++) {
    const code=String.fromCharCode(a,b), label=display.of(code);
    if(label && label!==code && code!=='ZZ') {
      const key=nameKey(label);
      if(!countryNames.has(key))countryNames.set(key,code);
      else if(countryNames.get(key)!==code)countryNames.set(key,null);
    }
  }
  for(const code of new Set(places.flatMap(codes))) {
    if(/^[A-Z]{2}$/.test(code))countryNames.set(nameKey(display.of(code)),code);
  }
  for(const [label,code] of Object.entries(policy.countryAliases)) countryNames.set(nameKey(label),code);
  for (const entity of places) {
    if (!entity.key || (entity.list && entity.list !== 'places') || byKey.has(entity.key)) throw new Error('Invalid/duplicate canonical place key');
    byKey.set(entity.key,entity);
    for(const name of new Set([nameKey(entity.name),nameKey(entity.key)])) {
      if (!name) continue;
      if(!names.has(name)) names.set(name,[]);
      names.get(name).push(entity);
    }
    // A place whose own name starts with its city field is that city (Washington, D.C. -> "Washington",
    // Luxembourg City -> "Luxembourg"). Register the city name as an alias for parent-city lookups.
    const own=cityName(entity.city);
    if(own && (nameKey(entity.name).startsWith(own) || nameKey(entity.key).startsWith(own))) {
      if(!cityAliases.has(own)) cityAliases.set(own,[]);
      cityAliases.get(own).push(entity);
    }
  }
  function countryCode(value) {
    if(typeof value!=='string' || !value.trim()) return null;
    const upper=value.trim().toUpperCase();
    return /^[A-Z]{2}(?:-[A-Z0-9]+)?$/.test(upper) ? upper : countryNames.get(nameKey(value)) || null;
  }
  function lookup(name,country,aliases=true) {
    const exact=names.get(nameKey(name)) || [];
    // Aliases are off for Shoebox paths, where "New York" or "Washington" is the state.
    const mapped=aliases ? [...policy.aliases.filter(a=>nameKey(a.name)===nameKey(name) && (!country || a.country===country))
      .map(a=>byKey.get(a.key)).filter(Boolean),...(cityAliases.get(cityName(name)) || [])] : [];
    return [...new Map([...exact,...mapped].filter(e=>!country || codes(e).some(code => withinCountry(code, country))).map(e=>[e.key,e])).values()];
  }
  const cache = new Map(),catalogIssues=[];
  function working(entity, visiting=new Set()) {
    if(cache.has(entity.key)) return cache.get(entity.key);
    if(visiting.has(entity.key)) throw new Error(`City rollup cycle at ${entity.key}`);
    visiting.add(entity.key);
    let target=entity;
    const override=policy.rollups.find(r=>nameKey(r.name)===nameKey(entity.name) && codes(entity).includes(r.country));
    if(override) {
      target=byKey.get(override.key);
      if(!target || !codes(target).includes(override.country)) throw new Error(`Missing/incompatible rollup target ${override.key}`);
    } else if(entity.city && nameKey(entity.city)!==nameKey(entity.name)) {
      const allParents=[...new Map(codes(entity).flatMap(country=>lookup(entity.city.split(',')[0],country)).map(e=>[e.key,e])).values()];
      const parents=allParents.filter(e=>e.key!==entity.key);
      if(!parents.length && allParents.some(e=>e.key===entity.key)) {
        const self={level:'city',place:{list:'places',key:entity.key},name:entity.name,country:codes(entity).length===1?codes(entity)[0]:null};
        cache.set(entity.key,self);visiting.delete(entity.key);return self;
      }
      if(parents.length!==1) {
        catalogIssues.push({place:{list:'places',key:entity.key},reason:'unresolved-parent-city',city:entity.city});
        cache.set(entity.key,null);visiting.delete(entity.key);return null;
      }
      target=parents[0];
    }
    const resolved=target.key===entity.key ? { level:'city',place:{list:'places',key:entity.key},name:entity.name,
      country: codes(entity).length===1 ? codes(entity)[0] : null } : working(target,visiting);
    visiting.delete(entity.key); cache.set(entity.key,resolved); return resolved;
  }
  // Validate all rollups before processing source data.
  for(const entity of places) working(entity);
  function consensus(locations) {
    const unique=[...new Map(locations.filter(Boolean).map(l=>[locationKey(l),l])).values()];
    if(!unique.length) return {location:null,reason:'unresolved-location'};
    if(unique.length===1) return {location:unique[0]};
    const countries=[...new Set(unique.map(l=>l.country).filter(Boolean))];
    const cities=unique.filter(l=>l.level==='city');
    if(cities.length===1 && countries.length===1 && unique.every(l=>l.level==='city' || l.level==='country')) return {location:cities[0]};
    return {location:null,reason:'conflicting-location-evidence',candidates:unique};
  }
  function fromReference(reference) {
    if(reference?.list!=='places' || !byKey.has(reference.key)) return null;
    return working(byKey.get(reference.key));
  }
  function explicitLocation(value) {
    if(value?.place) return fromReference(value.place);
    if(value?.list==='places') return fromReference(value);
    if(['country','region'].includes(value?.level) && countryCode(value.country) && value.name) {
      return {level:value.level,country:countryCode(value.country),name:value.name};
    }
    return null;
  }
  const reviewed=new Map(sourceMappings.filter(m=>m.reviewStatus==='reviewed').map(m=>[String(m.id),m]));
  for(const mapping of policy.shoeboxMappings) reviewed.set(String(mapping.id),{...mapping,reviewStatus:'reviewed'});
  function shoebox(row) {
    const locations=[];let usedReviewedMapping=false;
    for(const category of row.sourcePlaceCategories || []) {
      const manual=reviewed.get(String(category.id));
      if(manual) {
        usedReviewedMapping=true;
        if(manual.ignore) continue;
        const location=explicitLocation(manual.location || manual.proposedPlace);
        if(!location) return {location:null,reason:'invalid-reviewed-source-mapping',category:category.id};
        locations.push(location); continue;
      }
      for(const path of category.geographicPaths || []) {
        // The first country-named element is the country. Later ones are towns or regions
        // that share a country's name (Luxembourg/Luxembourg, Djibouti/Djibouti).
        const index=path.findIndex(name=>countryNames.get(nameKey(name)));
        const country=index>=0 ? countryNames.get(nameKey(path[index])) : null;
        if(!country) continue;
        // All town candidates must agree. Never pick an arbitrary deepest name.
        // A town named after its country is often catalogued as "<Name> City" (Luxembourg City).
        const townLookup=name=>{
          const found=lookup(name,country,false);
          return found.length || countryNames.get(nameKey(name))!==country ? found : lookup(name+' City',country,false);
        };
        const entities=path.slice(index+1).flatMap(townLookup);
        const matches=entities.map(entity=>working(entity));
        if(entities.length && !matches.some(Boolean))return {location:null,reason:'unresolved-canonical-parent'};
        const result=consensus(matches);
        if(result.reason==='conflicting-location-evidence') return result;
        locations.push(result.location || {level:'country',country,name:path[index]});
      }
    }
    const resolved=consensus(locations);
    if(!usedReviewedMapping && row.place && row.locationResolution==='reviewed-area-rollup'
      && !resolved.candidates && (!resolved.location || resolved.location.level==='country')) {
      const cached=fromReference(row.place);
      if(cached && (!resolved.location || resolved.location.country===cached.country))return {location:cached,basis:'reviewed-area-rollup'};
    }
    return {...resolved,basis:'shoebox-geographic-hierarchy'};
  }
  function photos(row) {
    const countryHints=[row.country,row.search_info?.country_code,row.place?.country_code,row.place?.address?.iso_country_code]
      .map(countryCode).filter(Boolean);
    const countries=[...new Set(countryHints)];
    if(countries.length>1) return {location:null,reason:'conflicting-country-hints'};
    const country=countries[0] || null, coordinate=point(row.location);
    const cityHints=[row.city,row.search_info?.city,row.place?.address?.city].flat().filter(v=>typeof v==='string' && v);
    const named=cityHints.flatMap(name=>lookup(name,country));
    if(named.length) {
      const result=consensus(named.map(entity=>working(entity)));
      if(!result.location) return result;
      const pins=named.map(e=>point(e.location)).filter(Boolean);
      if(coordinate && pins.length && Math.min(...pins.map(pin=>distanceKm(pin,coordinate)))>policy.maxNamedGpsKm) {
        return {location:null,reason:'named-place-coordinate-conflict',candidates:[result.location]};
      }
      return {...result,basis:'photos-named-city'};
    }
    if(coordinate) {
      const nearest=new Map();
      for(const entity of places) {
        if(country && !codes(entity).some(code => withinCountry(code, country))) continue;
        const pin=point(entity.location);if(!pin)continue;
        const km=distanceKm(pin,coordinate);if(km>policy.maxGpsKm)continue;
        const location=working(entity);if(!location)continue;
        const key=locationKey(location);
        if(!nearest.has(key) || nearest.get(key).km>km)nearest.set(key,{location,km});
      }
      const ordered=[...nearest.values()].sort((a,b)=>a.km-b.km);
      if(ordered[0] && (!ordered[1] || ordered[1].km-ordered[0].km>=policy.gpsAmbiguityKm)) {
        return {location:ordered[0].location,basis:'coordinate-proximity',distanceKm:ordered[0].km,visitQualified:null};
      }
      if(ordered.length>1) return {location:null,reason:'ambiguous-nearby-places',candidates:ordered.map(r=>r.location)};
    }
    if(country) {
      const region=row.search_info?.state || row.search_info?.region || row.place?.address?.state_province;
      return {location:{level:region?'region':'country',country,name:region || (country.includes('-') ? Object.entries(policy.countryAliases).find(([,code])=>code===country)?.[0] || country : display.of(country))},basis:'photos-coarse-geography'};
    }
    return {location:null,reason:'unresolved-location'};
  }
  return {shoebox,photos,fromReference,catalogIssues};
}
