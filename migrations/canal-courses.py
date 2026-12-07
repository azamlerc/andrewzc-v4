"""Generate previewable route documents for vetted canals in the existing Canals list.

Run from andrewzc-v4 with a Natural Earth directory for the two Natural Earth
entries. The script reads the public Canals list and writes JSON to stdout.
Use --osm-dir to replay full.json snapshots named relation-<id>.json or
way-<id>.json. Add vetted sources and their approximate course lengths to
canal-sources.json before importing further canals.
"""

import argparse
from collections import defaultdict
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
from pathlib import Path
import sys
from urllib.request import Request, urlopen

DIRECTORY = Path(__file__).resolve().parent
RIVER_SPEC = spec_from_file_location("river_courses", DIRECTORY / "river-courses.py")
RIVER = module_from_spec(RIVER_SPEC)
RIVER_SPEC.loader.exec_module(RIVER)
OSM_BASE = "https://api.openstreetmap.org/api/0.6"
CANALS_URL = "https://api.andrewzc.net/pages/canals/entities"


def get_json(url):
    request = Request(url, headers={"User-Agent": "andrewzc.net canal course importer"})
    with urlopen(request, timeout=45) as response:
        return json.load(response)


def join_ways(ways):
    """Join through shared OSM nodes, stopping at branches and true gaps."""
    by_endpoint = defaultdict(list)
    for way_id, nodes in ways.items():
        by_endpoint[nodes[0]].append(way_id)
        by_endpoint[nodes[-1]].append(way_id)

    remaining = set(ways)

    def follow(way_id, node):
        chain = [node]
        while way_id in remaining:
            remaining.remove(way_id)
            piece = ways[way_id]
            chain.extend(piece[1:] if piece[0] == node else piece[-2::-1])
            node = chain[-1]
            neighbors = by_endpoint[node]
            if len(neighbors) != 2:
                break
            way_id = next((neighbor for neighbor in neighbors if neighbor in remaining), None)
        return chain

    parts = []
    for node, ids in by_endpoint.items():
        if len(ids) != 2:
            parts.extend(follow(way_id, node) for way_id in ids if way_id in remaining)
    while remaining:
        way_id = min(remaining)
        parts.append(follow(way_id, ways[way_id][0]))
    return parts


def osm_course(spec, local_dir):
    kind, osm_id = spec["osm"]
    url = f"{OSM_BASE}/{kind}/{osm_id}/full.json"
    data = (json.loads((local_dir / f"{kind}-{osm_id}.json").read_text())
            if local_dir else get_json(url))
    elements = {(e["type"], e["id"]): e for e in data["elements"]}
    root = elements[kind, osm_id]
    tags = root["tags"]
    if tags.get("wikidata") != spec["wikidata"] or tags.get("waterway") != "canal":
        raise ValueError(f"{kind} {osm_id} no longer matches the configured canal")
    if kind == "way":
        way_ids = [osm_id]
    elif tags.get("type") == "waterway":
        members = [m for m in root["members"] if m["role"] in ("", "main_stream")]
        if any(m["type"] == "relation" for m in members):
            raise ValueError(f"Check nested waterway members of relation {osm_id}")
        way_ids = list(dict.fromkeys(m["ref"] for m in members if m["type"] == "way"))
    else:
        raise ValueError(f"Expected a waterway relation for {osm_id}")
    if "mainWayIds" in spec:
        if not set(spec["mainWayIds"]).issubset(way_ids):
            raise ValueError(f"Main channel selection changed for {kind} {osm_id}")
        way_ids = spec["mainWayIds"]
    channel_tags = {"canal", "river", "stream", "link", "fairway"}
    ways = {i: elements["way", i]["nodes"] for i in way_ids
            if elements["way", i].get("tags", {}).get("waterway") in channel_tags}
    points = {i: (e["lon"], e["lat"]) for (t, i), e in elements.items() if t == "node"}
    parts = [[points[i] for i in part] for part in join_ways(ways)]
    return parts, {"name": "OpenStreetMap", "url": url, "osmType": kind, "osmId": osm_id,
                   "version": root["version"], "wikidata": spec["wikidata"],
                   **({"mainWayIds": way_ids} if "mainWayIds" in spec else {})}


