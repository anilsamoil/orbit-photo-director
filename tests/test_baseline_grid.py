"""Synthetic, georeferenced day and night cells. Never acquire imagery."""

import hashlib
import json
import sqlite3
import sys
import zlib
from contextlib import closing

import numpy as np
import pytest
from PIL import Image, TiffImagePlugin

from app.tiles import build, geotiff, prepare_grid, raster
from app.tiles.build import DAY, NIGHT
from app.tiles.errors import PackError

EDGE = 64


def _tags(x, y):
    tags = TiffImagePlugin.ImageFileDirectory_v2()
    tags[33550] = (90 / EDGE, 90 / EDGE, 0.0)
    tags[33922] = (0.0, 0.0, 0.0, -180.0 + 90 * x, 90.0 - 90 * y, 0.0)
    tags[34735] = (1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326)
    return tags


def _error(call, *args):
    try:
        call(*args)
    except PackError as error:
        return error.code
    return None


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def grid(tmp_path, monkeypatch):
    monkeypatch.setattr(geotiff, "EDGE", EDGE)
    inputs = tmp_path / "cells"
    inputs.mkdir()
    records = {DAY: [], NIGHT: []}
    references = {}
    for key, blue in ((DAY, 18), (NIGHT, 211)):
        world = Image.new("RGB", (4 * EDGE, 2 * EDGE))
        world.putdata([(x, y, blue) for y in range(world.height) for x in range(world.width)])
        references[key] = world
        for x in range(4):
            for y in range(2):
                path = inputs / f"{key}-{x}-{y}.tif"
                image = world.crop((x * EDGE, y * EDGE, (x + 1) * EDGE, (y + 1) * EDGE))
                image.save(path, tiffinfo=_tags(x, y), compression="tiff_lzw" if y else "raw")
                records[key].append(
                    {
                        "column": x,
                        "row": y,
                        "product": "blue-marble-next-generation-2004-02"
                        if key == DAY
                        else "black-marble-2016",
                        "path": path.name,
                        "sha256": _sha(path),
                        "url": "https://earthobservatory.nasa.gov/fixture/" + path.name,
                        "retrieved": "2026-12-11",
                    }
                )
        records[key].reverse()
    pins = tmp_path / "review.json"
    pins.write_text(json.dumps({"toolchain": build.toolchain(), "sources": records}))
    return inputs, pins, tmp_path / "prepared", references


def test_every_seam_and_both_dateline_edges_match_the_global_image(grid):
    inputs, pins, output, references = grid
    prepare_grid.prepare(inputs, pins, output)
    prepared = json.loads((output / "prepared.json").read_text())
    assert (output / "grid.pins.json").read_bytes() == pins.read_bytes()
    assert prepared["grid_sha256"] == _sha(pins)
    for key in (DAY, NIGHT):
        record = prepared["sources"][key]
        path = output / record["path"]
        assert record["sha256"] == _sha(path)
        with Image.open(path) as actual:
            assert actual.size == (256, 128)
            assert actual.tobytes() == references[key].tobytes()
        # Compare decoded pixels after the regular projection and TMS writer too.
        original = output / (key + "-reference.png")
        references[key].save(original)
        expected = raster.write_raster(original, output / (key + "-ref.db"), {}, maximum=2)
        stored = output / (key + ".db")
        assert raster.write_raster(path, stored, {}, maximum=2) == expected
        with closing(sqlite3.connect(stored)) as db:
            assert db.execute("SELECT count(*) FROM tiles").fetchone() == (21,)


def test_grid_mismatch_never_publishes(grid):
    inputs, pins, output, _ = grid
    document = json.loads(pins.read_text())
    cell = document["sources"][NIGHT][-1]
    path = inputs / cell["path"]
    path.write_bytes(path.read_bytes() + b"altered")
    assert _error(prepare_grid.prepare, inputs, pins, output) == "source-mismatch"
    assert not output.exists()


