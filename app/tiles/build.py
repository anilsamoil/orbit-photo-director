"""Build a new W-40(b) baseline generation from reviewed local files only."""

import argparse
import hashlib
import json
import platform
import re
import shutil
import sqlite3
import sys
import tempfile
import zipfile
import zlib
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

import PIL
from PIL import Image, features

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_ZOOM_MAX, BASELINE_ZOOM_MIN, TILE_PX
from app.tiles.lockcheck import _through_symlink, check_lock
from app.tiles.raster import write_raster
from app.tiles.rights import LayerRecord, baseline_members, is_raster, load_catalogue
from app.tiles.vectors import write_vector

CATALOGUE = Path("frontend/src/host/tile-layers.json")
DAY = "blue-marble-baseline"
NIGHT = "black-marble-2016-baseline"
VECTOR = "natural-earth-lines-labels"
OUTPUTS = {DAY: DAY + ".mbtiles", NIGHT: NIGHT + ".mbtiles", VECTOR: VECTOR + ".geojson"}
LOCK = "pack.lock.json"
PRODUCTS = {
    DAY: "/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg",
    NIGHT: "/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png",
}


def toolchain() -> dict[str, str | None]:
    return {
        "python": platform.python_version(),
        "sqlite": sqlite3.sqlite_version,
        "pillow": PIL.__version__,
        "jpeg": features.version("jpg"),
        "tiff": features.version("libtiff"),
        "png": features.version("zlib"),
        "zip": zlib.ZLIB_RUNTIME_VERSION,
    }


