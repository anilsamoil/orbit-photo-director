"""Offline inputs only. The pixel probes below never use the writer's row transform."""

import base64
import hashlib
import io
import json
import math
import sqlite3
import zipfile
from contextlib import closing
from pathlib import Path

import pytest
from PIL import Image

from app.tiles import build, raster
from app.tiles.build import CATALOGUE, DAY, LOCK, NIGHT, OUTPUTS, VECTOR
from app.tiles.errors import PackError
from app.tiles.lockcheck import check_lock
from app.tiles.vectors import write_vector


def _png(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def _vector() -> dict:
    label = Image.new("RGBA", (5, 7))
    for point in [(2, y) for y in range(7)] + [(x, 0) for x in range(5)]:
        label.putpixel(point, (255, 255, 255, 255))
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {},
                "geometry": {
                    "type": "MultiLineString",
                    "coordinates": [
                        [[-180, -90], [-90, -45]],
                        [[1, 20], [180, 90]],
                    ],
                },
            },
            {
                "type": "Feature",
                "properties": {"name": "T"},
                "geometry": {"type": "Point", "coordinates": [10, 30]},
            },
        ],
        "label_images": {"T": base64.b64encode(_png(label)).decode()},
    }


def _sources(root: Path) -> tuple[Path, Path]:
    inputs = root / "inputs"
    inputs.mkdir()
    records = {}
    for key, blue in ((DAY, 32), (NIGHT, 224)):
        # Red and green encode source latitude and longitude independently.
        source = Image.new("RGB", (512, 256))
        source.putdata([(y, x // 2, blue) for y in range(256) for x in range(512)])
        filename = key + ".png"
        payload = _png(source)
        (inputs / filename).write_bytes(payload)
        records[key] = {
            "path": filename,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "projection": "equirectangular",
            "retrieved": "2026-12-11",
            "url": "https://earthobservatory.nasa.gov/fixture/" + filename,
        }
    vector = json.dumps(_vector()).encode()
    (inputs / "labels.geojson").write_bytes(vector)
    records[VECTOR] = {
        "path": "labels.geojson",
        "sha256": hashlib.sha256(vector).hexdigest(),
        "projection": "geojson",
        "retrieved": "2026-12-11",
        "url": "https://naturalearthdata.com/fixture/labels.geojson",
    }
    pins = root / "reviewed.json"
    pins.write_text(json.dumps({"sources": records, "toolchain": build.toolchain()}))
    return inputs, pins


@pytest.fixture(scope="module")
def packed(tmp_path_factory):
    root = tmp_path_factory.mktemp("pack")
    inputs, pins = _sources(root)
    output = root / "generation"
    lock = build.build(inputs, pins, output)
    return inputs, pins, output, lock


def _raw(db: sqlite3.Connection, z: int, x: int, row: int) -> Image.Image:
    (payload,) = db.execute(
        "SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?",
        (z, x, row),
    ).fetchone()
    tile = Image.open(io.BytesIO(payload))
    tile.load()
    return tile


def test_raw_tms_orientation_and_mercator_pixels(tmp_path):
    inputs, _ = _sources(tmp_path)
    for key, channel in ((DAY, 32), (NIGHT, 224)):
        output = tmp_path / OUTPUTS[key]
        raster.write_raster(inputs / (key + ".png"), output, {"name": key}, maximum=1)
        with closing(sqlite3.connect(output)) as db:
            south = _raw(db, 1, 0, 0).getpixel((128, 128))
            north = _raw(db, 1, 0, 1).getpixel((128, 128))
            assert north[0] < 40 and south[0] > 210
            assert north[2] == south[2] == channel
            assert north[1] == pytest.approx(64, abs=1)
            world = _raw(db, 0, 0, 0)
            for latitude in (-80, -60, 0, 60, 80):
                v = (1 - math.asinh(math.tan(math.radians(latitude))) / math.pi) / 2
                red = world.getpixel((127, int(v * 256)))[0]
                assert red == pytest.approx((90 - latitude) * 256 / 180, abs=2)


def test_full_baseline_is_paired_credited_and_measured(packed):
    _, pins, output, lock = packed
    assert check_lock(output / LOCK, CATALOGUE, pins) == []
    assert lock == json.loads((output / LOCK).read_text())
    assert lock["zoom"] == {"min": 0, "max": 5}
    assert [a["id"] for a in lock["assets"]] == [DAY, NIGHT, VECTOR]
    layers = {r["id"]: r for r in json.loads(CATALOGUE.read_text())["layers"]}
    for key, channel in ((DAY, 32), (NIGHT, 224)):
        with closing(sqlite3.connect(output / OUTPUTS[key])) as db:
            rows = db.execute("SELECT zoom_level,tile_column,tile_row FROM tiles").fetchall()
            assert len(rows) == 1365
            assert set(rows) == {
                (z, x, y) for z in range(6) for x in range(2**z) for y in range(2**z)
            }
            tile = _raw(db, 5, 29, 31)
            assert tile.size == (256, 256)
            r, g, b = tile.getpixel((128, 128))
            assert r < 15 and g > 230 and b == channel
            metadata = dict(db.execute("SELECT name,value FROM metadata"))
            assert layers[key]["attribution"] in metadata["attribution"]
            assert "Global Imagery Browse Services (GIBS)" in metadata["attribution"]
            assert metadata["license"] == layers[key]["license"]
            assert metadata["retrieved"] == layers[key]["retrieved"]
            assert metadata["source_retrieved"] == "2026-12-11"
            assert metadata["source"].endswith(key + ".png")
            assert metadata["scheme"] == "tms"
    vector = json.loads((output / OUTPUTS[VECTOR]).read_text())
    assert vector["metadata"]["attribution"] == layers[VECTOR]["attribution"]
    assert vector["metadata"]["license"] == layers[VECTOR]["license"]
    assert vector["features"] == _vector()["features"]
    assert vector["label_images"] == _vector()["label_images"]
    assert lock["sizes"]["asset_bytes"] == sum(
        (output / name).stat().st_size for name in OUTPUTS.values()
    )
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        for name in OUTPUTS.values():
            bundle.write(output / name, name)
    assert lock["sizes"]["estimated_zip_bytes"] == len(archive.getvalue())


def test_new_generation_is_byte_identical_and_never_replaces_an_old_one(packed, tmp_path):
    inputs, pins, previous, lock = packed
    with pytest.raises(PackError, match="output-exists"):
        build.build(inputs, pins, previous)
    fresh = tmp_path / "another"
    assert build.build(inputs, pins, fresh) == lock
    for name in [LOCK, *OUTPUTS.values()]:
        assert (fresh / name).read_bytes() == (previous / name).read_bytes()


def test_rejects_square_equirectangular_input(tmp_path):
    source = tmp_path / "square.png"
    source.write_bytes(_png(Image.new("RGB", (256, 256))))
    with pytest.raises(PackError, match="invalid-projection"):
        raster.write_raster(source, tmp_path / "bad.mbtiles", {}, maximum=0)


def test_rejects_zoom_outside_baseline_and_linked_inputs(tmp_path):
    inputs, pins = _sources(tmp_path)
    source = inputs / (DAY + ".png")
    with pytest.raises(PackError, match="invalid-zoom"):
        raster.write_raster(source, tmp_path / "bad.mbtiles", {}, maximum=-1)
    moved = tmp_path / "original.png"
    source.rename(moved)
    source.symlink_to(moved)
    with pytest.raises(PackError, match="missing-or-linked-source"):
        build.build(inputs, pins, tmp_path / "bad-pack")


def test_every_tile_must_survive_insertion_and_decode_at_256_pixels(tmp_path):
    inputs, _ = _sources(tmp_path)
    output = tmp_path / "sample.mbtiles"
    raster.write_raster(inputs / (DAY + ".png"), output, {"name": DAY}, maximum=0)
    with closing(sqlite3.connect(output)) as db:
        metadata = dict(db.execute("SELECT name,value FROM metadata"))
        original = db.execute("SELECT tile_data FROM tiles").fetchone()[0]
        expected = {(0, 0, 0): hashlib.sha256(original).digest()}
        replacement = _png(Image.new("RGB", (256, 256), "red"))
        db.execute("UPDATE tiles SET tile_data=?", (replacement,))
        db.commit()
        with pytest.raises(PackError, match="tile-mismatch"):
            raster.verify_raster(output, metadata, expected)
        tiny = _png(Image.new("RGB", (1, 1)))
        db.execute("UPDATE tiles SET tile_data=?", (tiny,))
        db.commit()
        with pytest.raises(PackError, match="invalid-tile-size"):
            raster.verify_raster(output, metadata, {(0, 0, 0): hashlib.sha256(tiny).digest()})
        db.execute("UPDATE tiles SET tile_row=1")
        db.commit()
        with pytest.raises(PackError, match="unexpected-coordinate"):
            raster.verify_raster(output, metadata, expected)
        db.execute("DELETE FROM tiles")
        db.commit()
        with pytest.raises(PackError, match="missing-tile"):
            raster.verify_raster(output, metadata, expected)


def test_lines_labels_and_each_multipart_sibling_must_be_valid(tmp_path):
    source, output = tmp_path / "in.geojson", tmp_path / "out.geojson"
    data = _vector()
    lines, point = data["features"]
    for bad in (181, -181, True, None, float("inf"), float("nan")):
        lines["geometry"]["coordinates"][1][1][0] = bad
        source.write_text(json.dumps(data))
        with pytest.raises(PackError, match="invalid-geometry"):
            write_vector(source, output, {})
    lines["geometry"] = {"type": "LineString", "coordinates": [[-180, 90], [180, -90]]}
    source.write_text(json.dumps(data))
    write_vector(source, output, {})
    del point["type"]
    source.write_text(json.dumps(data))
    with pytest.raises(PackError, match="invalid-feature"):
        write_vector(source, output, {})
    point["type"] = "Feature"
    point["geometry"]["coordinates"] = [5, 91]
    source.write_text(json.dumps(data))
    with pytest.raises(PackError, match="invalid-label"):
        write_vector(source, output, {})


def test_requires_real_matching_offline_label_images(tmp_path):
    source, output = tmp_path / "in.geojson", tmp_path / "out.geojson"
    data = _vector()
    encoded = data["label_images"]["T"]
    for missing in ({}, {"other": encoded}, {"T": encoded, "extra": encoded}):
        source.write_text(json.dumps({**data, "label_images": missing}))
        with pytest.raises(PackError, match="missing-vector-resource"):
            write_vector(source, output, {})
    transparent = _png(Image.new("RGBA", (10, 10)))
    for invalid in (transparent, b"not-png"):
        data["label_images"] = {"T": base64.b64encode(invalid).decode()}
        source.write_text(json.dumps(data))
        with pytest.raises(PackError, match="invalid-label-image"):
            write_vector(source, output, {})


def test_pins_are_independent_flat_distinct_and_tied_to_a_projection(tmp_path):
    inputs, pins = _sources(tmp_path)
    original = json.loads(pins.read_text())
    records = original["sources"]
    for field, invalid, error in [
        ("url", "https://arcgisonline.com/world", "invalid-source-url"),
        ("url", "https://gibs.earthdata.nasa.gov/wmts/tile", "invalid-source-url"),
        ("projection", "mercator", "invalid-projection"),
        ("retrieved", "2026-02-30", "invalid-source-date"),
        ("url", "https://earthobservatory.nasa.gov/archive?key=fake", "invalid-source-url"),
        ("path", "../outside.png", "unsafe-source-name"),
        ("path", OUTPUTS[DAY].upper(), "unsafe-source-name"),
        ("path", records[NIGHT]["path"], "unsafe-source-name"),
        ("sha256", records[NIGHT]["sha256"], "duplicate-raster-source"),
    ]:
        changed = {**records, DAY: {**records[DAY], field: invalid}}
        pins.write_text(json.dumps({**original, "sources": changed}))
        with pytest.raises(PackError, match=error):
            build._sources(pins)
    pins.write_text(json.dumps({**original, "toolchain": {}}))
    with pytest.raises(PackError, match="toolchain-mismatch"):
        build._sources(pins)
    pins.write_text(json.dumps(original))
    (inputs / records[NIGHT]["path"]).write_bytes(b"replaced")
    with pytest.raises(PackError, match="source-mismatch"):
        build._copy_source(inputs, tmp_path, records[NIGHT])


def test_unknown_or_restricted_products_never_enter_the_baseline(tmp_path):
    path = tmp_path / "catalogue.json"
    for key, replacement in [
        ("bundling_allowed", False),
        ("enabled_on_ios", False),
        ("storage_policy", "online"),
        ("url", "https://server.arcgisonline.com/World/{z}/{x}/{y}"),
    ]:
        document = json.loads(CATALOGUE.read_text())
        layer = next(r for r in document["layers"] if r["id"] == DAY)
        layer[key] = replacement
        path.write_text(json.dumps(document))
        with pytest.raises(PackError, match="baseline"):
            build._rights(path)


def test_a_late_lock_failure_never_exposes_a_partial_pack(tmp_path, monkeypatch):
    inputs, pins = _sources(tmp_path)
    output = tmp_path / "new"
    previous = tmp_path / "previous"
    previous.write_bytes(b"retained")

    def late_failure(lock, catalogue, sources):
        (lock.parent / "unlisted.bin").write_bytes(b"unexpected")
        return check_lock(lock, catalogue, sources)

    monkeypatch.setattr(build, "check_lock", late_failure)
    with pytest.raises(PackError, match="unlisted-file"):
        build.build(inputs, pins, output)
    assert previous.read_bytes() == b"retained"
    assert not output.exists()
    assert not list(tmp_path.glob(".baseline-*"))


def test_download_estimate_excludes_copied_sources_and_lock(tmp_path):
    for name in OUTPUTS.values():
        (tmp_path / name).write_bytes(b"data")
    (tmp_path / "world.png").write_bytes(b"large" * 500)
    (tmp_path / LOCK).write_bytes(b"metadata")
    sizes = build.payload_size(tmp_path)
    assert sizes["asset_bytes"] == 12
    assert 12 < sizes["estimated_zip_bytes"] < 1000


def test_rejects_same_decoded_day_and_night_in_different_colour_modes(tmp_path):
    inputs, pins = _sources(tmp_path)
    document = json.loads(pins.read_text())
    gray = Image.linear_gradient("L").resize((512, 256))
    for key, image in [(DAY, gray), (NIGHT, gray.convert("RGB"))]:
        entry = document["sources"][key]
        data = _png(image)
        entry["sha256"] = hashlib.sha256(data).hexdigest()
        (inputs / entry["path"]).write_bytes(data)
    assert document["sources"][DAY]["sha256"] != document["sources"][NIGHT]["sha256"]
    pins.write_text(json.dumps(document))
    output = tmp_path / "bad-pack"
    with pytest.raises(PackError, match="duplicate-raster-content"):
        build.build(inputs, pins, output)
    assert not output.exists()
