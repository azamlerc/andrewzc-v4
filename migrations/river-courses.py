"""Extract and simplify selected Natural Earth river courses by Wikidata ID."""

import json
import math
from pathlib import Path
import struct
import sys

RIVER_CLASSES = {"River", "River (Intermittent)", "Intermittent River", "Lake Centerline"}
METERS_PER_DEGREE = 111195


def read_courses(path, selected, by_record=False):
    projection = path.with_suffix(".prj").read_text()
    if 'GEOGCS[' not in projection or 'WGS_1984' not in projection:
        raise ValueError(f"{path.name} must use WGS 84 longitude and latitude")
    shape = path.read_bytes()
    if struct.unpack_from("<i", shape, 32)[0] != 3:
        raise ValueError(f"{path.name} must contain PolyLine shapes")

    dbf = path.with_suffix(".dbf").read_bytes()
    count, header, width = struct.unpack_from("<IHH", dbf, 4)
    fields, field_offset = {}, 1
    for descriptor in range(32, header - 1, 32):
        name = dbf[descriptor:descriptor + 11].split(b"\0")[0].decode("ascii").lower()
        field_width = dbf[descriptor + 16]
        fields[name] = (field_offset, field_width)
        field_offset += field_width

    version = path.with_suffix(".VERSION.txt").read_text().strip()
    courses = {qid: {"lines": [], "river": False, "records": []} for qid in selected}
    shape_offset = 100
    for index in range(count):
        record, words = struct.unpack_from(">2i", shape, shape_offset)
        start = shape_offset + 8
        shape_offset = start + words * 2
        if record != index + 1 or shape_offset > len(shape):
            raise ValueError("The .shp and .dbf records do not align")
        row_start = header + index * width
        row = dbf[row_start:row_start + width]

        def field(name):
            offset, length = fields[name]
            return row[offset:offset + length].decode("utf-8").replace("\0", "").strip()

        selector = record if by_record else field("wikidataid")
        kind = field("featurecla")
        if row[0] == 42 or selector not in selected or kind not in RIVER_CLASSES:
            continue
        if struct.unpack_from("<i", shape, start)[0] != 3:
            raise ValueError(f"Unexpected shape type in record {record}")
        part_count, point_count = struct.unpack_from("<2i", shape, start + 36)
        starts = (*struct.unpack_from(f"<{part_count}i", shape, start + 44), point_count)
        points_start = start + 44 + 4 * part_count
        points_end = points_start + 16 * point_count
        if not part_count or starts[0] != 0 or points_end != shape_offset:
            raise ValueError(f"Invalid PolyLine data in record {record}")
        points = list(struct.iter_unpack("<2d", shape[points_start:points_end]))
        for first, last in zip(starts, starts[1:]):
            if not 0 <= first < last - 1 < point_count:
                raise ValueError(f"Invalid PolyLine part in record {record}")
            courses[selector]["lines"].append(points[first:last])
        courses[selector]["records"].append(record)
        courses[selector]["river"] |= kind != "Lake Centerline"
    if shape_offset != len(shape):
        raise ValueError("The .shp and .dbf have different record counts")
    return version, courses


def longitude_delta(a, b):
    return (a - b + 180) % 360 - 180


def distance_to_segment(point, start, end, lon_scale):
    x = longitude_delta(point[0], start[0]) * lon_scale
    y = (point[1] - start[1]) * METERS_PER_DEGREE
    dx = longitude_delta(end[0], start[0]) * lon_scale
    dy = (end[1] - start[1]) * METERS_PER_DEGREE
    t = min(1, max(0, (x * dx + y * dy) / (dx * dx + dy * dy))) if dx or dy else 0
    return math.hypot(x - t * dx, y - t * dy)


def simplify(line, tolerance):
    kept = {0, len(line) - 1}
    work = [(0, len(line) - 1)]
    while work:
        first, last = work.pop()
        if last - first < 2:
            continue
        start, end = line[first], line[last]
        lon_scale = METERS_PER_DEGREE * math.cos(math.radians((start[1] + end[1]) / 2))
        distance, split = max((distance_to_segment(line[i], start, end, lon_scale), i)
                              for i in range(first + 1, last))
        if distance > tolerance:
            kept.add(split)
            work.extend([(first, split), (split, last)])
    rounded = [tuple(round(coordinate, 5) for coordinate in line[i]) for i in sorted(kept)]
    return [point for i, point in enumerate(rounded) if i == 0 or point != rounded[i - 1]]


def route_geometry(lines, tolerance, key):
    parts = [simplify(line, tolerance) for line in lines] if tolerance else lines
    parts = [part for part in parts if len(part) >= 2]
    if not parts or any(not (-180 <= lon <= 180 and -90 <= lat <= 90)
                        for line in parts for lon, lat in line):
        raise ValueError(f"Invalid course coordinates for {key}")
    return {
        "type": "LineString" if len(parts) == 1 else "MultiLineString",
        "coordinates": parts[0] if len(parts) == 1 else parts,
    }


def extract(path, tolerance, selection):
    version, courses = read_courses(path, set(selection.values()))
    geometries = {}
    for key, qid in selection.items():
        course = courses[qid]
        if not course["river"]:
            raise ValueError(f"No river for {key} ({qid}) in {path.name}")
        geometries[key] = {
            "geometry": route_geometry(course["lines"], tolerance, key),
            "source": {"name": "Natural Earth", "layer": path.stem, "version": version,
                       "wikidata": qid, "records": course["records"], "toleranceMeters": tolerance},
        }
    return geometries


def extract_plan(root, tolerance, selection):
    layers = {}
    for key, source in selection.items():
        layer, records = source["layer"], source["records"]
        if not layer.startswith("ne_10m_rivers_") or not layer.isascii() or not layer.isidentifier():
            raise ValueError(f"Invalid river layer for {key}")
        if (not records or any(type(record) is not int or record < 1 for record in records)
                or len(set(records)) != len(records)):
            raise ValueError(f"Invalid source records for {key}")
        layers.setdefault(layer, {})[key] = source

    geometries = {}
    for layer, assignments in layers.items():
        path = root / layer / (layer + ".shp")
        selected = {record for source in assignments.values() for record in source["records"]}
        version, courses = read_courses(path, selected, by_record=True)
        for key, assignment in assignments.items():
            records = assignment["records"]
            segments = [courses[record] for record in records]
            if assignment["version"] != version:
                raise ValueError(f"Source version differs for {key}")
            if not all(c["records"] for c in segments) or not any(c["river"] for c in segments):
                raise ValueError(f"Missing river records for {key}")
            lines = [line for course in segments for line in course["lines"]]
            source = {field: assignment[field] for field in ("wikidata", "riverNumber") if field in assignment}
            source.update(name="Natural Earth", layer=layer, version=version,
                          records=records, toleranceMeters=tolerance)
            geometries[key] = {"geometry": route_geometry(lines, tolerance, key), "source": source}
    return geometries


if __name__ == "__main__":
    path, tolerance = sys.argv[1:3]
    worker = extract_plan if sys.argv[3:] == ["plan"] else extract
    json.dump(worker(Path(path), float(tolerance), json.load(sys.stdin)), sys.stdout,
              separators=(",", ":"), allow_nan=False)
