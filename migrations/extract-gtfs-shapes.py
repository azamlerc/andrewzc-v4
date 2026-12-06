"""Convert selected active GTFS route shapes to GeoJSON for the rail normalizer."""
import argparse
import csv
import io
import json
from collections import defaultdict
from zipfile import ZipFile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive")
parser.add_argument("date", help="Date in YYYYMMDD")
parser.add_argument("refs", nargs="+", help="Route short names")
args = parser.parse_args()
with ZipFile(args.archive) as z:
    def table(name):
        if name + ".txt" not in z.namelist():
            return []
        return list(csv.DictReader(io.TextIOWrapper(z.open(name + ".txt"), encoding="utf-8-sig")))

    refs = set(args.refs)
    routes = {r["route_id"]: r for r in table("routes") if r["route_short_name"] in refs}
    active = {r["service_id"] for r in table("calendar") if r["start_date"] <= args.date <= r["end_date"]}
    active.update(r["service_id"] for r in table("calendar_dates")
                  if r["date"] == args.date and r["exception_type"] == "1")
    route_shapes = {(t["route_id"], t["shape_id"]) for t in table("trips")
                    if t["route_id"] in routes and t.get("shape_id") and t["service_id"] in active}
    points = defaultdict(list)
    wanted = {shape for _, shape in route_shapes}
    for point in table("shapes"):
        if point["shape_id"] in wanted:
            points[point["shape_id"]].append((int(point["shape_pt_sequence"]),
                float(point["shape_pt_lon"]), float(point["shape_pt_lat"])))

features = []
for route_id, shape in sorted(route_shapes):
    route = routes[route_id]
    coords = [[lon,lat] for _,lon,lat in sorted(points[shape])]
    if len(coords) >= 2:
        features.append({"type":"Feature",
            "properties":{"ref":route["route_short_name"],"name":route["route_long_name"],
                          "stroke":"#"+route.get("route_color","").lower()},
            "geometry":{"type":"LineString","coordinates":coords}})
if not features:
    raise ValueError("No matching active GTFS route shapes")
print(json.dumps({"type":"FeatureCollection","features":features},separators=(",",":")))
