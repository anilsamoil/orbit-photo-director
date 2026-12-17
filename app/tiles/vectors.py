"""Package reviewed Natural Earth lines and self-contained point label images."""

import base64
import binascii
import io
import json
from pathlib import Path

from PIL import Image

from app.tiles.errors import PackError


def _position(value: object) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 2
        and all(type(n) in (float, int) for n in value)
        and -180 <= value[0] <= 180
        and -90 <= value[1] <= 90
    )


def _line(value: object) -> bool:
    return isinstance(value, list) and len(value) > 1 and all(map(_position, value))


def _check_image(encoded: object) -> None:
    if not isinstance(encoded, str):
        raise PackError("invalid-label-image")
    try:
        data = base64.b64decode(encoded, validate=True)
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            if image.mode != "RGBA" or image.n_frames != 1 or not image.getbbox():
                raise PackError("invalid-label-image")
    except (ValueError, OSError, binascii.Error) as error:
        raise PackError("invalid-label-image") from error


def write_vector(source: Path, output: Path, credits: dict[str, str]) -> None:
    data = json.loads(source.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("type") != "FeatureCollection":
        raise PackError("invalid-vector")
    features = data.get("features")
    if not isinstance(features, list):
        raise PackError("invalid-vector")
    labels: set[str] = set()
    has_lines = False
    for feature in features:
        if not isinstance(feature, dict) or feature.get("type") != "Feature":
            raise PackError("invalid-feature")
        geometry = feature.get("geometry")
        properties = feature.get("properties")
        if not isinstance(geometry, dict) or not isinstance(properties, dict):
            raise PackError("invalid-feature")
        kind = geometry.get("type")
        coords = geometry.get("coordinates")
        if kind == "Point":
            name = properties.get("name")
            if not _position(coords) or not isinstance(name, str) or not name.strip():
                raise PackError("invalid-label")
            labels.add(name)
        elif kind == "LineString" and _line(coords):
            has_lines = True
        elif (
            kind == "MultiLineString"
            and isinstance(coords, list)
            and coords
            and all(map(_line, coords))
        ):
            has_lines = True
        else:
            raise PackError("invalid-geometry")
    images = data.get("label_images")
    if not has_lines or not labels or not isinstance(images, dict) or labels != images.keys():
        raise PackError("missing-vector-resource")
    for encoded in images.values():
        _check_image(encoded)
    document = {
        "type": "FeatureCollection",
        "features": features,
        "metadata": credits,
        "label_images": images,
    }
    output.write_text(
        json.dumps(document, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n",
        encoding="utf-8",
    )
