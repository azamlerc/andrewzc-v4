"""Read named OpenStreetMap stop nodes from selected route relations."""

import json
from math import cos, hypot, radians
from pathlib import Path
import re
import sys
import unicodedata

try:
    import osmium
except ModuleNotFoundError:
    sys.exit("The extract reader needs pyosmium: python3 -m pip install osmium")

ROUTE_MODES = {
    "tram": {"tram", "light-rail"},
    "light_rail": {"light-rail", "tram"},
    # Some Stadtbahn relations use subway even when the saved mode is light rail.
    "subway": {"metro", "light-rail"},
    "train": {"suburban"},
    "monorail": {"monorail", "people-mover"},
}
NAME_TAGS = ("name", "name:en", "official_name", "alt_name", "short_name", "old_name")
MAX_STATION_SPREAD = 120


def normalize(value):
    value = unicodedata.normalize("NFD", value.casefold().replace("ł", "l").replace("đ", "d"))
    return " ".join(re.findall(r"[^\W_]+", "".join(c for c in value if not unicodedata.combining(c))))


def line_refs(value):
    return {re.sub(r"^(?:lines?|tram|metro) | lines?$", "", normalize(part))
            for part in re.split(r"[/,&;·]", value)} - {""}


def extract_index(path, ids):
    relations = {}
    for relation in osmium.FileProcessor(path, osmium.osm.RELATION).with_filter(osmium.filter.IdFilter(ids)):
        modes = ROUTE_MODES.get(relation.tags.get("route"))
        if relation.tags.get("type") != "route" or not modes:
            continue
        members = [(member.ref, member.role) for member in relation.members
                   if member.type == "n" and member.role.startswith(("stop", "platform"))]
        relations[relation.id] = (line_refs(relation.tags.get("ref", "")), modes, members)

    ids = {node for _, _, members in relations.values() for node, _ in members}
    nodes = {}
    for node in osmium.FileProcessor(path, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(ids)):
        if not node.location.valid():
            continue
        names = {normalize(name) for tag in NAME_TAGS for name in node.tags.get(tag, "").split(";")} - {""}
        if names:
            nodes[node.id] = {"names": names, "coordinates": [node.lon, node.lat],
                              "name": node.tags.get("name"), "railway": node.tags.get("railway"),
                              "publicTransport": node.tags.get("public_transport")}
    return relations, nodes


def distance(a, b):
    return 111195 * hypot((a[0] - b[0]) * cos(radians((a[1] + b[1]) / 2)), a[1] - b[1])


def match_project(project, routes, relations, nodes, source):
    start, end = normalize(project["start"]), normalize(project["end"])
    if not start or not end or start == end:
        return None, "endpoints not distinct"
    lines = line_refs(project["line"])
    evidence = []
    for route in routes:
        relation_id = route["id"]
        if relation_id not in relations:
            continue
        refs, modes, members = relations[relation_id]
        project_mode = project.get("type")
        route_mode = route["mode"]
        if route_mode not in modes:
            continue
        if (project_mode and project_mode != route_mode
                and {project_mode, route_mode} != {"tram", "light-rail"}):
            continue
        if not refs & lines:
            continue
        points = [(node_id, role, nodes[node_id]) for node_id, role in members if node_id in nodes]
        if not any(start in node["names"] for _, _, node in points):
            continue
        evidence.extend((node_id, role, node, relation_id, route["key"])
                        for node_id, role, node in points if end in node["names"])
    if not evidence:
        return None, "no named endpoints on the same saved line"

    points = {item[0]: item[2]["coordinates"] for item in evidence}
    if any(distance(a, b) > MAX_STATION_SPREAD for a in points.values() for b in points.values()):
        return None, "ambiguous matching stop locations"

    def preference(item):
        node_id, role, node, relation_id, route_key = item
        return (node["railway"] not in ("station", "halt", "tram_stop"),
                node["publicTransport"] != "platform", node_id, relation_id, route_key, role)

    node_id, role, node, relation_id, route_key = min(evidence, key=preference)
    return {
        "key": project["key"], "line": project["line"], "start": project["start"], "end": project["end"],
        "location": {"type": "Point", "coordinates": node["coordinates"]},
        "locationSource": {**source, "routeKey": route_key, "relationId": relation_id,
                           "nodeId": node_id, "stopName": node["name"] or project["end"], "memberRole": role,
                           "stopUrl": f"https://www.openstreetmap.org/node/{node_id}", "matchingNodes": len(points)},
    }, None


def preview(extracts):
    result = {"dryRun": True, "coverage": [], "candidates": []}
    for extract in extracts:
        path = extract["path"]
        ids = {route["id"] for system in extract["systems"] if system["projects"] for route in system["routes"]}
        with osmium.io.Reader(path) as reader:
            timestamp = reader.header().get("osmosis_replication_timestamp") or None
        source = {"type": "openstreetmap", "extract": Path(path).name, "extractTimestamp": timestamp}
        relations, nodes = extract_index(path, ids) if ids else ({}, {})
        for system in extract["systems"]:
            coverage = {"system": system["system"], **source, "examined": len(system["projects"]),
                        "relationsFound": len({route["id"] for route in system["routes"]} & relations.keys()),
                        "matched": 0, "unmatched": []}
            result["coverage"].append(coverage)
            for project in system["projects"]:
                if timestamp and project["prefix"] > timestamp[:10]:
                    match, reason = None, "opening is newer than extract"
                else:
                    match, reason = match_project(project, system["routes"], relations, nodes, source)
                if match:
                    coverage["matched"] += 1
                    result["candidates"].append(match)
                else:
                    coverage["unmatched"].append({"key": project["key"], "reason": reason})
    result["examined"] = sum(system["examined"] for system in result["coverage"])
    result["matched"] = len(result["candidates"])
    return result


if __name__ == "__main__":
    print(json.dumps(preview(json.load(sys.stdin)), ensure_ascii=False, indent=2))
