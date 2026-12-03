"""Check pack.lock.json against the files it pins."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_ZOOM_MAX, BASELINE_ZOOM_MIN, TILE_PX
from app.tiles.rights import baseline_members, load_catalogue

_SHA = re.compile(r"^[0-9a-f]{64}$")
_ESRI = ("esri", "arcgis", "arcgisonline")


def check_lock(lock_path: Path, catalogue_path: Path | None = None) -> list[str]:
    if not lock_path.is_file():
        return ["missing-lock"]
    try:
        document = json.loads(lock_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return ["bad-schema"]
    errors = _shape_errors(document)
    if errors:
        return errors
    if catalogue_path is not None:
        expected = [layer.id for layer in baseline_members(load_catalogue(catalogue_path))]
        if [asset["id"] for asset in document["assets"]] != expected:
            return ["catalogue-mismatch"]
    assets = document["assets"]
    found: list[str] = []
    catalogue = load_catalogue(catalogue_path) if catalogue_path is not None else []
    by_id = {layer.id: layer for layer in catalogue}
    for asset in assets:
        if asset.get("sha256") is None or asset.get("source_sha256") is None:
            found.append("unset-hash")
        layer = by_id.get(asset["id"])
        if layer is not None and asset.get("license") != layer.license:
            found.append("licence-mismatch")
    if found:
        return found
    pack_dir = lock_path.parent
    listed = {asset["path"] for asset in assets}
    if pack_dir.is_dir():
        for candidate in pack_dir.iterdir():
            if candidate.suffix not in {".mbtiles", ".geojson"}:
                continue
            if candidate.name not in listed:
                found.append("unlisted-file")
    for asset in assets:
        path = pack_dir / asset["path"]
        label = f"{asset['id']} {asset['path']}".casefold()
        if any(marker in label for marker in _ESRI):
            found.append("esri-forbidden")
            continue
        if not path.is_file():
            continue
        blob = path.read_bytes()
        if hashlib.sha256(blob).hexdigest() != asset["sha256"] or len(blob) != asset["bytes"]:
            found.append("hash-mismatch")
            continue
        layer = by_id.get(asset["id"])
        if layer is not None and path.suffix == ".mbtiles":
            from app.tiles.mbtiles import read_metadata

            if read_metadata(path).get("license") != layer.license:
                found.append("licence-mismatch")
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="app.tiles.lockcheck")
    parser.add_argument("--lock", type=Path, default=Path("app/tiles/pack.lock.json"))
    parser.add_argument(
        "--catalogue",
        type=Path,
        default=Path("frontend/src/host/tile-layers.json"),
    )
    args = parser.parse_args(argv)
    errors = check_lock(args.lock, args.catalogue)
    for error in errors:
        print(error, file=sys.stderr)
    return 1 if errors else 0


def _shape_errors(document: object) -> list[str]:
    if not isinstance(document, dict):
        return ["bad-schema"]
    zoom = document.get("zoom")
    assets = document.get("assets")
    if (
        document.get("schema") != 1
        or document.get("pack") != "baseline"
        or document.get("grid") != "xyz"
        or document.get("row_order") != "tms"
        or document.get("tile_px") != TILE_PX
        or not isinstance(zoom, dict)
        or zoom.get("min") != BASELINE_ZOOM_MIN
        or not isinstance(zoom.get("max"), int)
        or zoom["max"] > BASELINE_ZOOM_MAX
        or zoom["max"] < BASELINE_ZOOM_MIN
        or not isinstance(assets, list)
    ):
        return ["bad-schema"]
    for asset in assets:
        if not isinstance(asset, dict):
            return ["bad-schema"]
        path = asset.get("path")
        layer_id = asset.get("id")
        if not isinstance(path, str) or not isinstance(layer_id, str) or not layer_id:
            return ["bad-schema"]
        if path.endswith(".geojson"):
            role = "vector"
        elif path.endswith(".mbtiles"):
            role = "raster"
        else:
            return ["bad-schema"]
        digest = asset.get("sha256")
        size = asset.get("bytes")
        if asset.get("role") != role:
            return ["bad-schema"]
        source_digest = asset.get("source_sha256")
        if digest is None or source_digest is None:
            continue
        digest_ok = isinstance(digest, str) and _SHA.match(digest)
        source_ok = isinstance(source_digest, str) and _SHA.match(source_digest)
        size_ok = isinstance(size, int) and not isinstance(size, bool) and size >= 0
        if not digest_ok or not source_ok or not size_ok:
            return ["bad-schema"]
    return []


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except PackError as error:
        print(error.code, file=sys.stderr)
        raise SystemExit(2) from error
