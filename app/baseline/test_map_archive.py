"""Check the optional App map with the synthetic six-member verification ZIP."""

import json
import plistlib
from pathlib import Path

import pytest

from app.baseline import prepare_ios
from app.baseline.test_prepare_ios import PHASE, files, run_phase
from app.tiles.errors import PackError
from tests.test_baseline_stage import pack as pack


@pytest.fixture
def app_input(tmp_path, monkeypatch):
    project = tmp_path / "app/ios/App/App"
    project.mkdir(parents=True)
    template = PHASE.parents[1] / "ios/App/App/Info.plist"
    (project / "Info.plist").write_bytes(template.read_bytes())
    script = tmp_path / "app/scripts/prepare-ios.py"
    script.parent.mkdir()
    script.write_text("")

    def package(elements, digest, time, output, *, verify_only):
        for name in ("dist-ios/index.html", "dist-ios-native/inventory.json", "routes.json"):
            target = output / "Resources" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(name)
        (output / "PublicBuild.swift").write_text("pin")

    monkeypatch.setattr(prepare_ios, "ROOT", tmp_path)
    monkeypatch.setattr(prepare_ios, "package", package)

    def prepare(archive=None, *, verify=False):
        prepare_ios.stage(tmp_path / "fixture", "pin", "now", verify=verify, map_archive=archive)
        return project / "public-offline"

    return prepare


def test_maps_only_enter_the_native_bundle_and_leave_on_the_next_plain_build(
    pack, app_input, tmp_path
):
    archive, _, originals, expected = pack
    project = app_input(archive)
    app_input(archive, verify=True)
    resources, bundle = project / "Resources", tmp_path / "Fixture.app"
    pins = plistlib.loads((project / "Info.plist").read_bytes())["SNAPMapSHA256"]
    assets = json.loads(prepare_ios.map_stage.LOCK.read_bytes())["assets"]
    assert pins == {asset["path"]: asset["sha256"] for asset in assets}
    assert files(resources / "maps") == expected
    assert run_phase(resources, bundle).returncode == 0
    assert files(bundle / "SNAPOffline/maps") == expected
    assert files(bundle / "public") == {"index.html": b"dist-ios/index.html"}
    assert not any(Path(p).name in originals.keys() - expected.keys() for p in files(bundle))
    assert not (bundle / "SNAPOffline/maps.sha256").exists()
    with pytest.raises(ValueError):
        app_input(verify=True)
    app_input()
    app_input(verify=True)
    assert "SNAPMapSHA256" not in plistlib.loads((project / "Info.plist").read_bytes())
    assert not (resources / "maps").exists()
    assert run_phase(resources, bundle).returncode == 0
    assert not (bundle / "SNAPOffline/maps").exists()
    with pytest.raises(ValueError):
        app_input(archive, verify=True)


def test_unreviewed_archive_cannot_replace_a_good_generation(pack, app_input):
    archive, _, _, _ = pack
    project = app_input(archive)
    before = files(project)
    archive.write_bytes(archive.read_bytes() + b"changed")
    with pytest.raises(PackError, match="archive-digest"):
        app_input(archive)
    assert files(project) == before


@pytest.mark.parametrize("problem", ["changed", "missing", "extra", "link", "pins", "manifest"])
def test_copy_refuses_bad_or_unlisted_map_inputs(pack, app_input, tmp_path, problem):
    archive, _, _, expected = pack
    resources = app_input(archive) / "Resources"
    maps = resources / "maps"
    tile = maps / next(iter(expected))
    if problem == "changed":
        tile.write_bytes(b"*" + tile.read_bytes()[1:])
    elif problem == "missing":
        tile.unlink()
    elif problem == "extra":
        (maps / "source.png").write_bytes(b"not for delivery")
    elif problem == "link":
        tile.unlink()
        tile.symlink_to(tmp_path / tile.name)
    elif problem == "pins":
        (resources / "maps.sha256").write_bytes(b"wrong")
    else:
        (resources / "maps.sha256").unlink()
    with pytest.raises(ValueError):
        app_input(archive, verify=True)
    bundle = tmp_path / "Fixture.app"
    assert run_phase(resources, bundle).returncode != 0
    assert not bundle.exists()


@pytest.mark.parametrize("problem", ["removed", "unselected", "stale", "extra", "missing-plist"])
def test_copy_requires_selected_plist_to_match_maps(pack, app_input, tmp_path, problem):
    archive, _, _, _ = pack
    project = app_input(archive)
    resources = project / "Resources"
    bundle = tmp_path / "Fixture.app"
    assert run_phase(resources, bundle).returncode == 0
    previous = files(bundle)
    plist = project / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    pins = info["SNAPMapSHA256"]
    if problem == "removed":
        for path in (resources / "maps").iterdir():
            path.unlink()
        (resources / "maps").rmdir()
        (resources / "maps.sha256").unlink()
    elif problem == "missing-plist":
        plist.unlink()
    else:
        if problem == "unselected":
            del info["SNAPMapSHA256"]
        elif problem == "stale":
            pins[next(iter(pins))] = "0" * 64
        else:
            pins["other.mbtiles"] = "0" * 64
        plist.write_bytes(plistlib.dumps(info))
    with pytest.raises(ValueError):
        app_input(archive, verify=True)
    assert run_phase(resources, bundle).returncode != 0
    assert files(bundle) == previous