def test_bad_grid_inventory_is_rejected_before_reading_pixels(grid):
    inputs, pins, output, _ = grid
    raw = pins.read_bytes()
    for error, change in (
        ("invalid-grid-inventory", lambda d: d[DAY].pop()),
        ("invalid-grid-inventory", lambda d: d.pop(NIGHT)),
        ("invalid-grid-inventory", lambda d: d[DAY][0].pop("sha256")),
        ("invalid-grid-coordinate", lambda d: d[NIGHT][1].update(row=1)),
        ("invalid-grid-coordinate", lambda d: d[DAY][1].update(row=False)),
        ("invalid-grid-coordinate", lambda d: d[DAY][1].update(column=4)),
        (
            "invalid-grid-product",
            lambda d: d[DAY][1].update(product="blue-marble-next-generation-2004-03"),
        ),
        ("invalid-grid-product", lambda d: d[NIGHT][0].update(product="black-marble-2012")),
        ("unsafe-source-name", lambda d: d[DAY][1].update(path=d[NIGHT][2]["path"].upper())),
        ("unsafe-source-name", lambda d: d[DAY][1].update(path="../a.tif")),
        ("invalid-source-url", lambda d: d[DAY][1].update(url="https://example.org/cell.tif")),
        (
            "invalid-source-url",
            lambda d: d[DAY][1].update(url="https://example.nasa.gov/wmts/tile"),
        ),
        ("invalid-source-date", lambda d: d[DAY][1].update(retrieved="2026-02-30")),
    ):
        document = json.loads(raw)
        change(document["sources"])
        pins.write_text(json.dumps(document))
        assert _error(prepare_grid.prepare, inputs, pins, output) == error
        assert not output.exists()


def test_absent_and_linked_cells_never_publish(grid):
    inputs, pins, output, _ = grid
    missing = inputs / json.loads(pins.read_text())["sources"][DAY][0]["path"]
    actual = missing.rename(inputs / "other.tif")
    assert _error(prepare_grid.prepare, inputs, pins, output) == "missing-or-linked-source"
    missing.symlink_to(actual)
    assert _error(prepare_grid.prepare, inputs, pins, output) == "missing-or-linked-source"
    assert not output.exists()


def test_geotags_override_names_and_matching_hashes(grid):
    inputs, pins, output, _ = grid
    document = json.loads(pins.read_text())
    cell = document["sources"][NIGHT][0]
    path = inputs / cell["path"]
    for tag, value, error in (
        (33550, (1.0, 1.0, 0.0), "invalid-grid-geography"),
        (33922, (0.0, 0.0, 0.0, -180.0, 90.0, 0.0), "invalid-grid-geography"),
        (274, 4, "invalid-grid-geography"),
        (34264, tuple([1.0] * 16), "invalid-grid-geography"),
        (34735, (1, 1, 0, 2, 1024, 0, 1, 2, 1025, 0, 1, 1), "invalid-grid-crs"),
        (34735, (1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 3857), "invalid-grid-crs"),
        (34735, (1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 2, 2048, 0, 1, 4326), "invalid-grid-crs"),
    ):
        tags = _tags(3, 1)
        tags[tag] = value
        Image.new("RGB", (EDGE, EDGE)).save(path, tiffinfo=tags)
        cell["sha256"] = _sha(path)
        pins.write_text(json.dumps(document))
        assert _error(prepare_grid.prepare, inputs, pins, output) == error
        assert not output.exists()


def test_uniform_cell_dimensions_and_colour_modes(grid):
    inputs, pins, output, _ = grid
    document = json.loads(pins.read_text())
    cell = document["sources"][DAY][0]
    path = inputs / cell["path"]
    for mode, edge, error in (
        ("RGB", EDGE - 1, "invalid-grid-geography"),
        ("RGBA", EDGE, "invalid-grid-format"),
        ("L", EDGE, "inconsistent-grid-mode"),
    ):
        Image.new(mode, (edge, edge)).save(path, tiffinfo=_tags(3, 1))
        cell["sha256"] = _sha(path)
        pins.write_text(json.dumps(document))
        assert _error(prepare_grid.prepare, inputs, pins, output) == error
        assert not output.exists()


def test_same_geographic_pair_cannot_duplicate_one_product(grid):
    inputs, pins, output, _ = grid
    document = json.loads(pins.read_text())
    for day, night in zip(document["sources"][DAY], document["sources"][NIGHT], strict=True):
        (inputs / night["path"]).write_bytes((inputs / day["path"]).read_bytes())
        night["sha256"] = day["sha256"]
    pins.write_text(json.dumps(document))
    assert _error(prepare_grid.prepare, inputs, pins, output) == "duplicate-raster-content"
    assert not output.exists()


