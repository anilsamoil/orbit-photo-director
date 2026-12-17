"""Prepare two global baseline rasters from independently pinned local GeoTIFF cells."""

import argparse
import hashlib
import json
import re
import struct
import sys
import tempfile
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image

from app.tiles import geotiff
from app.tiles.build import DAY, NIGHT, _copy_source, _sha, toolchain
from app.tiles.errors import PackError
from app.tiles.lockcheck import _through_symlink


def _inventory(raw):
    pins = json.loads(raw)
    if not isinstance(pins, dict) or pins.get("toolchain") != toolchain():
        raise PackError("toolchain-mismatch")
    sources = pins.get("sources")
    if not isinstance(sources, dict) or set(sources) != {DAY, NIGHT}:
        raise PackError("invalid-grid-inventory")
    names = set()
    for key, cells in sources.items():
        if not isinstance(cells, list) or len(cells) != 8:
            raise PackError("invalid-grid-inventory")
        slots = {(x, y) for x in range(4) for y in range(2)}
        for cell in cells:
            fields = ("path", "sha256", "product", "url", "retrieved")
            if not isinstance(cell, dict) or not all(isinstance(cell.get(k), str) for k in fields):
                raise PackError("invalid-grid-inventory")
            x, y = cell.get("column"), cell.get("row")
            if type(x) is not int or type(y) is not int or (x, y) not in slots:
                raise PackError("invalid-grid-coordinate")
            slots.remove((x, y))
            name = cell["path"].lower()
            if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*\.tiff?", name) or name in names:
                raise PackError("unsafe-source-name")
            names.add(name)
            product = cell["product"]
            day = r"blue-marble-next-generation-[0-9]{4}-(0[1-9]|1[0-2])"
            if product != cells[0]["product"] or not re.fullmatch(
                day if key == DAY else "black-marble-2016", product
            ):
                raise PackError("invalid-grid-product")
            url = urlsplit(cell["url"])
            if (
                url.scheme != "https"
                or not url.hostname
                or url.netloc != url.hostname
                or not (url.hostname == "nasa.gov" or url.hostname.endswith(".nasa.gov"))
                or url.query
                or url.fragment
                or not url.path.strip("/")
                or "/wmts/" in url.path.lower()
                or "{" in url.path
                or any(c.isspace() for c in cell["url"])
            ):
                raise PackError("invalid-source-url")
            try:
                retrieved = date.fromisoformat(cell["retrieved"])
            except ValueError as exc:
                raise PackError("invalid-source-date") from exc
            if retrieved.isoformat() != cell["retrieved"]:
                raise PackError("invalid-source-date")
    return sources


def prepare(inputs: Path, pins: Path, output: Path) -> dict:
    if any(_through_symlink(p) for p in (inputs, pins, output)):
        raise PackError("symlink")
    if output.exists():
        raise PackError("output-exists")
    raw = pins.read_bytes()
    sources = _inventory(raw)
    prepared = {}
    side = min(geotiff.EDGE, geotiff.SIDE)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".grid-") as tmp:
        stage = Path(tmp)
        for key, cells in sources.items():
            mode = None
            with Image.new("RGB", (side * 4, side * 2)) as world:
                for cell in cells:
                    _copy_source(inputs, stage, cell)
                    path = stage / cell["path"]
                    x, y = cell["column"], cell["row"]
                    with geotiff.sample(path, x, y, side) as block:
                        if mode is not None and block.mode != mode:
                            raise PackError("inconsistent-grid-mode")
                        mode = block.mode
                        world.paste(block, (side * x, side * y))
                    path.unlink()
                derived = stage / (key + ".png")
                world.save(derived)
            prepared[key] = {
                "path": derived.name,
                "sha256": _sha(derived),
                "projection": "equirectangular",
                "product": cells[0]["product"],
            }
        if prepared[DAY]["sha256"] == prepared[NIGHT]["sha256"]:
            raise PackError("duplicate-raster-content")
        review = {"grid_sha256": hashlib.sha256(raw).hexdigest(), "sources": prepared}
        (stage / "grid.pins.json").write_bytes(raw)
        (stage / "prepared.json").write_text(json.dumps(review, sort_keys=True, indent=2) + "\n")
        stage.rename(output)
    return review


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("inputs", "pins", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    try:
        prepare(args.inputs, args.pins, args.output)
    except PackError as error:
        print(error.code, file=sys.stderr)
        return 1
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        SyntaxError,
        IndexError,
        struct.error,
        Warning,
        Image.DecompressionBombError,
    ):
        print("grid-preparation-failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
