"""Read a pinned, north-up NASA grid cell without materializing the global source."""

import io
import warnings
from math import isclose, pi
from pathlib import Path

import numpy as np
from PIL import Image
from PIL.TiffImagePlugin import ImageFileDirectory_v2

from app.tiles.errors import PackError
from app.tiles.grid import BASELINE_ZOOM_MAX, TILE_PX

EDGE = 21_600
MAX_BLOCK = 16 * 1024 * 1024
SIDE = TILE_PX * (1 << BASELINE_ZOOM_MAX) // 4


_WGS84_CODES = {
    1024: 2,  # Geographic
    1025: 1,  # PixelIsArea
    2048: 4326,
    2050: 6326,  # Datum
    2051: 8901,  # Greenwich
    2052: 9001,  # Metres
    2054: 9102,  # Degrees
    2056: 7030,  # Ellipsoid
    2060: 9102,  # Azimuth in degrees
}
_WGS84_PARAMETERS = {
    2053: 1.0,
    2055: pi / 180,
    2057: 6_378_137.0,
    2058: 6_356_752.314245179,
    2059: 298.257223563,
    2061: 0.0,
}


class _Directory(io.BufferedReader):
    """Cap metadata as well as pixels. Large tags can sit outside the IFD."""

    remaining = 8 * 1024 * 1024

    def read(self, size=-1):
        if not 0 <= size <= self.remaining:
            raise PackError("oversized-grid-metadata")
        self.remaining -= size
        return super().read(size)


def _geography(tags, column, row):
    scale = tags.get(33550, ())
    origin = tags.get(33922, ())
    keys = tags.get(34735, ())
    if (
        tags.get(256) != EDGE
        or tags.get(257) != EDGE
        or tags.get(274, 1) != 1
        or 34264 in tags
        or len(scale) != 3
        or len(origin) != 6
        or not np.allclose(scale, (90 / EDGE, 90 / EDGE, 0), atol=1e-10, rtol=0)
        or not np.allclose(
            origin, (0, 0, 0, -180 + 90 * column, 90 - 90 * row, 0), atol=1e-8, rtol=0
        )
        or len(keys) < 4
        or tags.tagtype.get(34735) != 3
        or keys[:2] != (1, 1)
        or keys[2] not in (0, 1)
        or len(keys) != 4 + 4 * keys[3]
    ):
        raise PackError("invalid-grid-geography")
    crs = {keys[i]: keys[i + 1 : i + 4] for i in range(4, len(keys), 4)}
    if len(crs) != keys[3] or not {1024, 1025, 2048}.issubset(crs):
        raise PackError("invalid-grid-crs")
    parameters = tags.get(34736, ())
    if isinstance(parameters, float):
        parameters = (parameters,)
    for key, (location, count, value) in crs.items():
        if key in _WGS84_CODES:
            if (location, count, value) == (0, 1, _WGS84_CODES[key]):
                continue
        elif key in _WGS84_PARAMETERS:
            if (
                (location, count) == (34736, 1)
                and tags.tagtype.get(34736) == 12
                and value < len(parameters)
                and isclose(parameters[value], _WGS84_PARAMETERS[key], rel_tol=1e-12)
            ):
                continue
        elif key in (1026, 2049):
            if (
                location == 34737
                and tags.tagtype.get(34737) == 2
                and count > 0
                and value + count <= len(tags[34737])
            ):
                continue
        raise PackError("invalid-grid-crs")


def _decode(tags, payload, width, height, bands):
    # A TIFF strip or tile is independently compressed. Wrap only this block
    # in a one-strip directory so Pillow enforces its normal decoder limits.
    if tags.get(259, 1) == 1:
        if len(payload) != width * height * bands:
            raise PackError("invalid-grid-block")
        return np.frombuffer(payload, np.uint8).reshape(height, width, bands)
    single = ImageFileDirectory_v2(prefix=tags.prefix)
    for tag in (258, 259, 262, 277, 284, 317):
        if tag in tags:
            single[tag] = tags[tag]
    single[256], single[257], single[278] = width, height, height
    single[273], single[279] = (0,), (len(payload),)
    with io.BytesIO() as stream:
        single.save(stream)
        stream.write(payload)
        stream.seek(0)
        with Image.open(stream, formats=["TIFF"]) as block:
            return np.asarray(block).reshape(height, width, bands)