def _tiled(path, image):
    size = 48
    tags = _tags(0, 0)
    payloads = [
        zlib.compress(image.crop((x, y, x + size, y + size)).tobytes())
        for y in range(0, EDGE, size)
        for x in range(0, EDGE, size)
    ]
    tags[256], tags[257], tags[258] = EDGE, EDGE, (8, 8, 8)
    tags[259], tags[262], tags[277], tags[284] = 8, 2, 3, 1
    tags[322], tags[323] = size, size
    tags[324], tags[325] = (0,) * len(payloads), tuple(map(len, payloads))
    tags.tagtype[324] = 4
    start = 8 + len(tags.tobytes(8))
    tags[324] = tuple(start + sum(map(len, payloads[:i])) for i in range(len(payloads)))
    with path.open("wb") as stream:
        tags.save(stream)
        stream.writelines(payloads)


def test_tiled_deflate_and_split_raw_strips_keep_partial_bin_samples(grid, monkeypatch):
    inputs, _, _, references = grid
    image = references[DAY].crop((0, 0, EDGE, EDGE))
    raw = inputs / "raw.tif"
    image.save(raw, tiffinfo=_tags(0, 0))
    tiled = inputs / "tiled.tif"
    _tiled(tiled, image)
    with Image.open(tiled) as check:
        assert check.tobytes() == image.tobytes()
    # One destination bin spans block boundaries in both axes.
    centres = [4, 13, 22, 32, 41, 50, 59]
    expected = np.array([[(x, y, 18) for x in centres] for y in centres])
    with geotiff.sample(tiled, 0, 0, 7) as actual:
        assert np.array_equal(actual, expected)
    monkeypatch.setattr(geotiff, "MAX_BLOCK", EDGE * 3 * 5)
    with geotiff.sample(raw, 0, 0, 7) as actual:
        assert np.array_equal(actual, expected)
    assert _error(geotiff.sample, tiled, 0, 0, 7) == "oversized-grid-block"


def test_malformed_cell_does_not_bypass_limits(grid, monkeypatch):
    inputs, _, _, references = grid
    image = references[DAY].crop((0, 0, EDGE, EDGE))
    path = inputs / "short.tif"
    image.save(path, tiffinfo=_tags(0, 0))
    path.write_bytes(path.read_bytes()[:-1])
    assert _error(geotiff.sample, path, 0, 0, EDGE) == "invalid-grid-block"
    monkeypatch.setattr(geotiff._Directory, "remaining", 120)
    assert _error(geotiff.sample, path, 0, 0, EDGE) == "oversized-grid-metadata"


def test_cli_uses_reviewed_inputs_and_never_replaces_output(grid, monkeypatch):
    inputs, pins, output, _ = grid
    monkeypatch.setattr(
        sys,
        "argv",
        ["prepare_grid", "--inputs", str(inputs), "--pins", str(pins), "--output", str(output)],
    )
    assert prepare_grid.main() == 0
    before = _sha(output / "prepared.json")
    assert prepare_grid.main() == 1
    assert _sha(output / "prepared.json") == before


def test_source_toolchain_is_independent(grid):
    inputs, pins, output, _ = grid
    pins.write_text(pins.read_text().replace('"pillow"', '"unknown"'))
    assert _error(prepare_grid.prepare, inputs, pins, output) == "toolchain-mismatch"
    assert not output.exists()


def test_grayscale_and_extra_frames(grid):
    inputs, _, _, _ = grid
    path = inputs / "gray.tif"
    image = Image.new("L", (EDGE, EDGE), 201)
    image.save(path, tiffinfo=_tags(0, 0), compression="packbits")
    with geotiff.sample(path, 0, 0, 8) as actual:
        assert actual.mode == "L"
        assert actual.getextrema() == (201, 201)
    image.save(path, tiffinfo=_tags(0, 0), save_all=True, append_images=[image])
    assert _error(geotiff.sample, path, 0, 0, EDGE) == "invalid-grid-format"


