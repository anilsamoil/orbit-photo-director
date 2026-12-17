"""Exercise offline pack and licence checks with synthetic six-file ZIPs."""

import hashlib
import json
import sqlite3
import stat
import zipfile
from contextlib import closing
from pathlib import Path

import pytest

from app.tiles import stage
from app.tiles.errors import PackError


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_zip(archive: Path, members, monkeypatch) -> None:
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for name, data in members:
            item = zipfile.ZipInfo(name)
            item.compress_type = zipfile.ZIP_DEFLATED
            mode = stat.S_IFLNK if data is None else stat.S_IFREG
            item.external_attr = (mode | 0o600) << 16
            bundle.writestr(item, b"outside" if data is None else data)
    monkeypatch.setattr(stage, "ARCHIVE_SHA256", sha(archive.read_bytes()))


@pytest.fixture
def pack(tmp_path, monkeypatch):
    base = tmp_path.resolve()
    lock = json.loads(stage.LOCK.read_bytes())
    pins = json.loads(stage.PINS.read_bytes())
    files, outputs = {}, {}
    for asset in lock["assets"]:
        source = asset["source_path"]
        files[source] = source.encode()
        asset["source_sha256"] = sha(files[source])
        pins["sources"][asset["id"]]["sha256"] = asset["source_sha256"]
        name = asset["path"]
        if asset["role"] == "raster":
            with closing(sqlite3.connect(base / name)) as db:
                db.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
                db.execute("INSERT INTO metadata VALUES ('license', ?)", [asset["license"]])
                db.commit()
            files[name] = (base / name).read_bytes()
        else:
            files[name] = b'{"type":"FeatureCollection","features":[]}'
        asset.update(bytes=len(files[name]), sha256=sha(files[name]))
        outputs[name] = files[name]
    lock["sizes"]["asset_bytes"] = sum(map(len, outputs.values()))
    for key, document in (("LOCK", lock), ("PINS", pins)):
        path = base / getattr(stage, key).name
        path.write_text(json.dumps(document))
        monkeypatch.setattr(stage, key, path)
        monkeypatch.setattr(stage, key + "_SHA256", sha(path.read_bytes()))
    archive = base / "verification.zip"
    write_zip(archive, files.items(), monkeypatch)
    return archive, base / "new pack", files, outputs


def test_stage_only_ships_outputs_and_checks_readback(pack):
    archive, output, _, expected = pack
    assert stage.main(["--archive", str(archive), "--output", str(output)]) == 0
    assert {f.name: f.read_bytes() for f in output.iterdir()} == expected
    assert stage.main(["--verify", "--output", str(output)]) == 0
    with pytest.raises(PackError, match="output-exists"):
        stage.stage(archive, output)
    stage.verify(output)


@pytest.mark.parametrize("change", ["archive", "lock", "pins"])
def test_mismatched_review_pins_fail_before_publication(pack, change):
    archive, output, _, _ = pack
    path = {"archive": archive, "lock": stage.LOCK, "pins": stage.PINS}[change]
    path.write_bytes(path.read_bytes() + b" ")
    with pytest.raises(PackError, match="digest"):
        stage.stage(archive, output)
    assert not output.exists()


@pytest.mark.parametrize("change", ["missing", "extra", "link", "escape", "duplicate"])
def test_only_the_six_regular_files_are_permitted(pack, change, monkeypatch):
    archive, output, files, _ = pack
    name = next(iter(files))
    members = list(files.items())
    if change == "missing":
        members.pop()
    if change == "extra":
        members.append(("pack.lock.json", b"replacement"))
    if change == "escape":
        members[0] = ("../outside", b"outside")
    if change == "link":
        members[0] = (name, None)
    if change == "duplicate":
        members[-1] = members[0]
        with pytest.warns(UserWarning, match="Duplicate name"):
            write_zip(archive, members, monkeypatch)
    else:
        write_zip(archive, members, monkeypatch)
    with pytest.raises(PackError, match="archive-members"):
        stage.stage(archive, output)
    assert not output.exists()
    assert not (output.parent / "outside").exists()


