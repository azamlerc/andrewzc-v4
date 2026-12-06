import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

function convertMetroExport(data, scope) {
  function project([lon,lat]) {
    const [west, south] = origin;
    return [(lon-west)*111195*longitudeScale,(lat-south)*111195];
  }
  function encodeName(value) {
    return String(value || "").normalize("NFKD").toLowerCase().replace(/\p{Diacritic}/gu,"").trim();
  }
  function pointSegmentSquared(p,a,b) {
    const dx=b[0]-a[0],dy=b[1]-a[1],t=dx||dy?Math.min(1,Math.max(0,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy))):0;
    return (p[0]-a[0]-dx*t)**2+(p[1]-a[1]-dy*t)**2;
  }
  function length(points) {
    return points.slice(1).reduce((sum,p,i)=>sum+Math.hypot(p[0]-points[i][0],p[1]-points[i][1]),0);
  }
  function simplify(coords,points) {
    const seen=new Set([0,coords.length-1]), pending=[[0,coords.length-1]];
    while(pending.length){
      const [a,b]=pending.pop(); let distance=80, split=-1;
      for(let i=a+1;i<b;i++){
        const d=pointSegmentSquared(points[i],points[a],points[b]);
        if(d>distance){distance=d;split=i;}
      }
      if(split>=0){seen.add(split);pending.push([a,split],[split,b]);}
    }
    const result=[];
    for(const i of [...seen].sort((a,b)=>a-b)){
      const p=coords[i].map(n=>Number(n.toFixed(5)));
      if(!result.length || result.at(-1)[0]!==p[0] || result.at(-1)[1]!==p[1])result.push(p);
    }
    return result;
  }
  function distinctParts(lines) {
    const size=120, threshold=70, segments=new Map(), accepted=[];
    function storePart(part) {
      const first=part.points;
      accepted.push(part);
      for(let i=1;i<first.length;i++){
        const [a,b]=[first[i-1],first[i]];
        for(let x=Math.floor(Math.min(a[0],b[0])/size);x<=Math.floor(Math.max(a[0],b[0])/size);x++){
          for(let y=Math.floor(Math.min(a[1],b[1])/size);y<=Math.floor(Math.max(a[1],b[1])/size);y++){
            const key=x+","+y;
            if(!segments.has(key))segments.set(key,[]);
            segments.get(key).push([a,b]);
          }
        }
      }
    }
    function covered(p){
      const [x,y]=p.map(n=>Math.floor(n/size));
      for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++){
        if((segments.get((x+dx)+","+(y+dy))||[]).some(([a,b])=>pointSegmentSquared(p,a,b)<=threshold*threshold))return true;
      }
      return false;
    }
    const used=new Set();
    for(const line of lines){
      if(!accepted.length){storePart(line);used.add(line.name);continue;}
      const uncovered=line.points.map(p=>!covered(p));
      let offset=0;
      while(offset<uncovered.length){
        if(!uncovered[offset]){offset++;continue;}
        let end=offset+1;
        while(end<uncovered.length&&uncovered[end])end++;
        const a=Math.max(0,offset-1),b=Math.min(line.points.length,end+1);
        const points=line.points.slice(a,b);
        if(points.length>=2&&length(points)>=250){
          storePart({coords:line.coords.slice(a,b),points,name:line.name});
          used.add(line.name);
        }
        offset=end;
      }
    }
    return {parts:accepted,names:[...used]};
  }
  const input=(data.features||[]).filter(f=>["LineString","MultiLineString"].includes(f.geometry?.type));
  const origin=input[0]?.geometry.type==="LineString"?input[0].geometry.coordinates[0]:input[0]?.geometry.coordinates[0]?.[0];
  if(!origin)throw new Error("Missing geometry");
  const longitudeScale=Math.cos(origin[1]*Math.PI/180);
  const routes=[],checks=[], matched=new Set();
  for(const [key,selector] of Object.entries(scope.lines)){
    const lines=[], colors = new Set(), labels=new Set(), relationIds=new Set();
    for(const [i,f] of input.entries()){
      const p=f.properties||{},ref=String(p.ref||""),name=p.name||"";
      if(!(selector.ref||[]).includes(ref))continue;
      if(selector.name&&!(new RegExp(selector.name,"i").test(name)))continue;
      if(matched.has(i))throw new Error("A service is associated with two lines: "+name);
      matched.add(i); labels.add(name);
      if (Number.isSafeInteger(p.osmRelation)) relationIds.add(p.osmRelation);
      const color=String(p.stroke||p.colour||"").toLowerCase();
      if(/^#[\da-f]{6}$/.test(color))colors.add(color);
      const parts=f.geometry.type==="LineString"?[f.geometry.coordinates]:f.geometry.coordinates;
      for(const coords of parts){
        if(coords.length<2||coords.some(p=>p.length<2||p.some(x=>!Number.isFinite(x))||Math.abs(p[0])>180||Math.abs(p[1])>90))
          throw new Error("Invalid geometry for "+name);
        const horizontal=coords.map(p=>[p[0],p[1]]);
        const points=horizontal.map(project), km=length(points)/1000;
        if(km>200||points.some(p=>Math.hypot(...p)>150000))throw new Error("Geometry outside expected metro system: "+name);
        lines.push({coords:horizontal,points,km,name});
      }
    }
    const color=selector.color||scope.color||(colors.size===1?[...colors][0]:null);
    if(!lines.length||!color){checks.push({key,issue:!lines.length?"missing service":"missing or conflicting colors",colors:[...colors]});continue;}
    lines.sort((a,b)=>b.km-a.km||encodeName(a.name).localeCompare(encodeName(b.name)));
    const chosen=distinctParts(lines);
    const parts=chosen.parts.map(x=>simplify(x.coords,x.points)).filter(p=>p.length>=2);
    if(!parts.length)throw new Error("No usable track for "+key);
    const mode = scope.mode || "metro";
    const routePrefix = mode === "metro" ? scope.system : scope.system + "-" + mode;
    routes.push({key:routePrefix+"-line-"+key,name:scope.name+" "+(selector.label||key.toUpperCase()),
      mode,system:scope.system,style:{color},
      geometry:{type:parts.length===1?"LineString":"MultiLineString",coordinates:parts.length===1?parts[0]:parts},
      source:{type:scope.sourceType||"openstreetmap",export:scope.url,...(relationIds.size?{relations:[...relationIds]}:{}),alternatives:[...labels],included:chosen.names,timestamp:scope.modified||null}});
    checks.push({key,color,variants:lines.length,parts:parts.length,chosen:chosen.names});
  }
  return {routes,checks,unmatched:input.filter((_,i)=>!matched.has(i)).map(f=>[f.properties?.ref,f.properties?.name])};
}

