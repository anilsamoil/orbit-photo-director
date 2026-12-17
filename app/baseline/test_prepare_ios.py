"""Exercise the actual web copy phase in all three configurations."""

import os
import plistlib
import subprocess
from pathlib import Path

import pytest

from app.baseline import prepare_ios

PHASE = Path("app/scripts/copy-ios-web-resources.sh").resolve()


def run_phase(source, output, mode="offline"):
    return subprocess.run(  # noqa: S603
        ["/bin/sh", PHASE],
        env={
            "PATH": os.environ["PATH"],
            "SCRIPT_INPUT_FILE_1": str(source),
            "SCRIPT_INPUT_FILE_2": str(source.parent / "Info.plist"),
            "SCRIPT_OUTPUT_FILE_0": str(output / "public"),
            "SCRIPT_OUTPUT_FILE_1": str(output / "SNAPOffline"),
            "CONFIGURATION": "HostProof" if mode == "proof" else "Debug",
            "SNAP_OFFLINE": "YES" if mode == "offline" else "NO",
        },
        capture_output=True,
    )


def files(directory):
    return {
        p.relative_to(directory).as_posix(): p.read_bytes()
        for p in directory.rglob("*")
        if p.is_file()
    }


@pytest.fixture
def resources(tmp_path):
    (tmp_path / "Info.plist").write_bytes(plistlib.dumps({}))
    root = tmp_path / "Resources"
    for name in ("dist-ios/index.html", "dist-ios-native/inventory.json", "routes.json"):
        target = root / name
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_text(name)
    return root


def test_public_and_native_files_are_separate_across_configuration_changes(resources, tmp_path):
    bundle = tmp_path / "SNAP.app"
    assert run_phase(resources, bundle).returncode == 0
    assert files(bundle) == {
        "public/index.html": b"dist-ios/index.html",
        "SNAPOffline/dist-ios-native/inventory.json": b"dist-ios-native/inventory.json",
        "SNAPOffline/routes.json": b"routes.json",
    }
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "index.html").write_text("placeholder")
    assert run_phase(plain, bundle, "plain").returncode == 0
    assert files(bundle) == {"public/index.html": b"placeholder"}
    assert run_phase(resources, bundle).returncode == 0
    (plain / "__g1").mkdir()
    (plain / "__g1/build.json").write_text("proof")
    assert run_phase(plain, bundle, "proof").returncode == 0
    assert files(bundle) == {
        "public/index.html": b"placeholder",
        "public/__g1/build.json": b"proof",
    }
    assert run_phase(resources, bundle).returncode != 0


@pytest.mark.parametrize(
    "name", ["dist-ios/index.html", "dist-ios-native/inventory.json", "routes.json"]
)
def test_partial_offline_input_fails_before_copy(resources, tmp_path, name):
    (resources / name).unlink()
    bundle = tmp_path / "SNAP.app"
    assert run_phase(resources, bundle).returncode != 0
    assert not bundle.exists()


def test_placeholder_and_proof_are_never_offline_inputs(resources, tmp_path):
    bundle = tmp_path / "SNAP.app"
    assert run_phase(resources / "dist-ios", bundle).returncode != 0
    proof = resources / "dist-ios/__g1"
    proof.mkdir()
    (proof / "build.json").touch()
    assert run_phase(resources, bundle).returncode != 0
    assert not bundle.exists()


def test_recopies_changed_bytes_and_removes_all_stale_native_files(resources, tmp_path):
    bundle = tmp_path / "SNAP.app"
    assert run_phase(resources, bundle).returncode == 0
    native = bundle / "SNAPOffline"
    (native / "leftover").touch()
    for src, dst in (
        (resources / "dist-ios/index.html", bundle / "public/index.html"),
        (resources / "routes.json", native / "routes.json"),
    ):
        stat = src.stat()
        dst.write_bytes(b"*" * stat.st_size)
        os.utime(dst, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    assert run_phase(resources, bundle).returncode == 0
    assert not (native / "leftover").exists()
    assert (bundle / "public/index.html").read_text() == "dist-ios/index.html"
    assert (native / "routes.json").read_text() == "routes.json"


def test_offline_input_links_are_rejected(resources, tmp_path):
    bundle = tmp_path / "SNAP.app"
    (resources / "dist-ios/linked").symlink_to(resources / "routes.json")
    assert run_phase(resources, bundle).returncode != 0
    assert not bundle.exists()


def test_stage_and_verify_check_the_compiled_pin_and_app_inputs(tmp_path, monkeypatch):
    monkeypatch.setattr(prepare_ios, "ROOT", tmp_path)
    project = tmp_path / "app/ios/App/App"
    project.mkdir(parents=True)
    template = PHASE.parents[1] / "ios/App/App/Info.plist"
    (project / "Info.plist").write_bytes(template.read_bytes())
    script = tmp_path / "app/scripts/prepare-ios.py"
    script.parent.mkdir()
    script.write_text("from pathlib import Path\nPath(__file__).with_suffix('.ran').touch()\n")

    def package(elements, digest, time, output, *, verify_only):
        assert (digest, time, verify_only) == ("pin", "now", False)
        output.mkdir()
        (output / "PublicBuild.swift").write_bytes(elements.read_bytes())

    monkeypatch.setattr(prepare_ios, "package", package)
    source = tmp_path / "elements"
    source.write_text("pin A")
    output = project / "public-offline"
    prepare_ios.stage(source, "pin", "now", verify=False)
    info = plistlib.loads((output / "Info.plist").read_bytes())
    assert "UIMainStoryboardFile" not in info
    scenes = info["UIApplicationSceneManifest"]["UISceneConfigurations"]
    assert all(
        "UISceneStoryboardFile" not in scene
        for scene in scenes["UIWindowSceneSessionRoleApplication"]
    )
    marker = script.with_suffix(".ran")
    marker.unlink()
    prepare_ios.stage(source, "pin", "now", verify=True)
    assert not marker.exists()
    source.write_text("pin B")
    with pytest.raises(ValueError):
        prepare_ios.stage(source, "pin", "now", verify=True)
    assert (output / "PublicBuild.swift").read_text() == "pin A"
    prepare_ios.stage(source, "pin", "now", verify=False)
    assert (output / "PublicBuild.swift").read_text() == "pin B"
    (output / "Info.plist").write_bytes(template.read_bytes())
    with pytest.raises(ValueError):
        prepare_ios.stage(source, "pin", "now", verify=True)