def natural_earth_course(spec, directory):
    if not directory:
        raise ValueError("Set --natural-earth to the directory containing the Natural Earth layers")
    layer = spec["naturalEarth"]
    qid = spec["wikidata"]
    path = directory / layer / (layer + ".shp")
    version, by_qid = RIVER.read_courses(path, {qid}, {"Canal", "Lake Centerline"})
    course = by_qid[qid]
    if not course["river"]:
        raise ValueError(f"No canal record for {qid} in {layer}")
    return course["lines"], {"name": "Natural Earth", "layer": layer, "version": version,
                             "wikidata": qid, "records": course["records"]}


def length_km(lines):
    return sum(math.hypot(
        RIVER.longitude_delta(a[0], b[0]) * math.cos(math.radians((a[1] + b[1]) / 2)),
        a[1] - b[1],
    ) * 111.195 for line in lines for a, b in zip(line, line[1:]))


def route(entity, spec, args):
    parts, source = (osm_course(spec, args.osm_dir) if "osm" in spec
                     else natural_earth_course(spec, args.natural_earth))
    if not parts or any(len(line) < 2 or any(not (-180 <= x <= 180 and -90 <= y <= 90)
                                           for x, y in line) for line in parts):
        raise ValueError(f"Invalid source geometry for {entity['key']}")
    length = length_km(parts)
    lower, upper = spec["lengthKmRange"]
    if not lower <= length <= upper:
        raise ValueError(f"{entity['key']} geometry totals {length:.1f} km (expected {lower}–{upper} km)")
    simplified = [line for part in parts if len(line := RIVER.simplify(part, args.tolerance)) >= 2]
    if not simplified:
        raise ValueError(f"No usable geometry for {entity['key']}")
    key = entity["key"]
    return {
        "key": f"canal-{key}", "mode": "canal", "name": entity["name"], "been": entity["been"],
        "entity": {"list": "canals", "key": key}, "trips": ["canals"],
        "geometry": {"type": "LineString" if len(simplified) == 1 else "MultiLineString",
                     "coordinates": simplified[0] if len(simplified) == 1 else simplified},
        "source": {**source, "toleranceMeters": args.tolerance, "originalLengthKm": round(length, 2)},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("keys", nargs="*", help="Canal entity keys, or omit to preview all configured canals")
    parser.add_argument("--natural-earth", type=Path)
    parser.add_argument("--osm-dir", type=Path)
    parser.add_argument("--tolerance", type=float, default=10, help="Simplification tolerance in metres")
    args = parser.parse_args()
    specs = json.loads((DIRECTORY / "canal-sources.json").read_text())
    keys = args.keys or list(specs)
    if len(set(keys)) != len(keys) or not set(keys).issubset(specs):
        parser.error("Use distinct canal keys from canal-sources.json")
    if not math.isfinite(args.tolerance) or args.tolerance <= 0:
        parser.error("--tolerance must be a positive finite number")
    entities_response = get_json(CANALS_URL)
    entities = entities_response["entities"] if isinstance(entities_response, dict) else entities_response
    by_key = defaultdict(list)
    for entity in entities:
        by_key[entity["key"]].append(entity)

    routes = []
    for key in keys:
        matches = by_key[key]
        if len(matches) != 1 or not matches[0].get("name") or type(matches[0].get("been")) is not bool:
            raise ValueError(f"Expected one Canal entity with a name and a boolean been for {key}")
        routes.append(route(matches[0], specs[key], args))
    json.dump(routes, sys.stdout, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    print()


if __name__ == "__main__":
    main()