def _sha(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _rights(catalogue: Path) -> list[LayerRecord]:
    layers = baseline_members(load_catalogue(catalogue))
    if {layer.id for layer in layers} != OUTPUTS.keys():
        raise PackError("unexpected-baseline")
    for layer in layers:
        raster = layer.id != VECTOR
        if raster != is_raster(layer) or layer.minzoom != BASELINE_ZOOM_MIN:
            raise PackError("invalid-baseline-role")
        if raster:
            template = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best" + PRODUCTS[layer.id]
            if layer.maxzoom != BASELINE_ZOOM_MAX or layer.url != template:
                raise PackError("invalid-baseline-product")
        if not raster and layer.url != "/ne_110m_coastline.geojson":
            raise PackError("invalid-baseline-product")
    return layers


def _sources(pins: Path) -> dict[str, dict[str, str]]:
    document = json.loads(pins.read_text(encoding="utf-8"))
    if not isinstance(document, dict) or document.get("toolchain") != toolchain():
        raise PackError("toolchain-mismatch")
    records = document.get("sources")
    if not isinstance(records, dict) or records.keys() != OUTPUTS.keys():
        raise PackError("unpinned-source")
    reserved = {LOCK, *OUTPUTS.values()}
    for key, record in records.items():
        fields = ("path", "sha256", "projection", "url", "retrieved")
        if not isinstance(record, dict) or not all(isinstance(record.get(k), str) for k in fields):
            raise PackError("unpinned-source")
        filename = record["path"]
        if (
            not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", filename)
            or filename.lower() in reserved
        ):
            raise PackError("unsafe-source-name")
        reserved.add(filename.lower())
        if not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise PackError("unpinned-source")
        if record["projection"] != ("geojson" if key == VECTOR else "equirectangular"):
            raise PackError("invalid-projection")
        url = urlsplit(record["url"])
        domain = "naturalearthdata.com" if key == VECTOR else "nasa.gov"
        if (
            url.scheme != "https"
            or not url.hostname
            or url.netloc != url.hostname
            or any(c.isspace() for c in record["url"])
            or not (url.hostname == domain or url.hostname.endswith("." + domain))
            or url.query
            or url.fragment
            or not url.path.strip("/")
            or "{" in url.path
            or "/wmts/" in url.path.lower()
        ):
            raise PackError("invalid-source-url")
        try:
            retrieved = date.fromisoformat(record["retrieved"])
        except ValueError as error:
            raise PackError("invalid-source-date") from error
        if retrieved.isoformat() != record["retrieved"]:
            raise PackError("invalid-source-date")
    if records[DAY]["sha256"] == records[NIGHT]["sha256"]:
        raise PackError("duplicate-raster-source")
    return records


def _copy_source(root: Path, stage: Path, record: dict[str, str]) -> None:
    source = root / record["path"]
    if _through_symlink(source) or not source.is_file():
        raise PackError("missing-or-linked-source")
    copy = stage / source.name
    shutil.copyfile(source, copy)
    if _sha(copy) != record["sha256"]:
        raise PackError("source-mismatch")


def _write_asset(
    stage: Path,
    layer: LayerRecord,
    record: dict[str, str],
    acknowledgement: str,
) -> dict[str, object]:
    source = stage / record["path"]
    output = stage / OUTPUTS[layer.id]
    attribution = layer.attribution
    if layer.id == NIGHT:
        attribution += ". " + acknowledgement
    credits = {
        "name": layer.id,
        "license": layer.license,
        "attribution": attribution,
        "terms_url": layer.terms_url,
        "retrieved": layer.retrieved,
        "source": record["url"],
        "source_retrieved": record["retrieved"],
        "source_sha256": record["sha256"],
        "projection": record["projection"],
    }
    if layer.id == VECTOR:
        write_vector(source, output, credits)
    else:
        credits["pixel_sha256"] = write_raster(source, output, credits)
    return {
        **credits,
        "id": layer.id,
        "role": "vector" if layer.id == VECTOR else "raster",
        "path": output.name,
        "bytes": output.stat().st_size,
        "sha256": _sha(output),
        "source_path": source.name,
    }


def payload_size(root: Path) -> dict[str, int]:
    """Only outputs ship. Measure actual payload and an illustrative ZIP, excluding build inputs."""
    payload = 0
    with tempfile.TemporaryFile() as stream:
        with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name in OUTPUTS.values():
                payload += (root / name).stat().st_size
                archive.write(root / name, name)
        return {"asset_bytes": payload, "estimated_zip_bytes": stream.tell()}


def build(inputs: Path, pins: Path, output: Path, catalogue: Path = CATALOGUE) -> dict:
    if any(_through_symlink(path) for path in (inputs, pins, output, catalogue)):
        raise PackError("symlink")
    if output.exists():
        raise PackError("output-exists")
    layers = _rights(catalogue)
    records = _sources(pins)
    day = next(layer for layer in layers if layer.id == DAY)
    acknowledgement, separator, _ = day.attribution.partition(" Blue Marble Next Generation")
    if not separator or "(GIBS)" not in acknowledgement:
        raise PackError("missing-gibs-acknowledgement")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".baseline-") as tmp:
        stage = Path(tmp)
        for record in records.values():
            _copy_source(inputs, stage, record)
        assets = [
            _write_asset(stage, layer, records[layer.id], acknowledgement) for layer in layers
        ]
        # Compare decoded pixels in coordinate order, independent of the source
        # encoding, filenames, SQLite metadata and input colour mode.
        pixels = {a["id"]: a["pixel_sha256"] for a in assets if a["role"] == "raster"}
        if pixels[DAY] == pixels[NIGHT]:
            raise PackError("duplicate-raster-content")
        lock = {
            "schema": 1,
            "pack": "baseline",
            "grid": "xyz",
            "row_order": "tms",
            "tile_px": TILE_PX,
            "zoom": {"min": BASELINE_ZOOM_MIN, "max": BASELINE_ZOOM_MAX},
            "assets": assets,
            "toolchain": toolchain(),
            "sizes": payload_size(stage),
        }
        lock_path = stage / LOCK
        lock_path.write_text(json.dumps(lock, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        errors = check_lock(lock_path, catalogue, pins)
        if errors:
            raise PackError(errors[0])
        stage.rename(output)
    return lock


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("inputs", "pins", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    try:
        lock = build(args.inputs, args.pins, args.output)
    except PackError as error:
        print(error.code, file=sys.stderr)
        return 1
    except (OSError, ValueError, sqlite3.Error, Image.DecompressionBombError):
        print("build-failed", file=sys.stderr)
        return 1
    print(json.dumps(lock["sizes"], sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
