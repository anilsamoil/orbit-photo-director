"""Warp one north-up global equirectangular image into a baseline MBTiles file."""

import hashlib
import io
import math
import sqlite3
from contextlib import closing
from pathlib import Path

from PIL import Image

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_ZOOM_MAX, BASELINE_ZOOM_MIN, TILE_PX

Digests = dict[tuple[int, int, int], bytes]


def tms_row(z: int, y: int) -> int:
    return (1 << z) - 1 - y


def _strip(source: Image.Image, side: int, y: int) -> Image.Image:
    # Project each row edge separately. A linear warp of the four tile corners
    # puts the middle latitudes in the wrong place, especially at zoom zero.
    def row(edge: int) -> float:
        v = (y * TILE_PX + edge) / side
        latitude = math.atan(math.sinh(math.pi * (1 - 2 * v)))
        return source.height * (0.5 - latitude / math.pi)

    mesh = []
    top = row(0)
    for i in range(TILE_PX):
        bottom = row(i + 1)
        quad = (0, top, 0, bottom, source.width, bottom, source.width, top)
        mesh.append(((0, i, side, i + 1), quad))
        top = bottom
    return source.transform((side, TILE_PX), Image.Transform.MESH, mesh, Image.Resampling.BILINEAR)


def _populate(db: sqlite3.Connection, source: Image.Image, maximum: int) -> Digests:
    expected: Digests = {}
    for zoom in range(BASELINE_ZOOM_MIN, maximum + 1):
        width = 1 << zoom
        for y in range(width):
            strip = _strip(source, width * TILE_PX, y)
            for x in range(width):
                tile = strip.crop((x * TILE_PX, 0, (x + 1) * TILE_PX, TILE_PX))
                tile.info.clear()
                buffer = io.BytesIO()
                tile.save(buffer, format="PNG", compress_level=2)
                payload = buffer.getvalue()
                expected[zoom, x, y] = hashlib.sha256(payload).digest()
                db.execute(
                    "INSERT INTO tiles VALUES (?,?,?,?)", (zoom, x, tms_row(zoom, y), payload)
                )
    return expected


def verify_raster(path: Path, metadata: dict[str, str], expected: Digests) -> str:
    """Reopen SQLite and compare the stored inventory to pre-insert XYZ digests."""
    pixels = hashlib.sha256()
    pending = expected.copy()
    maximum = int(metadata["maxzoom"])
    if len(pending) != sum(4**z for z in range(BASELINE_ZOOM_MIN, maximum + 1)):
        raise PackError("missing-tile")
    with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise PackError("invalid-database")
        if dict(db.execute("SELECT name, value FROM metadata")) != metadata:
            raise PackError("wrong-metadata")
        for z, x, row, payload in db.execute(
            "SELECT * FROM tiles ORDER BY zoom_level, tile_column, tile_row"
        ):
            if not (0 <= z <= maximum and 0 <= x < 1 << z and 0 <= row < 1 << z):
                raise PackError("unexpected-coordinate")
            digest = pending.pop((z, x, tms_row(z, row)), None)
            if digest != hashlib.sha256(payload).digest():
                raise PackError("tile-mismatch")
            with Image.open(io.BytesIO(payload), formats=["PNG"]) as image:
                if image.size != (TILE_PX, TILE_PX):
                    raise PackError("invalid-tile-size")
                pixels.update(image.convert("RGB").tobytes())
    if pending:
        raise PackError("missing-tile")
    return pixels.hexdigest()


def write_raster(
    source: Path,
    output: Path,
    credits: dict[str, str],
    maximum: int = BASELINE_ZOOM_MAX,
) -> str:
    if type(maximum) is not int or not BASELINE_ZOOM_MIN <= maximum <= BASELINE_ZOOM_MAX:
        raise PackError("invalid-zoom")
    metadata = {
        **credits,
        "format": "png",
        "scheme": "tms",
        "minzoom": str(BASELINE_ZOOM_MIN),
        "maxzoom": str(maximum),
        "bounds": "-180,-85.05112878,180,85.05112878",
        "type": "baselayer",
        "version": "1",
    }
    with Image.open(source, formats=["JPEG", "PNG", "TIFF"]) as image:
        if image.width != 2 * image.height or image.getexif().get(274, 1) != 1:
            raise PackError("invalid-projection")
        if image.mode not in {"RGB", "L"} or getattr(image, "n_frames", 1) != 1:
            raise PackError("invalid-raster")
        with closing(sqlite3.connect(output)) as db, db:
            db.execute("CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute(
                "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER,"
                " tile_data BLOB NOT NULL, PRIMARY KEY (zoom_level, tile_column, tile_row))"
            )
            db.executemany("INSERT INTO metadata VALUES (?,?)", sorted(metadata.items()))
            expected = _populate(db, image, maximum)
    return verify_raster(output, metadata, expected)
