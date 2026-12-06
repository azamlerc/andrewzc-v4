"""Convert a filtered OSM XML extract into the format consumed by the metro importer."""
import json
import sys
import xml.etree.ElementTree as ET

root = ET.parse(sys.argv[1]).getroot()
if root.tag != "osm":
    raise ValueError("Expected an OSM XML extract")
nodes = {n.attrib["id"]: {"lat": float(n.attrib["lat"]), "lon": float(n.attrib["lon"])}
         for n in root.iter("node")}
ways = {w.attrib["id"]: [n.attrib["ref"] for n in w.findall("nd")] for w in root.iter("way")}
elements = []
for r in root.iter("relation"):
    tags = {t.attrib["k"]: t.attrib["v"] for t in r.findall("tag")}
    if tags.get("route") not in {"subway", "light_rail"} and tags.get("route_master") not in {"subway", "light_rail"}:
        continue
    members = []
    for m in r.findall("member"):
        ref, kind = m.attrib["ref"], m.attrib["type"]
        item = {"type": kind, "ref": int(ref), "role": m.attrib.get("role", "")}
        if kind == "way" and ref in ways:
            item["geometry"] = [nodes.get(n) for n in ways[ref]]
        members.append(item)
    elements.append({"type": "relation", "id": int(r.attrib["id"]), "tags": tags, "members": members})
if not elements:
    raise ValueError("No metro route relations in the extract")
json.dump({"osm3s": {"timestamp_osm_base": sys.argv[2] if len(sys.argv) > 2 else None},
           "elements": elements}, sys.stdout, separators=(",", ":"), allow_nan=False)
