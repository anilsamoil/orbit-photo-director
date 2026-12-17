"""Verify the reviewed baseline metadata even without the external rasters."""

import hashlib
import json
from pathlib import Path

from app.tiles.lockcheck import check_lock

ROOT = Path(__file__).resolve().parents[1]
TILES = ROOT / "app/tiles"


def test_retained_pack_is_pinned_to_reviewed_inputs(tmp_path: Path) -> None:
    lock = tmp_path / "pack.lock.json"
    lock.write_bytes((TILES / lock.name).read_bytes())
    pins = TILES / "pack.pins.json"
    assert hashlib.sha256(lock.read_bytes()).hexdigest() == (
        "97db122ff933282233f76d35545f7772335635420175ff25be60ed6712b4361d"
    )
    assert hashlib.sha256(pins.read_bytes()).hexdigest() == (
        "1f895efb7379710ea42bf8da59f0dd94d5ee7b103f953056455fb052786eef59"
    )
    catalogue = ROOT / "frontend/src/host/tile-layers.json"
    records = json.loads(lock.read_bytes())
    assert records["sizes"]["asset_bytes"] == sum(x["bytes"] for x in records["assets"])
    assert records["toolchain"] == json.loads(pins.read_bytes())["toolchain"]
    grid = json.loads((TILES / "grid.pins.json").read_bytes())
    for layer in records["assets"]:
        if layer["role"] == "raster":
            cells = grid["sources"][layer["id"]]
            assert len(cells) == 8
            assert {(cell["column"], cell["row"]) for cell in cells} == {
                (x, y) for x in range(4) for y in range(2)
            }
            assert all(cell["retrieved"] == layer["source_retrieved"] for cell in cells)
    reviewed = json.loads(pins.read_bytes())["sources"]
    for layer in records["assets"]:
        source = reviewed[layer["id"]]
        assert source["sha256"] == layer["source_sha256"]
        assert source["path"] == layer["source_path"]
        assert source["retrieved"] == layer["source_retrieved"]
        assert source["url"] == layer["source"]
    assert check_lock(lock, catalogue, pins) == ["missing-file"] * 3
