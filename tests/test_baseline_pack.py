"""Baseline pack: distinct rasters, attribution from the rights record, pinned bytes."""

import hashlib
import json
import math
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image

from app.tiles.build import (
    build_baseline,
    list_layer_xyz,
    main,
    read_layer_attribution,
    read_tile,
)
from app.tiles.errors import PackError
from app.tiles.fetch import Clock, SingleFetch, https_transport
from app.tiles.lockcheck import check_lock
from app.tiles.mbtiles import read_metadata, tiles_from_image

REPO = Path(__file__).resolve().parents[1]
BLUE_ATTRIBUTION = "FIXTURE-NOT-A-LICENCE blue-marble"
BLACK_ATTRIBUTION = "FIXTURE-NOT-A-LICENCE black-marble-2016"
EARTH_ATTRIBUTION = "FIXTURE-NOT-A-LICENCE natural-earth"
SENTINEL = "FIXTURE-NOT-A-LICENCE"


class FakeClock(Clock):
    def __init__(self) -> None:
        self.now = 10.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def _rgb(blob: bytes, x: int, y: int) -> tuple[int, int, int]:
    image = Image.open(BytesIO(blob))
    image.load()
    pixel = image.getpixel((x, y))
    return pixel[:3]


def _paint(quadrants: dict[tuple[int, int], tuple[int, int, int]]) -> bytes:
    image = Image.new("RGB", (512, 512))
    origins = {(0, 0): (0, 0), (1, 0): (256, 0), (0, 1): (0, 256), (1, 1): (256, 256)}
    for key, color in quadrants.items():
        image.paste(Image.new("RGB", (256, 256), color), origins[key])
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _write_png(path: Path, quadrants: dict[tuple[int, int], tuple[int, int, int]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(_paint(quadrants))


def _geojson() -> dict:
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {},
                "geometry": {"type": "LineString", "coordinates": [[0, 0], [1, 1]]},
            },
            {
                "type": "Feature",
                "properties": {"name": "Fixture Harbor"},
                "geometry": {"type": "Point", "coordinates": [0, 0]},
            },
        ],
    }


def _record(layer_id: str, kind: str, attribution: str, **extra: object) -> dict:
    record = {
        "id": layer_id,
        "url": "https://example.test/{z}/{y}/{x}.png"
        if kind == "raster"
        else "/natural-earth.geojson",
        "minzoom": 0,
        "maxzoom": 5 if kind == "raster" else None,
        "attribution": attribution,
        "storage_policy": "baseline",
        "license": SENTINEL,
        "terms_url": "https://example.test/terms",
        "retrieved": "2026-01-01",
        "bundling_allowed": True,
        "enabled_on_ios": True,
    }
    record.update(extra)
    return record


def _rights_files(
    directory: Path, layers: list[dict], sources: dict[str, str] | None = None
) -> tuple[Path, Path]:
    layers_path = directory / "tile-layers.json"
    sources_path = directory / "SOURCES.md"
    layers_path.write_text(json.dumps({"layers": layers}), encoding="utf-8")
    lines = ["# Fixture rights", ""]
    chosen = sources or {
        layer["id"]: layer["attribution"]
        for layer in layers
        if layer["id"]
        in {
            "blue-marble",
            "black-marble-2016",
            "natural-earth",
        }
    }
    for layer_id, attribution in chosen.items():
        lines.extend(
            [
                f"## {layer_id}",
                f"- Source: {SENTINEL} source",
                f"- Licence: {SENTINEL}",
                f"- Credit: {SENTINEL} credit",
                "- Retrieved: 2026-01-01",
                f"- Attribution: {attribution}",
                "",
            ]
        )
    sources_path.write_text("\n".join(lines), encoding="utf-8")
    return layers_path, sources_path


