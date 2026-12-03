"""Check pack.lock.json against the files it pins."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_IDS, BASELINE_ZOOM_MAX, BASELINE_ZOOM_MIN, TILE_PX

_SHA = re.compile(r"^[0-9a-f]{64}$")
_ESRI = ("esri", "arcgis", "arcgisonline")


def check_lock(lock_path: Path) -> list[str]:
    if not lock_path.is_file():
        return ["missing-lock"]
    try:
        document = json.loads(lock_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return ["bad-schema"]
    errors = _shape_errors(document)
    if errors:
        return errors
    assets = document["assets"]
    pinned = [asset["sha256"] is not None for asset in assets]
    if any(pinned) and not all(pinned):
        return ["partial-pin"]
    pack_dir = lock_path.parent
    found: list[str] = []
    for asset in assets:
        path = pack_dir / asset["path"]
        label = f"{asset['id']} {asset['path']}".casefold()
        if any(marker in label for marker in _ESRI):
            found.append("esri-forbidden")
            continue
        if asset["sha256"] is None:
            if path.exists():
                found.append("unpinned-file")
            continue
        if not path.is_file():
            found.append("missing-file")
            continue
        blob = path.read_bytes()
        if hashlib.sha256(blob).hexdigest() != asset["sha256"] or len(blob) != asset["bytes"]:
            found.append("hash-mismatch")
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="app.tiles.lockcheck")
    parser.add_argument("--lock", type=Path, default=Path("app/tiles/pack.lock.json"))
    args = parser.parse_args(argv)
    errors = check_lock(args.lock)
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
    ids = [asset.get("id") if isinstance(asset, dict) else None for asset in assets]
    if ids != list(BASELINE_IDS):
        return ["bad-schema"]
    for asset in assets:
        if not isinstance(asset, dict):
            return ["bad-schema"]
        role = "vector" if asset["id"] == "natural-earth" else "raster"
        digest = asset.get("sha256")
        size = asset.get("bytes")
        if asset.get("role") != role or not isinstance(asset.get("path"), str):
            return ["bad-schema"]
        if digest is None and size is None:
            continue
        digest_ok = isinstance(digest, str) and _SHA.match(digest)
        size_ok = isinstance(size, int) and not isinstance(size, bool) and size >= 0
        if not digest_ok or not size_ok:
            return ["bad-schema"]
    return []


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except PackError as error:
        print(error.code, file=sys.stderr)
        raise SystemExit(2) from error
