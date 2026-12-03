"""Natural Earth lines and labels as one offline GeoJSON asset."""

import json
import math
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.rights import LayerRecord

_HTTP = ("http://", "https://")


def write_geojson(path: Path, record: LayerRecord, source: Path | bytes) -> None:
    if isinstance(source, Path):
        raw = json.loads(source.read_text(encoding="utf-8"))
    else:
        raw = json.loads(source.decode("utf-8"))
    features = _features(raw)
    document = {
        "attribution": record.attribution,
        "features": features,
        "metadata": {
            "attribution": record.attribution,
            "glyphs": "bundled",
            "labels": {"geometry": "Point", "text_field": "name"},
            "license": record.license,
            "lines": {"geometry": "LineString"},
            "retrieved": record.retrieved,
            "terms_url": record.terms_url,
        },
        "type": "FeatureCollection",
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".partial")
    temporary.write_text(json.dumps(document, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


def read_attribution(path: Path) -> str:
    document = json.loads(path.read_text(encoding="utf-8"))
    attribution = document.get("attribution")
    metadata = document.get("metadata", {}).get("attribution")
    if not isinstance(attribution, str) or attribution != metadata:
        raise PackError("vector-attribution")
    return attribution


def _line(coordinates: object) -> bool:
    if not isinstance(coordinates, list) or len(coordinates) < 2:
        return False
    return all(_point(item) for item in coordinates)


def _named_point(feature: dict[str, object], coordinates: object) -> bool:
    properties = feature.get("properties")
    name = properties.get("name") if isinstance(properties, dict) else None
    return isinstance(name, str) and bool(name.strip()) and _point(coordinates)


def _point(value: object) -> bool:
    if not isinstance(value, list) or len(value) < 2:
        return False
    return all(
        isinstance(item, (int, float)) and not isinstance(item, bool) and math.isfinite(item)
        for item in value[:2]
    )


def _features(raw: object) -> list[object]:
    if not isinstance(raw, dict) or raw.get("type") != "FeatureCollection":
        raise PackError("vector-malformed")
    features = raw.get("features")
    if not isinstance(features, list) or not features:
        raise PackError("vector-malformed")
    has_line = False
    has_label = False
    for feature in features:
        if not isinstance(feature, dict):
            raise PackError("vector-malformed")
        _reject_urls(feature)
        geometry = feature.get("geometry")
        if not isinstance(geometry, dict):
            raise PackError("vector-malformed")
        kind = geometry.get("type")
        if kind == "LineString" and _line(geometry.get("coordinates")):
            has_line = True
        elif kind == "MultiLineString":
            parts = geometry.get("coordinates")
            if isinstance(parts, list) and any(_line(part) for part in parts):
                has_line = True
        elif kind == "Point" and _named_point(feature, geometry.get("coordinates")):
            has_label = True
        elif kind == "MultiPoint":
            points = geometry.get("coordinates")
            if isinstance(points, list) and any(_named_point(feature, point) for point in points):
                has_label = True
    if not has_line or not has_label:
        raise PackError("vector-incomplete")
    return features


def _reject_urls(value: object) -> None:
    if isinstance(value, str):
        if value.startswith(_HTTP):
            raise PackError("vector-remote")
        return
    if isinstance(value, dict):
        for item in value.values():
            _reject_urls(item)
        return
    if isinstance(value, list):
        for item in value:
            _reject_urls(item)