def _inputs(directory: Path, layers: list[dict] | None = None) -> dict:
    blue = directory / "blue.png"
    black = directory / "black.png"
    earth = directory / "earth.geojson"
    directory.mkdir(parents=True, exist_ok=True)
    _write_png(
        blue, {(0, 0): (255, 0, 0), (0, 1): (0, 0, 255), (1, 0): (0, 0, 0), (1, 1): (0, 0, 0)}
    )
    _write_png(
        black, {(0, 0): (0, 255, 0), (0, 1): (255, 255, 255), (1, 0): (1, 1, 1), (1, 1): (2, 2, 2)}
    )
    earth.write_text(json.dumps(_geojson()), encoding="utf-8")
    catalogue = layers or [
        _record("blue-marble", "raster", BLUE_ATTRIBUTION),
        _record("black-marble-2016", "raster", BLACK_ATTRIBUTION),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    rights, sources = _rights_files(directory, catalogue)
    return {
        "rights": rights,
        "sources": sources,
        "images": {"blue-marble": blue, "black-marble-2016": black},
        "vectors": {"natural-earth": earth},
    }


def _build(directory: Path, **overrides):
    kwargs = {
        "out": directory / "pack",
        "max_zoom": 1,
        "allow_fixture": True,
        **_inputs(directory),
    }
    kwargs.update(overrides)
    return build_baseline(**kwargs)


def test_pack_reads_distinct_tiles_and_rights_metadata(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    report = _build(tmp_path)
    blue = read_tile(out, "blue-marble", 1, 0, 0)
    black = read_tile(out, "black-marble-2016", 1, 0, 0)
    assert blue != black
    assert _rgb(blue, 10, 10) == (255, 0, 0)
    assert _rgb(black, 10, 10) == (0, 255, 0)
    assert _rgb(read_tile(out, "blue-marble", 1, 0, 1), 10, 10) == (0, 0, 255)
    assert Image.open(BytesIO(blue)).size == (256, 256)
    assert list_layer_xyz(out, "blue-marble") == list_layer_xyz(out, "black-marble-2016")
    assert set(list_layer_xyz(out, "blue-marble")) == {
        (0, 0, 0),
        (1, 0, 0),
        (1, 0, 1),
        (1, 1, 0),
        (1, 1, 1),
    }
    assert read_layer_attribution(out, "blue-marble") == BLUE_ATTRIBUTION
    assert read_layer_attribution(out, "black-marble-2016") == BLACK_ATTRIBUTION
    assert read_layer_attribution(out, "natural-earth") == EARTH_ATTRIBUTION
    blue_meta = read_metadata(out / "blue-marble.mbtiles")
    black_meta = read_metadata(out / "black-marble-2016.mbtiles")
    assert blue_meta["license"] == SENTINEL
    assert black_meta["license"] == SENTINEL
    assert blue_meta["terms_url"] == "https://example.test/terms"
    assert blue_meta["retrieved"] == "2026-01-01"
    assert blue_meta["format"] == "png"
    earth = json.loads((out / "natural-earth.geojson").read_text(encoding="utf-8"))
    assert earth["metadata"]["license"] == SENTINEL
    assert earth["metadata"]["attribution"] == EARTH_ATTRIBUTION
    assert any(
        feature["properties"].get("name") == "Fixture Harbor" for feature in earth["features"]
    )
    measured = sum(
        path.stat().st_size
        for path in (
            out / "blue-marble.mbtiles",
            out / "black-marble-2016.mbtiles",
            out / "natural-earth.geojson",
        )
    )
    assert report["measured_asset_bytes"] == measured
    assert report["counts_as_app_download"] is False
    assert report["design_estimate"] == {
        "assumed_payload_bytes_per_tile": 25_000,
        "rasters": 2,
        "tile_payload_bytes": 68_250_000,
        "tiles_per_raster": 1365,
    }
    assert json.loads((out / "fetch-log.json").read_text(encoding="utf-8")) == {"fetches": []}
    lock = json.loads((out / "pack.lock.json").read_text(encoding="utf-8"))
    for asset in lock["assets"]:
        blob = (out / asset["path"]).read_bytes()
        assert hashlib.sha256(blob).hexdigest() == asset["sha256"]
        assert len(blob) == asset["bytes"]
    assert check_lock(out / "pack.lock.json") == []


def test_default_zoom_asks_for_the_full_baseline_grid(tmp_path: Path) -> None:
    with pytest.raises(PackError) as caught:
        _build(tmp_path, max_zoom=5)
    assert caught.value.code == "source-size"
    assert caught.value.details["expected_side"] == 8192


def test_fixture_text_is_refused_on_a_normal_build(tmp_path: Path) -> None:
    with pytest.raises(PackError) as caught:
        _build(tmp_path, allow_fixture=False)
    assert caught.value.code == "fixture-refused"
    assert not (tmp_path / "pack").exists()


def test_esri_online_layer_is_not_a_pack_asset(tmp_path: Path) -> None:
    layers = [
        _record(
            "esri-world-imagery",
            "raster",
            "Esri, Vantor, Earthstar Geographics, and the GIS User Community",
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
            storage_policy="online",
            bundling_allowed=False,
        ),
        _record("blue-marble", "raster", BLUE_ATTRIBUTION),
        _record("black-marble-2016", "raster", BLACK_ATTRIBUTION),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    report = _build(tmp_path, **_inputs(tmp_path / "in", layers))
    assert "esri-world-imagery" not in report["bundled"]
    assert "esri-world-imagery.mbtiles" not in {path.name for path in (tmp_path / "pack").iterdir()}


def test_a_false_bundling_flag_leaves_the_layer_out(tmp_path: Path) -> None:
    layers = [
        _record("other-basemap", "raster", f"{SENTINEL} other", bundling_allowed=False),
        _record("blue-marble", "raster", BLUE_ATTRIBUTION),
        _record("black-marble-2016", "raster", BLACK_ATTRIBUTION),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    report = _build(tmp_path, **_inputs(tmp_path / "in", layers))
    assert report["left_out"] == ["other-basemap"]
    assert "other-basemap.mbtiles" not in {path.name for path in (tmp_path / "pack").iterdir()}


def test_clearing_the_bundling_flag_drops_that_raster(tmp_path: Path) -> None:
    inputs = _inputs(tmp_path)
    document = json.loads(inputs["rights"].read_text(encoding="utf-8"))
    document["layers"][0]["bundling_allowed"] = False
    inputs["rights"].write_text(json.dumps(document), encoding="utf-8")
    report = build_baseline(out=tmp_path / "pack", max_zoom=1, allow_fixture=True, **inputs)
    assert report["bundled"] == ["black-marble-2016", "natural-earth"]


def test_wmts_template_is_not_expanded_into_tile_requests(tmp_path: Path) -> None:
    layers = [
        _record(
            "blue-marble",
            "raster",
            BLUE_ATTRIBUTION,
            upstream="https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg",
        ),
        _record("black-marble-2016", "raster", BLACK_ATTRIBUTION),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    inputs = _inputs(tmp_path, layers)
    del inputs["images"]["blue-marble"]
    calls: list[str] = []
    with pytest.raises(PackError) as caught:
        build_baseline(
            out=tmp_path / "pack",
            max_zoom=1,
            allow_fixture=True,
            transport=lambda url: calls.append(url) or b"",
            **inputs,
        )
    assert caught.value.code == "per-tile-fetch-refused"
    assert calls == []


def test_each_raster_source_is_fetched_once_and_throttled(tmp_path: Path) -> None:
    blue_url = "https://example.test/blue.png"
    black_url = "https://example.test/black.png"
    layers = [
        _record("blue-marble", "raster", BLUE_ATTRIBUTION, bulk_url=blue_url),
        _record("black-marble-2016", "raster", BLACK_ATTRIBUTION, bulk_url=black_url),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    inputs = _inputs(tmp_path, layers)
    bodies = {
        blue_url: inputs["images"]["blue-marble"].read_bytes(),
        black_url: inputs["images"]["black-marble-2016"].read_bytes(),
    }
    del inputs["images"]
    calls: list[str] = []

    def transport(url: str) -> bytes:
        calls.append(url)
        return bodies[url]

    clock = FakeClock()
    out = tmp_path / "pack"
    build_baseline(
        out=out,
        max_zoom=1,
        allow_fixture=True,
        transport=transport,
        clock=clock,
        min_gap_s=1.0,
        **inputs,
    )
    assert calls == [blue_url, black_url]
    assert clock.sleeps == [1.0]
    log = json.loads((out / "fetch-log.json").read_text(encoding="utf-8"))
    assert [item["url"] for item in log["fetches"]] == calls
    assert log["fetches"][1]["monotonic_s"] - log["fetches"][0]["monotonic_s"] >= 1
    assert _rgb(read_tile(out, "blue-marble", 1, 0, 0), 10, 10) == (255, 0, 0)
    assert _rgb(read_tile(out, "black-marble-2016", 1, 0, 0), 10, 10) == (0, 255, 0)


def test_bulk_fetch_rejects_a_non_https_url() -> None:
    with pytest.raises(PackError) as caught:
        https_transport("http://example.test/blue.png")
    assert caught.value.code == "fetch-scheme"


def test_a_second_fetch_for_one_layer_does_not_repeat_the_get() -> None:
    calls: list[str] = []

    def transport(url: str) -> bytes:
        calls.append(url)
        return b"once"

    fetcher = SingleFetch(transport, FakeClock(), 1)
    fetcher.fetch("blue-marble", "https://example.test/blue.png")
    with pytest.raises(PackError) as caught:
        fetcher.fetch("blue-marble", "https://example.test/blue.png")
    assert caught.value.code == "duplicate-fetch"
    assert calls == ["https://example.test/blue.png"]


def test_local_image_skips_the_bulk_fetch(tmp_path: Path) -> None:
    layers = [
        _record(
            "blue-marble", "raster", BLUE_ATTRIBUTION, bulk_url="https://example.test/blue.png"
        ),
        _record(
            "black-marble-2016",
            "raster",
            BLACK_ATTRIBUTION,
            bulk_url="https://example.test/black.png",
        ),
        _record("natural-earth", "vector", EARTH_ATTRIBUTION),
    ]
    calls: list[str] = []
    _build(
        tmp_path, **_inputs(tmp_path / "in", layers), transport=lambda url: calls.append(url) or b""
    )
    assert calls == []


def test_rebuild_is_byte_identical_and_replaces_a_partial_database(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    first = {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in out.iterdir()
        if path.is_file()
    }
    (out / "blue-marble.mbtiles").write_bytes(b"partial")
    (out / "blue-marble.mbtiles.partial").write_bytes(b"stale")
    _build(tmp_path)
    second = {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in out.iterdir()
        if path.is_file()
    }
    assert first == second
    assert not (out / "blue-marble.mbtiles.partial").exists()
    assert _rgb(read_tile(out, "blue-marble", 1, 0, 0), 10, 10) == (255, 0, 0)


def test_remote_feature_and_lines_without_labels_are_refused(tmp_path: Path) -> None:
    inputs = _inputs(tmp_path)
    remote = _geojson()
    remote["features"][1]["properties"]["sprite"] = "https://example.test/icon.png"
    inputs["vectors"]["natural-earth"].write_text(json.dumps(remote), encoding="utf-8")
    with pytest.raises(PackError) as caught:
        build_baseline(out=tmp_path / "pack", max_zoom=1, allow_fixture=True, **inputs)
    assert caught.value.code == "vector-remote"
    lines_only = _geojson()
    lines_only["features"] = lines_only["features"][:1]
    inputs["vectors"]["natural-earth"].write_text(json.dumps(lines_only), encoding="utf-8")
    with pytest.raises(PackError) as caught:
        build_baseline(out=tmp_path / "pack", max_zoom=1, allow_fixture=True, **inputs)
    assert caught.value.code == "vector-incomplete"


def test_zoom_above_the_baseline_is_refused(tmp_path: Path) -> None:
    with pytest.raises(PackError) as caught:
        _build(tmp_path, max_zoom=6)
    assert caught.value.code == "zoom-out-of-baseline"


def test_committed_lock_matches_the_rights_catalogue() -> None:
    catalogue = REPO / "frontend/src/host/tile-layers.json"
    lock = json.loads((REPO / "app/tiles/pack.lock.json").read_text(encoding="utf-8"))
    assert lock["status"] == "dormant"
    assert lock["assets"] == []
    assert check_lock(REPO / "app/tiles/pack.lock.json", catalogue) == []


def test_lock_rejects_a_missing_output_and_a_bad_source(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    lock_path = out / "pack.lock.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    (out / lock["assets"][0]["path"]).unlink()
    assert check_lock(lock_path) == ["missing-file"]
    _build(tmp_path)
    source = out / lock["assets"][0]["source_path"]
    blob = bytearray(source.read_bytes())
    blob[-1] ^= 0x01
    source.write_bytes(blob)
    assert "source-mismatch" in check_lock(out / "pack.lock.json")


def test_lock_rejects_nested_and_alternate_extension_files(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    nested = out / "nested"
    nested.mkdir()
    (nested / "himawari.mbtiles").write_bytes(b"extra")
    (out / "himawari.png").write_bytes(b"png")
    assert "unlisted-file" in check_lock(out / "pack.lock.json")


def test_lock_rejects_a_role_mismatch_and_an_unsafe_path(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    lock_path = out / "pack.lock.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    lock["assets"][0]["role"] = "vector"
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    assert "role-mismatch" in check_lock(lock_path)
    lock["assets"][0]["role"] = "raster"
    lock["assets"][0]["path"] = "../blue-marble.mbtiles"
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    assert "unsafe-path" in check_lock(lock_path)
    lock["assets"][0]["path"] = "/tmp/blue-marble.mbtiles"
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    assert "unsafe-path" in check_lock(lock_path)


def test_lock_check_catches_a_bad_pin(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    lock_path = out / "pack.lock.json"
    asset = out / "blue-marble.mbtiles"
    blob = bytearray(asset.read_bytes())
    blob[-1] ^= 0x01
    asset.write_bytes(blob)
    assert check_lock(lock_path) == ["hash-mismatch"]
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    lock["assets"][0]["sha256"] = None
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    assert check_lock(lock_path) == ["unset-hash"]
    (out / "gibs-himawari-ir.mbtiles").write_bytes(b"not-a-pack")
    lock["assets"][0]["sha256"] = "a" * 64
    lock["assets"][0]["source_sha256"] = "b" * 64
    lock["assets"][0]["bytes"] = 1
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    assert "unlisted-file" in check_lock(lock_path)


def test_wrong_licence_under_an_approved_id(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    lock_path = out / "pack.lock.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    lock["assets"][0]["license"] = "not-the-catalogue-licence"
    lock_path.write_text(json.dumps(lock), encoding="utf-8")
    catalogue = tmp_path / "tile-layers.json"
    assert "licence-mismatch" in check_lock(lock_path, catalogue)


def test_equirectangular_latitude_lands_on_the_mercator_row(tmp_path: Path) -> None:
    image = Image.new("RGB", (360, 180), (0, 0, 40))
    for x in range(360):
        image.putpixel((x, 45), (255, 0, 0))
    tiles = {
        (zoom, x, row): blob
        for zoom, x, row, blob in tiles_from_image(image, 2, 2)
    }
    lat = 45.0
    y_fraction = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2
    global_y = int(y_fraction * (256 * 4))
    tile_y = global_y // 256
    pixel_y = global_y % 256
    tms = (1 << 2) - 1 - tile_y
    assert _rgb(tiles[(2, 0, tms)], 10, pixel_y) == (255, 0, 0)
    assert _rgb(tiles[(2, 0, tile_y)], 10, pixel_y) != (255, 0, 0)


def test_paired_tms_row_flip(tmp_path: Path) -> None:
    out = tmp_path / "pack"
    _build(tmp_path)
    north = read_tile(out, "blue-marble", 1, 0, 0)
    south = read_tile(out, "blue-marble", 1, 0, 1)
    assert north != south


def test_cli_builds_the_default_pack(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.chdir(REPO)
    out = tmp_path / "out"
    assert main(["--out", str(out), "--max-zoom", "1"]) == 0
    assert capsys.readouterr().err == ""
    lock = json.loads((out / "pack.lock.json").read_text(encoding="utf-8"))
    assert [asset["id"] for asset in lock["assets"]] == [
        "blue-marble-baseline",
        "black-marble-2016-baseline",
        "natural-earth-lines-labels",
    ]
    for asset in lock["assets"]:
        assert asset["sha256"]
        assert asset["source_sha256"]
        blob = (out / asset["path"]).read_bytes()
        assert hashlib.sha256(blob).hexdigest() == asset["sha256"]