def _blocks(stream, tags, bands):
    storage = {273, 279, 322, 323, 324, 325}.intersection(tags)
    if storage == {322, 323, 324, 325}:
        width, height, offsets, counts = tags[322], tags[323], tags[324], tags[325]
    elif storage == {273, 279}:
        width, height = EDGE, min(tags.get(278, EDGE), EDGE)
        offsets, counts = tags[273], tags[279]
    else:
        raise PackError("invalid-grid-block")
    if not 0 < width <= 32_768 or not 0 < height <= 32_768 or width * bands > MAX_BLOCK:
        raise PackError("invalid-grid-block")
    columns = (EDGE + width - 1) // width
    if len(offsets) != len(counts) or len(offsets) != columns * ((EDGE + height - 1) // height):
        raise PackError("invalid-grid-block")
    raw = tags.get(259, 1) == 1
    length = stream.seek(0, io.SEEK_END)
    for i, (offset, count) in enumerate(zip(offsets, counts, strict=True)):
        x, y = i % columns * width, i // columns * height
        rows = height if 324 in tags else min(height, EDGE - y)
        if offset < 8 or count < 1 or offset + count > length:
            raise PackError("invalid-grid-block")
        if raw and count != rows * width * bands:
            raise PackError("invalid-grid-block")
        if not raw and (count > MAX_BLOCK or width * rows * bands > MAX_BLOCK):
            raise PackError("oversized-grid-block")
        stream.seek(offset)
        step = MAX_BLOCK // (width * bands) if raw else rows
        for start in range(0, min(rows, EDGE - y), step):
            h = min(step, rows - start)
            n = h * width * bands if raw else count
            data = stream.read(n)
            if len(data) != n:
                raise PackError("invalid-grid-block")
            yield x, y + start, _decode(tags, data, width, h, bands)


def sample(path: Path, column: int, row: int, side: int) -> Image.Image:
    """Average source pixel centres into aligned bins, including partial edge tiles."""
    if not 1 <= side <= min(SIDE, EDGE):
        raise PackError("invalid-grid-target")
    bins = ((2 * np.arange(EDGE) + 1) * side) // (2 * EDGE)
    counts = np.bincount(bins).astype(np.uint32)
    area = np.multiply.outer(counts, counts)[:, :, None]
    if int(area.max()) * 256 > np.iinfo(np.uint32).max:
        raise PackError("invalid-grid-target")
    with path.open("rb", buffering=0) as stream, warnings.catch_warnings():
        warnings.simplefilter("error")
        directory = _Directory(stream)
        tags = ImageFileDirectory_v2(directory.read(8))
        directory.seek(tags.next)
        tags.load(directory)
        directory.detach()
        _geography(tags, column, row)
        bands = tags.get(277, 1)
        compression = tags.get(259, 1)
        predictors = (1,) if compression == 1 else (1, 2)
        if (
            tags.next
            or 330 in tags
            or 338 in tags
            or bands not in (1, 3)
            or tags.get(258) != (8,) * bands
            or tags.get(262) != (1 if bands == 1 else 2)
            or tags.get(284, 1) != 1
            or compression not in (1, 5, 8, 32946, 32773)
            or tags.get(339, (1,) * bands) != (1,) * bands
            or tags.get(266, 1) != 1
            or tags.get(317, 1) not in predictors
        ):
            raise PackError("invalid-grid-format")
        sums = np.zeros((side, side, bands), np.uint32)
        for x, y, block in _blocks(stream, tags, bands):
            p = block[: EDGE - y, : EDGE - x]
            for axis, start in ((1, x), (0, y)):
                indices = bins[start : start + p.shape[axis]]
                cuts = np.r_[0, np.flatnonzero(np.diff(indices)) + 1]
                p = np.add.reduceat(p, cuts, axis=axis, dtype=np.uint32)
            top, left = bins[y], bins[x]
            sums[top : top + p.shape[0], left : left + p.shape[1]] += p
    sums += area // 2
    sums //= area
    pixels = sums.astype(np.uint8)
    return Image.fromarray(pixels[:, :, 0] if bands == 1 else pixels)