def test_bound_raw_and_decoded_reads_separately(grid, monkeypatch):
    inputs, _, _, _ = grid
    raw, tiled = inputs / "flat.tif", inputs / "flat-tiled.tif"
    image = Image.new("RGB", (EDGE, EDGE), (11, 55, 204))
    image.save(raw, tiffinfo=_tags(0, 0))
    _tiled(tiled, image)
    limit = EDGE * 3 * 5
    monkeypatch.setattr(geotiff, "MAX_BLOCK", limit)
    sizes = []
    decode = geotiff._decode

    def observe(tags, payload, width, height, bands):
        sizes.append(len(payload))
        return decode(tags, payload, width, height, bands)

    monkeypatch.setattr(geotiff, "_decode", observe)
    with geotiff.sample(raw, 0, 0, 7) as actual:
        assert actual.getextrema() == ((11, 11), (55, 55), (204, 204))
    assert max(sizes) <= limit
    with Image.open(tiled) as check:
        assert max(check.tag_v2[325]) < limit
    assert _error(geotiff.sample, tiled, 0, 0, 7) == "oversized-grid-block"


def _repin_geokeys(grid, entries, values=(), *, minor=0):
    inputs, pins, _, _ = grid
    document = json.loads(pins.read_text())
    cell = document["sources"][DAY][0]
    path = inputs / cell["path"]
    tags = _tags(3, 1)
    entries = [(1024, 0, 1, 2), (1025, 0, 1, 1), (2048, 0, 1, 4326), *entries]
    tags[34735] = (1, 1, minor, len(entries), *(n for entry in sorted(entries) for n in entry))
    if values:
        tags[34736] = values
    tags[34737] = "WGS 84|"
    Image.new("RGB", (EDGE, EDGE), (1, 2, 3)).save(path, tiffinfo=tags)
    cell["sha256"] = _sha(path)
    pins.write_text(json.dumps(document))


def test_matching_wgs84_metadata_prepares_the_grid(grid):
    inputs, pins, output, _ = grid
    entries = [
        (1026, 34737, 7, 0),
        (2049, 34737, 7, 0),
        (2050, 0, 1, 6326),
        (2051, 0, 1, 8901),
        (2052, 0, 1, 9001),
        (2054, 0, 1, 9102),
        (2056, 0, 1, 7030),
        (2060, 0, 1, 9102),
    ]
    values = (1.0, 0.017453292519943295, 6378137.0, 6356752.314245179, 298.257223563, 0.0)
    entries.extend((key, 34736, 1, i) for i, key in enumerate((2053, 2055, 2057, 2058, 2059, 2061)))
    _repin_geokeys(grid, entries, values, minor=1)
    prepare_grid.prepare(inputs, pins, output)
    assert (output / "prepared.json").is_file()


def test_contradictory_geographic_codes_never_publish(grid):
    inputs, pins, output, _ = grid
    for key, code in (
        (2050, 6267),
        (2051, 8903),
        (2052, 9002),
        (2054, 9101),
        (2056, 7008),
        (2060, 9101),
        (3072, 3857),
        (3075, 1),
    ):
        _repin_geokeys(grid, [(key, 0, 1, code)])
        assert _error(prepare_grid.prepare, inputs, pins, output) == "invalid-grid-crs"
        assert not output.exists()


def test_direct_geographic_overrides_never_publish(grid):
    inputs, pins, output, _ = grid
    for key, value in (
        (2053, 0.3048),
        (2055, 1.0),
        (2057, 6378206.4),
        (2058, 6356583.8),
        (2059, 294.98),
        (2061, 30.0),
    ):
        _repin_geokeys(grid, [(key, 34736, 1, 0)], (value,))
        assert _error(prepare_grid.prepare, inputs, pins, output) == "invalid-grid-crs"
        assert not output.exists()
    _repin_geokeys(grid, [(2061, 34736, 1, 0)], (0.0,))
    assert _error(prepare_grid.prepare, inputs, pins, output) is None


def test_ambiguous_geokey_references_never_publish(grid):
    inputs, pins, output, _ = grid
    for entries in (
        [(2050, 34736, 1, 6326)],
        [(2051, 0, 2, 8901)],
        [(2050, 0, 1, 6267), (2050, 0, 1, 6326)],
        [(2061, 34736, 1, 2)],
        [(2061, 34736, 2, 0)],
        [(2061, 0, 1, 0)],
        [(2049, 34737, 8, 0)],
    ):
        _repin_geokeys(grid, entries, (0.0, 30.0))
        assert _error(prepare_grid.prepare, inputs, pins, output) == "invalid-grid-crs"
        assert not output.exists()
    _repin_geokeys(grid, [], minor=2)
    assert _error(prepare_grid.prepare, inputs, pins, output) == "invalid-grid-geography"
    assert not output.exists()
