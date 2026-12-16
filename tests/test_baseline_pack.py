"""Lockcheck reject cases. Fixtures only. The pack builder is W-40(b)."""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

from app.tiles.lockcheck import check_lock

SENTINEL = "FIXTURE-NOT-A-LICENCE"


def _sha(blob: bytes) -> str:
    return hashlib.sha256(blob).hexdigest()


def _document(output: bytes, source: bytes, **overrides: object) -> dict:
    asset = {
        "bytes": len(output),
        "id": "blue-marble",
        "license": SENTINEL,
        "path": "blue-marble.mbtiles",
        "role": "raster",
        "sha256": _sha(output),
        "source_path": "blue-marble.source",
        "source_sha256": _sha(source),
    }
    asset.update(overrides)
    return {
        "assets": [asset],
        "grid": "xyz",
        "pack": "baseline",
        "row_order": "tms",
        "schema": 1,
        "source_pins": {asset["id"]: asset["source_sha256"]},
        "tile_px": 256,
        "zoom": {"max": 5, "min": 0},
    }


def _pins_for(lock_path: Path) -> Path:
    return lock_path.parent.parent / f"{lock_path.parent.name}.pins.json"


def _write_pins(lock_path: Path, document: dict) -> Path:
    sources = {
        asset["id"]: {"path": asset["source_path"], "sha256": asset["source_sha256"]}
        for asset in document["assets"]
    }
    path = _pins_for(lock_path)
    path.write_text(json.dumps({"sources": sources}), encoding="utf-8")
    return path


def _check(lock_path: Path, catalogue: Path | None = None, pins: Path | None = None) -> list[str]:
    return check_lock(lock_path, catalogue, pins if pins is not None else _pins_for(lock_path))


def _write(out: Path, document: dict, output: bytes, source: bytes) -> Path:
    out.mkdir(parents=True, exist_ok=True)
    path = document["assets"][0]["path"]
    source_path = document["assets"][0]["source_path"]
    if isinstance(path, str) and not path.startswith("/") and ".." not in Path(path).parts:
        (out / path).write_bytes(output)
    if isinstance(source_path, str) and not source_path.startswith("/") and ".." not in Path(source_path).parts:
        (out / source_path).write_bytes(source)
    lock_path = out / "pack.lock.json"
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    _write_pins(lock_path, document)
    return lock_path


