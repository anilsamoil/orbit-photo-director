"""Rights-record rules. Decisions come from tile-layers.json flags."""

import json
from dataclasses import replace
from pathlib import Path

import pytest

from app.tiles.rights import (
    baseline_members,
    ios_request_allowed,
    load_catalogue,
    may_bundle,
    may_persist,
    may_prefetch,
    session_only,
)

ROOT = Path(__file__).resolve().parents[1]
CATALOGUE = ROOT / "frontend/src/host/tile-layers.json"
SOURCES = ROOT / "app/tiles/SOURCES.md"


def _by_id():
    return {layer.id: layer for layer in load_catalogue(CATALOGUE)}


def test_esri_is_live_only() -> None:
    layers = _by_id()
    for layer_id in ("esri-dark-gray", "esri-world-imagery", "esri-reference-labels"):
        layer = layers[layer_id]
        assert may_bundle(layer) is False
        assert may_prefetch(layer) is False
        assert may_persist(layer) is False
        assert layer.storage_policy == "online"
    credit = layers["esri-world-imagery"].attribution
    assert "Esri, Vantor, Earthstar Geographics, and the GIS User Community" in credit
    assert "Maxar" not in credit
    assert "GeoEye" not in credit


def test_ios_disables_himawari_realearth_and_hls() -> None:
    layers = _by_id()
    assert layers["gibs-himawari-ir"].enabled_on_ios is False
    assert layers["realearth-meteosat-ir"].enabled_on_ios is False
    assert layers["nasa-hls-detail-candidate"].enabled_on_ios is False
    sources = SOURCES.read_text(encoding="utf-8")
    for url in (
        "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/Himawari_AHI_Band13_Clean_Infrared/default/t/{z}/{y}/{x}.png",
        "https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh&x=1&y=2&z=3&_v=t",
        "https://himawari8-dl.nict.go.jp/himawari8/img/D531106",
        "https://view.eumetsat.int/geoserver/wms?layers=msg_fes:ir108",
        "https://nominatim.openstreetmap.org/search?q=Paris",
        "https://celestrak.org/NORAD/elements/gp.php",
        "https://live.ariss.org/iss.txt",
        "https://api.wheretheiss.at/v1/satellites/25544/tles",
    ):
        assert ios_request_allowed(url, list(layers.values()), sources) is False
    goes = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/t/0/0/0.png"
    assert ios_request_allowed(goes, list(layers.values()), sources) is True


def test_baseline_credits_bundle_and_goes_stays_session() -> None:
    layers = _by_id()
    bundled = [layer.id for layer in baseline_members(list(layers.values()))]
    assert bundled == [
        "blue-marble-baseline",
        "black-marble-2016-baseline",
        "natural-earth-lines-labels",
    ]
    blue = layers["blue-marble-baseline"]
    black = layers["black-marble-2016-baseline"]
    earth = layers["natural-earth-lines-labels"]
    assert "Blue Marble Next Generation courtesy of NASA" in blue.attribution
    assert "VIIRS Black Marble" in black.attribution
    assert "Natural Earth" in earth.attribution
    for layer_id in ("gibs-goes-east-ir", "gibs-goes-west-ir"):
        layer = layers[layer_id]
        assert may_bundle(layer) is False
        assert may_persist(layer) is False
        assert session_only(layer) is True


def test_flipping_a_flag_changes_the_decision(tmp_path: Path) -> None:
    document = json.loads(CATALOGUE.read_text(encoding="utf-8"))
    for layer in document["layers"]:
        if layer["id"] == "esri-world-imagery":
            layer["bundling_allowed"] = True
    path = tmp_path / "tile-layers.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    layers = load_catalogue(path)
    imagery = next(layer for layer in layers if layer.id == "esri-world-imagery")
    assert may_bundle(imagery) is True
    assert may_prefetch(imagery) is False
    assert "esri-world-imagery" not in [layer.id for layer in baseline_members(layers)]


@pytest.mark.parametrize("satellite", ["Met11", "Met8"])
def test_realearth_browser_frames_and_probes_need_their_own_rights(satellite: str) -> None:
    templates = CATALOGUE.with_name("browser-tile-templates.json")
    rows = json.loads(templates.read_text(encoding="utf-8"))["layers"]
    image = next(row["upstream"] for row in rows if row["id"] == "realearth-geo-ir")
    product = f"{satellite}-SEVIRI-FD-BAND09-enh"
    stamped = image.format(product=product, stamp="20261201_120000", x=1, y=2, z=4)
    latest = f"https://realearth.ssec.wisc.edu/api/latest?products={product}&opdProbe=1"
    sources = SOURCES.read_text(encoding="utf-8")
    layers = _by_id()
    legacy = layers["realearth-meteosat-ir"]
    for row in (legacy, replace(legacy, enabled_on_ios=True)):
        layers[row.id] = row
        frame_allowed = ios_request_allowed(stamped, list(layers.values()), sources)
        probe_allowed = ios_request_allowed(latest, list(layers.values()), sources)
        assert frame_allowed is False
        assert probe_allowed is False


def test_realearth_legacy_template_needs_a_matching_enabled_row() -> None:
    row = _by_id()["realearth-meteosat-ir"]
    assert row.url
    legacy = row.url.format(x=1, y=2, z=4, time="2026-12-01T12:00:00Z")
    sources = SOURCES.read_text(encoding="utf-8")
    assert ios_request_allowed(legacy, [row], sources) is False
    assert ios_request_allowed(legacy, [], sources) is False
    enabled = ios_request_allowed(legacy, [replace(row, enabled_on_ios=True)], sources)
    assert enabled is True
