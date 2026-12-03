"""MBTiles writer and XYZ reader. Rows are stored in TMS order."""

import math
import os
import sqlite3
from collections.abc import Mapping, Sequence
from pathlib import Path

import numpy as np
from PIL import Image

from app.tiles.errors import PackError
from app.tiles.grid import TILE_PX, WEB_MERCATOR_BOUNDS, tms_row, xyz_y

Tile = tuple[int, int, int, bytes]


def tiles_from_equirectangular(image: Image.Image, zoom_min: int, zoom_max: int) -> list[Tile]:
    warped = warp_equirectangular(image, TILE_PX * (1 << zoom_max))
    return _tiles_from_square(warped, zoom_min, zoom_max)


def warp_equirectangular(image: Image.Image, side: int) -> Image.Image:
    source = np.asarray(image.convert("RGBA"))
    height, width = source.shape[:2]
    rows = (np.arange(side) + 0.5) / side
    cols = (np.arange(side) + 0.5) / side
    latitude = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * rows))))
    longitude = cols * 360.0 - 180.0
    source_y = np.clip(((90.0 - latitude) / 180.0 * height).astype(np.int32), 0, height - 1)
    source_x = np.clip(((longitude + 180.0) / 360.0 * width).astype(np.int32), 0, width - 1)
    warped = source[source_y][:, source_x]
    return Image.fromarray(warped, mode="RGBA")


def mercator_latitude(y_fraction: float) -> float:
    return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y_fraction))))


def tiles_from_image(image: Image.Image, zoom_min: int, zoom_max: int) -> list[Tile]:
    if image.height * 2 == image.width:
        return tiles_from_equirectangular(image, zoom_min, zoom_max)
    return _tiles_from_square(image, zoom_min, zoom_max)


def _tiles_from_square(image: Image.Image, zoom_min: int, zoom_max: int) -> list[Tile]:
    side = image.width
    tiles: list[Tile] = []
    for zoom in range(zoom_min, zoom_max + 1):
        count = 1 << zoom
        span = side // count
        for y in range(count):
            for x in range(count):
                box = (x * span, y * span, (x + 1) * span, (y + 1) * span)
                tile = image.crop(box)
                if tile.size != (TILE_PX, TILE_PX):
                    tile = tile.resize((TILE_PX, TILE_PX), Image.Resampling.LANCZOS)
                tiles.append((zoom, x, tms_row(zoom, y), _png(tile)))
    tiles.sort()
    return tiles


def write_mbtiles(path: Path, metadata: Mapping[str, str], tiles: Sequence[Tile]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".partial")
    if temporary.exists():
        temporary.unlink()
    connection = sqlite3.connect(temporary)
    try:
        connection.execute("PRAGMA page_size=4096")
        connection.execute("PRAGMA journal_mode=OFF")
        connection.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
        connection.execute(
            "CREATE TABLE tiles ("
            "zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)"
        )
        connection.execute(
            "CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row)"
        )
        connection.executemany(
            "INSERT INTO metadata (name, value) VALUES (?, ?)",
            sorted(metadata.items()),
        )
        connection.executemany(
            "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)",
            tiles,
        )
        connection.commit()
    except Exception:
        connection.close()
        temporary.unlink(missing_ok=True)
        raise
    else:
        connection.close()
    os.replace(temporary, path)


def read_metadata(path: Path) -> dict[str, str]:
    connection = _connect(path)
    try:
        rows = connection.execute("SELECT name, value FROM metadata").fetchall()
    finally:
        connection.close()
    return {name: value for name, value in rows}


def read_xyz(path: Path, zoom: int, x: int, y: int) -> bytes:
    connection = _connect(path)
    try:
        row = connection.execute(
            "SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?",
            (zoom, x, tms_row(zoom, y)),
        ).fetchone()
    finally:
        connection.close()
    if row is None:
        raise PackError("tile-miss")
    blob = row[0]
    if not isinstance(blob, bytes):
        raise PackError("tile-miss")
    return blob


def list_xyz(path: Path) -> list[tuple[int, int, int]]:
    connection = _connect(path)
    try:
        rows = connection.execute(
            "SELECT zoom_level, tile_column, tile_row FROM tiles ORDER BY 1, 2, 3"
        ).fetchall()
    finally:
        connection.close()
    return [(zoom, column, xyz_y(zoom, row)) for zoom, column, row in rows]


def load_raster(source: Path | bytes, zoom_max: int) -> Image.Image:
    expected = TILE_PX * (1 << zoom_max)
    if isinstance(source, Path):
        image = Image.open(source)
    else:
        from io import BytesIO

        image = Image.open(BytesIO(source))
    image.load()
    if image.size != (expected, expected):
        raise PackError("source-size", expected_side=expected, actual=image.size)
    return image.convert("RGBA")


def metadata_for(record_fields: Mapping[str, str], zoom_min: int, zoom_max: int) -> dict[str, str]:
    return {
        "name": record_fields["name"],
        "format": "png",
        "type": "baselayer",
        "version": "1",
        "minzoom": str(zoom_min),
        "maxzoom": str(zoom_max),
        "bounds": WEB_MERCATOR_BOUNDS,
        "attribution": record_fields["attribution"],
        "license": record_fields["license"],
        "terms_url": record_fields["terms_url"],
        "retrieved": record_fields["retrieved"],
    }


def _png(image: Image.Image) -> bytes:
    from io import BytesIO

    buffer = BytesIO()
    image.save(buffer, format="PNG", optimize=False)
    blob = buffer.getvalue()
    check = Image.open(BytesIO(blob))
    check.load()
    if check.size != (TILE_PX, TILE_PX):
        raise PackError("bad-tile")
    return blob


def _connect(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
