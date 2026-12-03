"""Natural Earth lines and labels as one offline GeoJSON asset."""

import json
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
            "credit": record.credit,
            "glyphs": "bundled",
            "labels": {"geometry": "Point", "text_field": "name"},
            "licence": record.licence,
            "lines": {"geometry": "LineString"},
            "retrieved": record.retrieved,
            "source": record.source,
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
        if kind in ("LineString", "MultiLineString"):
            has_line = True
        if kind in ("Point", "MultiPoint"):
            properties = feature.get("properties")
            name = properties.get("name") if isinstance(properties, dict) else None
            if isinstance(name, str) and name.strip():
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
