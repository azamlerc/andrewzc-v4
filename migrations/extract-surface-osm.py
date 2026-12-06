"""Extract ordered route geometry from city OSM PBFs using operator and route selectors."""
import argparse
import json
import re
import subprocess
from collections import defaultdict

import osmium


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf")
    parser.add_argument("--match", required=True, help="Regex for operator, network or name")
    parser.add_argument("--refs", nargs="+", required=True, help="Include these line references")
    parser.add_argument("--repair-missing", action="store_true", help="Fetch clipped ways from the public OSM API")
    return parser.parse_args()


class Relations(osmium.SimpleHandler):
    def __init__(self, pattern, refs):
        super().__init__()
        self.pattern = re.compile(pattern, re.I)
        self.refs = set(refs)
        self.routes = []
        self.master_colors = {}

    def relation(self, relation):
        tags = dict(relation.tags)
        mode = tags.get("route") or tags.get("route_master")
        if mode not in {"tram", "light_rail", "subway", "train"} or tags.get("ref", "") not in self.refs:
            return
        if not self.pattern.search(" | ".join(tags.get(key, "") for key in ("operator", "network", "name"))):
            return
        color = tags.get("colour") or tags.get("color")
        if tags.get("type") == "route_master":
            if color:
                for member in relation.members:
                    if member.type == "r":
                        self.master_colors[member.ref] = color
            return
        if tags.get("type") != "route":
            return
        ways = [member.ref for member in relation.members
                if member.type == "w" and member.role in ("", "forward", "backward")]
        if ways:
            self.routes.append({"id": relation.id, "tags": tags, "ways": ways})


class TrackWays(osmium.SimpleHandler):
    def __init__(self, way_ids):
        super().__init__()
        self.way_ids = way_ids
        self.ways = {}

    def way(self, way):
        if way.id in self.way_ids and all(node.location.valid() for node in way.nodes):
            self.ways[way.id] = [(node.ref, node.lon, node.lat) for node in way.nodes]


def track_parts(refs, ways):
    parts = []
    for ref in refs:
        way = ways.get(ref, [])
        if len(way) < 2:
            continue
        if not parts:
            parts.append(way[:])
            continue
        current = parts[-1]
        if current[-1][0] == way[0][0]:
            current.extend(way[1:])
        elif current[-1][0] == way[-1][0]:
            current.extend(reversed(way[:-1]))
        elif current[0][0] == way[-1][0]:
            current[:0] = way[:-1]
        elif current[0][0] == way[0][0]:
            current[:0] = reversed(way[1:])
        else:
            parts.append(way[:])
    return [[[round(lon, 6), round(lat, 6)] for _, lon, lat in part] for part in parts]


def fetch_osm_elements(kind, ids):
    base = "https://api.openstreetmap.org/api/0.6/"
    result = []
    ids = sorted(ids)
    for start in range(0, len(ids), 200):
        values = ",".join(str(ref) for ref in ids[start:start + 200])
        url = base + kind + ".json?" + kind + "=" + values
        data = subprocess.run(["curl", "-fsS", "--retry", "1", "--max-time", "22", url],
                              check=True, capture_output=True, text=True)
        result.extend(json.loads(data.stdout)["elements"])
    return result


def repair_ways(tracks):
    missing = tracks.way_ids.difference(tracks.ways)
    ways = fetch_osm_elements("ways", missing)
    ids = {ref for way in ways for ref in way["nodes"]}
    nodes = {node["id"]: (node["id"], node["lon"], node["lat"])
             for node in fetch_osm_elements("nodes", ids)}
    for way in ways:
        if all(ref in nodes for ref in way["nodes"]):
            tracks.ways[way["id"]] = [nodes[ref] for ref in way["nodes"]]


def main():
    args = arguments()
    relations = Relations(args.match, args.refs)
    relations.apply_file(args.pbf)
    if not relations.routes:
        raise ValueError("No matching route relations")
    way_ids = {ref for line in relations.routes for ref in line["ways"]}
    tracks = TrackWays(way_ids)
    tracks.apply_file(args.pbf, locations=True, idx="flex_mem")
    if args.repair_missing:
        repair_ways(tracks)
    features = []
    for line in relations.routes:
        tags = line["tags"]
        parts = track_parts(line["ways"], tracks.ways)
        if not parts:
            continue
        missing_ways = sorted(set(line["ways"]).difference(tracks.ways))
        color = tags.get("colour") or tags.get("color") or relations.master_colors.get(line["id"])
        features.append({
            "type": "Feature",
            "properties": {"ref": tags.get("ref", ""), "name": tags.get("name", ""),
                           "stroke": color, "osmRelation": line["id"], "missingWays": missing_ways},
            "geometry": {"type": "LineString" if len(parts) == 1 else "MultiLineString",
                         "coordinates": parts[0] if len(parts) == 1 else parts},
        })
    print(json.dumps({"type": "FeatureCollection", "features": features},
                     ensure_ascii=False, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