def _catalogue(directory: Path, license_text: str = SENTINEL) -> Path:
    path = directory / "tile-layers.json"
    path.write_text(
        json.dumps(
            {
                "layers": [
                    {
                        "id": "blue-marble",
                        "url": "https://example.test/{z}/{y}/{x}.png",
                        "minzoom": 0,
                        "maxzoom": 5,
                        "attribution": SENTINEL,
                        "storage_policy": "baseline",
                        "license": license_text,
                        "terms_url": "https://example.test/terms",
                        "retrieved": "2026-01-01",
                        "bundling_allowed": True,
                        "enabled_on_ios": True,
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return path


def _sqlite_license(path: Path, license_text: str) -> None:
    connection = sqlite3.connect(path)
    connection.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    connection.execute("INSERT INTO metadata (name, value) VALUES ('license', ?)", (license_text,))
    connection.commit()
    connection.close()


def test_a_fixture_lock_passes(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    out = tmp_path / "pack"
    lock_path = _write(out, _document(output, source), output, source)
    assert _check(lock_path) == []


def test_lock_rejects_a_missing_output_and_a_bad_source(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    out = tmp_path / "pack"
    lock_path = _write(out, _document(output, source), output, source)
    (out / "blue-marble.mbtiles").unlink()
    assert _check(lock_path) == ["missing-file"]
    (out / "blue-marble.mbtiles").write_bytes(output)
    blob = bytearray(source)
    blob[-1] ^= 0x01
    (out / "blue-marble.source").write_bytes(blob)
    assert "source-mismatch" in _check(lock_path)


def test_lock_rejects_nested_and_alternate_extension_files(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    out = tmp_path / "pack"
    lock_path = _write(out, _document(output, source), output, source)
    nested = out / "nested"
    nested.mkdir()
    (nested / "himawari.mbtiles").write_bytes(b"extra")
    (out / "himawari.png").write_bytes(b"png")
    assert "unlisted-file" in _check(lock_path)


def test_lock_rejects_a_role_mismatch_and_an_unsafe_path(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    out = tmp_path / "pack"
    document = _document(output, source, role="vector")
    lock_path = _write(out, document, output, source)
    assert "role-mismatch" in _check(lock_path)
    document["assets"][0]["role"] = "raster"
    document["assets"][0]["path"] = "../blue-marble.mbtiles"
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert "unsafe-path" in _check(lock_path)
    document["assets"][0]["path"] = "/tmp/blue-marble.mbtiles"
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert "unsafe-path" in _check(lock_path)


def test_lock_check_catches_a_bad_pin(tmp_path: Path) -> None:
    output = bytearray(b"tile-bytes")
    source = b"source-bytes"
    out = tmp_path / "pack"
    document = _document(bytes(output), source)
    lock_path = _write(out, document, bytes(output), source)
    output[-1] ^= 0x01
    (out / "blue-marble.mbtiles").write_bytes(output)
    assert _check(lock_path) == ["hash-mismatch"]
    document["assets"][0]["sha256"] = None
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert _check(lock_path) == ["unset-hash"]
    (out / "gibs-himawari-ir.mbtiles").write_bytes(b"not-a-pack")
    document["assets"][0]["sha256"] = "a" * 64
    document["assets"][0]["source_sha256"] = "b" * 64
    document["assets"][0]["bytes"] = 1
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert "unlisted-file" in _check(lock_path)


def test_wrong_licence_under_an_approved_id(tmp_path: Path) -> None:
    output = b"placeholder"
    source = b"source-bytes"
    out = tmp_path / "pack"
    document = _document(output, source)
    lock_path = _write(out, document, output, source)
    tile = out / "blue-marble.mbtiles"
    tile.unlink()
    _sqlite_license(tile, SENTINEL)
    fresh = tile.read_bytes()
    document["assets"][0]["bytes"] = len(fresh)
    document["assets"][0]["sha256"] = _sha(fresh)
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    catalogue = _catalogue(tmp_path)
    assert _check(lock_path, catalogue) == []
    document["assets"][0]["license"] = "not-the-catalogue-licence"
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert "licence-mismatch" in _check(lock_path, catalogue)


def test_lock_binds_the_id_and_rejects_unapproved_payloads(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    out = tmp_path / "pack"
    document = _document(output, source, path="blue-marble.geojson", role="vector")
    lock_path = _write(out, document, output, source)
    (out / "blue-marble.geojson").write_bytes(output)
    catalogue = _catalogue(tmp_path)
    assert "canonical-path" in _check(lock_path, catalogue)
    upper = out / "blue-marble.MBTILES"
    _sqlite_license(upper, "wrong-licence")
    fresh = upper.read_bytes()
    document["assets"][0]["path"] = "blue-marble.MBTILES"
    document["assets"][0]["role"] = "raster"
    document["assets"][0]["bytes"] = len(fresh)
    document["assets"][0]["sha256"] = _sha(fresh)
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert "licence-mismatch" in _check(lock_path, catalogue)
    same = _document(output, output, source_path="blue-marble.mbtiles")
    same["source_pins"] = {"blue-marble": _sha(output)}
    same_path = _write(tmp_path / "same", same, output, output)
    assert "source-is-output" in _check(same_path)
    (out / "notes.json").write_bytes(b"{}")
    assert "unlisted-file" in _check(lock_path)
    link = out / "linked.mbtiles"
    link.symlink_to(out / "blue-marble.mbtiles")
    assert "symlink" in _check(lock_path)


def test_lock_pins_are_independent_of_the_lock(tmp_path: Path) -> None:
    output = b"tile-bytes"
    source = b"source-bytes"
    other = b"other-output"
    out = tmp_path / "pack"
    document = _document(output, source)
    lock_path = _write(out, document, output, source)
    pins = json.loads(_pins_for(lock_path).read_text(encoding="utf-8"))
    pins["sources"]["blue-marble"]["sha256"] = "c" * 64
    disagreed = tmp_path / "disagreed.pins.json"
    disagreed.write_text(json.dumps(pins), encoding="utf-8")
    assert "unpinned-source" in _check(lock_path, pins=disagreed)
    second = _document(other, source, id="black-marble", path="black-marble.mbtiles")
    second["assets"][0]["source_path"] = "blue-marble.mbtiles"
    second["assets"][0]["source_sha256"] = _sha(output)
    combined = _document(output, source)
    combined["assets"].append(second["assets"][0])
    combined["source_pins"]["black-marble"] = _sha(output)
    overlap = tmp_path / "overlap"
    overlap_lock = _write(overlap, combined, output, source)
    (overlap / "black-marble.mbtiles").write_bytes(other)
    assert "source-is-output" in _check(overlap_lock)
    linked_lock = tmp_path / "linked-lock.json"
    linked_lock.symlink_to(lock_path)
    assert _check(linked_lock) == ["symlink"]
    declared = out / "blue-marble.mbtiles"
    declared.unlink()
    declared.symlink_to(out / "blue-marble.source")
    assert "symlink" in _check(lock_path)
    assert "hash-mismatch" not in _check(lock_path)


def test_cli_keeps_independent_pins_and_rejects_a_symlinked_ancestor(tmp_path: Path) -> None:
    source = b"reviewed-source-bytes"
    authored = {
        "sources": {
            "blue-marble": {"path": "blue-marble.source", "sha256": hashlib.sha256(source).hexdigest()},
        },
    }
    pins_path = tmp_path / "reviewed-pins.json"
    pins_text = json.dumps(authored)
    pins_path.write_text(pins_text, encoding="utf-8")
    out = tmp_path / "pack"
    out.mkdir()
    tile = out / "blue-marble.mbtiles"
    _sqlite_license(tile, SENTINEL)
    output = tile.read_bytes()
    (out / "blue-marble.source").write_bytes(source)
    document = _document(output, source)
    lock_path = out / "pack.lock.json"
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    catalogue = _catalogue(tmp_path)
    command = [
        sys.executable,
        "-m",
        "app.tiles.lockcheck",
        "--lock",
        str(lock_path),
        "--pins",
        str(pins_path),
        "--catalogue",
        str(catalogue),
    ]
    clean = subprocess.run(command, check=False, capture_output=True, text=True)  # noqa: S603
    assert clean.returncode == 0
    assert clean.stderr == ""
    assert pins_path.read_text(encoding="utf-8") == pins_text
    (out / "blue-marble.source").write_bytes(b"changed-source-bytes")
    assert pins_path.read_text(encoding="utf-8") == pins_text
    drifted = subprocess.run(command, check=False, capture_output=True, text=True)  # noqa: S603
    assert drifted.returncode == 1
    assert "source-mismatch" in drifted.stderr
    real = tmp_path / "real-pack"
    real.mkdir()
    (real / "pack.lock.json").write_text("not-json", encoding="utf-8")
    linked = tmp_path / "linked-pack"
    linked.symlink_to(real, target_is_directory=True)
    ancestor = subprocess.run(  # noqa: S603
        [sys.executable, "-m", "app.tiles.lockcheck", "--lock", str(linked / "pack.lock.json"), "--pins", str(pins_path), "--catalogue", str(catalogue)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert ancestor.returncode == 1
    assert ancestor.stderr.strip() == "symlink"
    missing_pins = subprocess.run(  # noqa: S603
        [sys.executable, "-m", "app.tiles.lockcheck", "--lock", str(lock_path), "--catalogue", str(catalogue)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert missing_pins.returncode == 1
    assert missing_pins.stderr.strip() == "unpinned-source"
    (out / "blue-marble.source").write_bytes(source)
    document["assets"][0]["source_sha256"] = hashlib.sha256(b"other-source").hexdigest()
    (out / "blue-marble.source").write_bytes(b"other-source")
    lock_path.write_text(json.dumps(document), encoding="utf-8")
    assert pins_path.read_text(encoding="utf-8") == pins_text
    moved = subprocess.run(command, check=False, capture_output=True, text=True)  # noqa: S603
    assert moved.returncode == 1
    assert "unpinned-source" in moved.stderr or "source-mismatch" in moved.stderr
    deep_real = tmp_path / "deep-real"
    (deep_real / "inner").mkdir(parents=True)
    (deep_real / "inner" / "pack.lock.json").write_text("not-json", encoding="utf-8")
    nest = tmp_path / "nest"
    nest.mkdir()
    deep_link = nest / "child"
    deep_link.symlink_to(deep_real, target_is_directory=True)
    deep = subprocess.run(  # noqa: S603
        [sys.executable, "-m", "app.tiles.lockcheck", "--lock", str(deep_link / "inner" / "pack.lock.json"), "--pins", str(pins_path), "--catalogue", str(catalogue)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert deep.returncode == 1
    assert deep.stderr.strip() == "symlink"


def test_pins_must_resolve_outside_the_pack_and_not_alias_the_lock(tmp_path: Path) -> None:
    pack = tmp_path / "pack"
    pack.mkdir()
    lock = pack / "pack.lock.json"
    lock.write_text("{}", encoding="utf-8")
    inside = pack / "reviewed.pins.json"
    inside.write_text('{"sources":{}}', encoding="utf-8")
    assert check_lock(lock, pins_path=inside) == ["unpinned-source"]
    alias = tmp_path / "lock-alias.json"
    alias.symlink_to(lock)
    assert check_lock(lock, pins_path=alias) == ["unpinned-source"]
    hard = tmp_path / "lock-hard.json"
    os.link(lock, hard)
    assert check_lock(lock, pins_path=hard) == ["unpinned-source"]


def test_a_symlinked_catalogue_ancestor_is_rejected(tmp_path: Path) -> None:
    real = tmp_path / "catalogue-real"
    real.mkdir()
    (real / "tile-layers.json").write_text("{}", encoding="utf-8")
    linked = tmp_path / "catalogue-link"
    linked.symlink_to(real, target_is_directory=True)
    pack = tmp_path / "pack"
    pack.mkdir()
    lock = pack / "pack.lock.json"
    lock.write_text("{}", encoding="utf-8")
    pins = tmp_path / "outside.pins.json"
    pins.write_text('{"sources":{}}', encoding="utf-8")
    assert check_lock(lock, linked / "tile-layers.json", pins) == ["symlink"]
