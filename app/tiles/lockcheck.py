"""Check pack.lock.json against the files it pins."""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_ZOOM_MAX, BASELINE_ZOOM_MIN, TILE_PX
from app.tiles.rights import baseline_members, is_raster, load_catalogue

_SHA = re.compile(r"^[0-9a-f]{64}$")
_ESRI = ("esri", "arcgis", "arcgisonline")
_METADATA_ALLOW = frozenset({"pack.lock.json"})


def check_lock(
    lock_path: Path,
    catalogue_path: Path | None = None,
    pins_path: Path | None = None,
) -> list[str]:
    if pins_path is None:
        return ["unpinned-source"]
    if pins_path.exists() and lock_path.exists():
        try:
            if pins_path.samefile(lock_path):
                return ["unpinned-source"]
            resolved_pins = pins_path.resolve(strict=True)
            pack_root = lock_path.parent.resolve(strict=True)
        except OSError:
            return ["symlink"]
        if resolved_pins == pack_root or pack_root in resolved_pins.parents:
            return ["unpinned-source"]
    if _through_symlink(lock_path) or _through_symlink(pins_path) or (
        catalogue_path is not None and _through_symlink(catalogue_path)
    ):
        return ["symlink"]
    if not lock_path.is_file():
        return ["missing-lock"]
    reviewed = _reviewed_pins(pins_path)
    if reviewed is None:
        return ["unpinned-source"]
    try:
        document = json.loads(lock_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return ["bad-schema"]
    errors = _shape_errors(document)
    if errors:
        return errors
    assets = document["assets"]
    if catalogue_path is not None:
        expected = [layer.id for layer in baseline_members(load_catalogue(catalogue_path))]
        if [asset["id"] for asset in assets] != expected:
            return ["catalogue-mismatch"]
    found: list[str] = []
    catalogue = load_catalogue(catalogue_path) if catalogue_path is not None else []
    by_id = {layer.id: layer for layer in catalogue}
    outputs = {
        asset.get("path")
        for asset in assets
        if isinstance(asset.get("path"), str)
    }
    declared: set[str] = set()
    for asset in assets:
        if asset.get("sha256") is None or asset.get("source_sha256") is None:
            found.append("unset-hash")
        layer = by_id.get(asset["id"])
        if layer is not None and asset.get("license") != layer.license:
            found.append("licence-mismatch")
        output = asset.get("path")
        source = asset.get("source_path")
        role = asset.get("role")
        layer_id = asset.get("id")
        if isinstance(layer_id, str) and isinstance(role, str):
            expected_role = role
            if layer is not None:
                expected_role = "raster" if is_raster(layer) else "vector"
            canonical = _canonical_path(layer_id, expected_role)
            if output != canonical or role != expected_role:
                found.append("canonical-path")
        if isinstance(output, str):
            found.extend(_path_errors(output))
            declared.add(output)
            if _role_for(output) not in {None, role}:
                found.append("role-mismatch")
        if isinstance(source, str):
            found.extend(_path_errors(source, source=True))
            declared.add(source)
            if source in outputs:
                found.append("source-is-output")
        elif asset.get("source_sha256") is not None:
            found.append("missing-source")
        record = reviewed.get(layer_id) if isinstance(layer_id, str) else None
        if (
            not isinstance(record, dict)
            or record.get("path") != source
            or record.get("sha256") != asset.get("source_sha256")
        ):
            found.append("unpinned-source")
    if "unset-hash" in found or any(code in {"unsafe-path", "bad-extension"} for code in found):
        return found
    pack_dir = lock_path.parent
    if pack_dir.is_dir():
        for candidate in pack_dir.rglob("*"):
            relative = candidate.relative_to(pack_dir).as_posix()
            if _relative_symlink(pack_dir, relative):
                found.append("symlink")
                continue
            if not candidate.is_file():
                continue
            if relative in _METADATA_ALLOW or relative in declared:
                continue
            found.append("unlisted-file")
    for asset in assets:
        output = asset["path"]
        if _unsafe(output):
            continue
        path = pack_dir / output
        label = f"{asset['id']} {output}".casefold()
        if any(marker in label for marker in _ESRI):
            found.append("esri-forbidden")
            continue
        if _relative_symlink(pack_dir, output):
            found.append("symlink")
            continue
        if not path.is_file():
            found.append("missing-file")
            continue
        blob = path.read_bytes()
        if hashlib.sha256(blob).hexdigest() != asset["sha256"] or len(blob) != asset["bytes"]:
            found.append("hash-mismatch")
            continue
        source_name = asset.get("source_path")
        record = reviewed.get(asset["id"])
        expected = record.get("sha256") if isinstance(record, dict) else None
        if isinstance(source_name, str) and not _unsafe(source_name):
            source_path = pack_dir / source_name
            if _relative_symlink(pack_dir, source_name):
                found.append("symlink")
            elif not source_path.is_file():
                found.append("missing-source")
            else:
                digest = hashlib.sha256(source_path.read_bytes()).hexdigest()
                if digest != expected:
                    found.append("source-mismatch")
        layer = by_id.get(asset["id"])
        if layer is not None and path.suffix.casefold() == ".mbtiles":
            if _embedded_license(path) != layer.license:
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
    parser.add_argument("--pins", type=Path, default=None)
    args = parser.parse_args(argv)
    if args.pins is None:
        print("unpinned-source", file=sys.stderr)
        return 1
    errors = check_lock(args.lock, args.catalogue, args.pins)
    for error in errors:
        print(error, file=sys.stderr)
    return 1 if errors else 0


def _through_symlink(path: Path) -> bool:
    cursor = path
    while True:
        if cursor.is_symlink():
            return True
        parent = cursor.parent
        if parent == cursor:
            return False
        cursor = parent


def _relative_symlink(root: Path, relative: str) -> bool:
    if root.is_symlink():
        return True
    cursor = root
    for part in Path(relative).parts:
        cursor = cursor / part
        if cursor.is_symlink():
            return True
    return False


def _reviewed_pins(pins_path: Path | None) -> dict[str, object] | None:
    if pins_path is not None and _through_symlink(pins_path):
        return None
    if pins_path is None or pins_path.is_symlink() or not pins_path.is_file():
        return None
    try:
        document = json.loads(pins_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    sources = document.get("sources") if isinstance(document, dict) else None
    if not isinstance(sources, dict):
        return None
    return sources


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
        digest = asset.get("sha256")
        size = asset.get("bytes")
        if asset.get("role") not in {"raster", "vector"}:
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


def _embedded_license(path: Path) -> str | None:
    import sqlite3

    try:
        connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    except sqlite3.Error:
        return None
    try:
        row = connection.execute("SELECT value FROM metadata WHERE name = 'license'").fetchone()
    except sqlite3.Error:
        return None
    finally:
        connection.close()
    if row is None or not isinstance(row[0], str):
        return None
    return row[0]


def _canonical_path(layer_id: str, role: str) -> str:
    suffix = ".mbtiles" if role == "raster" else ".geojson"
    return f"{layer_id}{suffix}"


def _role_for(path: str) -> str | None:
    suffix = Path(path).suffix.casefold()
    if suffix == ".geojson":
        return "vector"
    if suffix == ".mbtiles":
        return "raster"
    return None


def _unsafe(path: str) -> bool:
    if path.startswith(("/", "\\")) or "\\" in path:
        return True
    parts = Path(path).parts
    return any(part == ".." for part in parts)


def _path_errors(path: str, *, source: bool = False) -> list[str]:
    if _unsafe(path) or "/" in path:
        return ["unsafe-path"]
    if source:
        return []
    if _role_for(path) is None:
        return ["bad-extension"]
    return []


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except PackError as error:
        print(error.code, file=sys.stderr)
        raise SystemExit(2) from error