@pytest.mark.parametrize("change", ["source", "output", "catalogue", "pins"])
def test_lockcheck_verifies_sources_outputs_and_rights(pack, change, monkeypatch):
    archive, output, files, outputs = pack
    error = ""
    if change in ("source", "output"):
        path = (
            next(iter(outputs)) if change == "output" else next(iter(files.keys() - outputs.keys()))
        )
        files[path] += b"x"
        write_zip(archive, files.items(), monkeypatch)
        error = "source-mismatch" if change == "source" else "hash-mismatch"
    elif change == "catalogue":
        catalogue = output.parent / "catalogue.json"
        data = json.loads(stage.CATALOGUE.read_bytes())
        next(x for x in data["layers"] if x["id"] == "blue-marble-baseline")["enabled_on_ios"] = (
            False
        )
        catalogue.write_text(json.dumps(data))
        monkeypatch.setattr(stage, "CATALOGUE", catalogue)
        error = "catalogue-mismatch"
    else:
        pins = json.loads(stage.PINS.read_bytes())
        pins["sources"]["blue-marble-baseline"]["sha256"] = "f" * 64
        stage.PINS.write_text(json.dumps(pins))
        monkeypatch.setattr(stage, "PINS_SHA256", sha(stage.PINS.read_bytes()))
        error = "unpinned-source"
    with pytest.raises(PackError, match=error):
        stage.stage(archive, output)
    assert not output.exists()
    assert not list(output.parent.glob(".baseline-*"))


@pytest.mark.parametrize("damage", ["extra", "missing", "link", "changed"])
def test_readback_rejects_damage_and_unlisted_files(pack, damage):
    archive, output, _, outputs = pack
    stage.stage(archive, output)
    asset = output / next(iter(outputs))
    if damage == "extra":
        (output / "pack.lock.json").touch()
    elif damage == "changed":
        data = asset.read_bytes()
        asset.write_bytes(b"*" + data[1:])
    else:
        asset.unlink()
        if damage == "link":
            asset.symlink_to(output.parent / asset.name)
    assert stage.main(["--verify", "--output", str(output)]) == 1


def test_a_bad_lock_cannot_direct_extraction_outside_the_pack(pack, monkeypatch):
    archive, output, files, _ = pack
    lock = json.loads(stage.LOCK.read_bytes())
    original = lock["assets"][0]["source_path"]
    lock["assets"][0]["source_path"] = "../outside"
    stage.LOCK.write_text(json.dumps(lock))
    monkeypatch.setattr(stage, "LOCK_SHA256", sha(stage.LOCK.read_bytes()))
    files["../outside"] = files.pop(original)
    write_zip(archive, files.items(), monkeypatch)
    with pytest.raises(PackError, match="archive-members"):
        stage.stage(archive, output)
    assert not output.exists()


def test_checked_in_metadata_matches_the_stager():
    assert sha(stage.LOCK.read_bytes()) == stage.LOCK_SHA256
    assert sha(stage.PINS.read_bytes()) == stage.PINS_SHA256


def test_failure_while_moving_a_second_asset_cleans_the_first(pack, monkeypatch):
    archive, output, _, outputs = pack
    rename = Path.rename
    moved = []

    def interrupt(path, dest):
        if path.name in outputs:
            if moved:
                raise OSError("simulated disk failure")
            moved.append(dest)
        return rename(path, dest)

    monkeypatch.setattr(Path, "rename", interrupt)
    with pytest.raises(OSError, match="simulated disk failure"):
        stage.stage(archive, output)
    assert len(moved) == 1
    assert not moved[0].exists()
    assert not output.exists()
    assert not list(output.parent.glob(".baseline-*"))


def test_new_output_created_during_staging_is_preserved(pack, monkeypatch):
    archive, output, _, _ = pack
    verify = stage.verify

    def create_destination(ready):
        verify(ready)
        output.mkdir()

    monkeypatch.setattr(stage, "verify", create_destination)
    with pytest.raises(PackError, match="output-exists"):
        stage.stage(archive, output)
    assert list(output.iterdir()) == []
    assert not list(output.parent.glob(".baseline-*"))


def test_do_not_follow_archive_or_destination_links(pack):
    archive, output, _, _ = pack
    linked = output.parent / "linked.zip"
    linked.symlink_to(archive)
    with pytest.raises(PackError, match="missing-archive"):
        stage.stage(linked, output)
    output.symlink_to(output.parent / "absent")
    with pytest.raises(PackError, match="output-exists"):
        stage.stage(archive, output)
    assert output.is_symlink() and not output.exists()


def test_destination_claimed_at_publication_is_preserved(pack, monkeypatch):
    archive, output, _, _ = pack
    publish = stage._publish
    claimed = []

    def claim_then_publish(ready, destination):
        destination.mkdir()
        claimed.append(destination.stat().st_ino)
        publish(ready, destination)

    monkeypatch.setattr(stage, "_publish", claim_then_publish)
    with pytest.raises(PackError, match="output-exists"):
        stage.stage(archive, output)
    assert claimed == [output.stat().st_ino]
    assert list(output.iterdir()) == []
    assert not list(output.parent.glob(".baseline-*"))