const scopes=JSON.parse(await readFile(new URL(process.env.RAIL_SCOPE_FILE || "completed-metro-scopes.json",import.meta.url),"utf8"));
const systems=process.argv.slice(2);
if(!systems.length) throw Error("Usage: node migrations/normalize-metro-exports.mjs <system> [<system> ...]");
const folder=process.env.RAIL_OUTPUT_DIR || "output/metro-exports";
await mkdir(folder,{recursive:true});
for(const system of systems){
  try{
    const scope=scopes[system];
    if(!scope) throw Error("Unknown system");
    const mirrors=["https://cdn.organicmaps.app/subway/","https://maps.mail.ru/osm/tools/subways/latest/"];
    const slugs=system==="washington"?[scope.slug,"washington_d_c","washington,_d.c."]:[scope.slug];
    let input,url,modified,last;
    if (process.env.RAIL_SOURCE_DIR) {
      input = JSON.parse(await readFile(join(process.env.RAIL_SOURCE_DIR, scope.slug + ".geojson"), "utf8"));
      url = scope.sourceUrl || mirrors[0] + encodeURIComponent(scope.slug) + ".geojson";
      modified = input.sourceTimestamp || scope.sourceTimestamp || null;
    }
    for(const slug of input ? [] : slugs){
      for(const mirror of mirrors){
        try {
          url=mirror+encodeURIComponent(slug)+".geojson";
          const response=await fetch(url,{headers:{"User-Agent":"andrewzc-v4 metro export importer"},signal:AbortSignal.timeout(14000)});
          if(!response.ok)throw Error("HTTP "+response.status+" for "+url);
          const data=await response.json();
          if(!Array.isArray(data.features))throw Error("Expected a GeoJSON export");
          input=data;modified=response.headers.get("last-modified");break;
        }catch(e){last=e;}
      }
      if(input)break;
    }
    if(!input)throw last;
    const batch=convertMetroExport(input,{...scope,system,url,modified});
    await writeFile(join(folder,system+"-report.json"),JSON.stringify(batch.checks,null,2));
    const issues=batch.checks.filter(row=>row.issue);
    console.log("METRO_REPORT "+JSON.stringify({system,url,issues,routes:batch.routes.map(r=>[r.key,r.style.color,r.geometry.type,
      r.geometry.type==="LineString"?r.geometry.coordinates.length:r.geometry.coordinates.flat().length]),
      details:batch.checks.map(x=>[x.key,x.parts,x.chosen]),unmatched:[...new Set(batch.unmatched.map(x=>x[0]))],sourceVariants:input.features.length}));
    if(issues.length){process.exitCode=1;continue;}
    const serialized=JSON.stringify(batch.routes);
    await writeFile(join(folder,system+"-routes.json"),serialized);
    const compressed=gzipSync(serialized).toString("base64");
    for(let i=0;i<compressed.length;i+=2000)console.log("METRO_PAYLOAD "+system+" "+compressed.slice(i,i+2000));
  }catch(error){console.log("METRO_REPORT "+JSON.stringify({system,error:error.message}));process.exitCode=1;}
}
