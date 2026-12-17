"""Offline packaging from explicitly pinned historical elements."""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from app.baseline import build, package
from tests.test_public_baseline import fixture, sha

WEB = Path("Resources/dist-ios")
NATIVE = Path("Resources/dist-ios-native")
ROUTES = Path("Resources/routes.json")
GENERATED = Path("PublicBuild.swift")


def run(inputs, output, *, verify=False):
    elements, digest, now = inputs
    return subprocess.run(  # noqa: S603
        [
            sys.executable,
            "-B",
            "-m",
            "app.baseline.package",
            "--elements",
            elements,
            "--elements-sha256",
            digest,
            "--generated-at",
            now,
            "--output",
            output,
            *(["--verify"] if verify else []),
        ],
        capture_output=True,
    )


def pin_source(pin):
    return f'enum PublicBuild {{\n  static let inventorySHA256 = "{pin}"\n}}\n'.encode()


@pytest.fixture(scope="module")
def actual(tmp_path_factory):
    work = tmp_path_factory.mktemp("package")
    inputs = fixture(work)
    stage = package._build(work, *inputs)
    return inputs, stage, work / "check"


def test_fresh_build_and_verify_are_reproducible(actual, tmp_path):
    inputs, stage, _ = actual
    output = tmp_path / "new package"
    built = run(inputs, output)
    assert built.returncode == 0
    assert built.stdout == built.stderr == b""
    package.verify_package(stage, output)
    assert set(output.iterdir()) == {output / GENERATED, output / "Resources"}
    assert set((output / "Resources").iterdir()) == {output / WEB, output / NATIVE, output / ROUTES}
    assert (output / ROUTES).read_bytes() == Path("frontend/src/host/routes.json").read_bytes()
    build.verify(output / NATIVE / "baseline", build.files(*inputs))
    inventory = (output / NATIVE / "inventory.json").read_bytes()
    assert (output / GENERATED).read_bytes() == pin_source(sha(inventory))
    assert run(inputs, output, verify=True).returncode == 0
    assert not list(tmp_path.glob(".package-*"))


def test_valid_older_generation_is_stale_for_new_inputs(actual):
    (source, digest, _), stage, _ = actual
    result = run((source, digest, "2026-11-14T09:00:00Z"), stage, verify=True)
    assert result.returncode == 1
    assert result.stderr == b"Unsigned iOS package verification failed\n"


def test_resealed_inventory_cannot_choose_its_own_pin(actual, tmp_path):
    inputs, stage, _ = actual
    target = tmp_path / "wrong"
    shutil.copytree(stage, target)
    inventory = target / NATIVE / "inventory.json"
    inventory.write_bytes(json.dumps(json.loads(inventory.read_bytes()), indent=2).encode())
    (target / GENERATED).write_bytes(pin_source(sha(inventory.read_bytes())))
    assert run(inputs, target, verify=True).returncode == 1
    assert (target / GENERATED).read_bytes() != (stage / GENERATED).read_bytes()


@pytest.mark.parametrize("fault", ["inventory", "routes", "web", "baseline"])
def test_compiled_constant_and_reader_reject_mixed_resources(actual, tmp_path, fault):
    _, stage, checker = actual
    root = tmp_path / "Resources"
    shutil.copytree(stage / "Resources", root)
    assert subprocess.run([checker, root]).returncode == 0  # noqa: S603
    if fault == "inventory":
        file = tmp_path / NATIVE / "inventory.json"
        file.write_bytes(file.read_bytes() + b" ")
    elif fault == "routes":
        (tmp_path / ROUTES).write_bytes(b'{"routes":[]}')
    elif fault == "web":
        (tmp_path / WEB / "index.html").unlink()
    else:
        (tmp_path / NATIVE / "baseline/snapshot.json").write_bytes(b"{}")
    assert subprocess.run([checker, root]).returncode == 1  # noqa: S603


def test_failed_build_publishes_nothing(tmp_path):
    source, _, now = fixture(tmp_path)
    output = tmp_path / "failed"
    result = run((source, "0" * 64, now), output)
    assert result.returncode == 1
    assert result.stderr == b"Unsigned iOS package verification failed\n"
    assert not output.exists()
    assert not list(tmp_path.glob(".package-*"))


@pytest.fixture
def tiny(tmp_path):
    frontend = tmp_path / "frontend"
    files = {
        "src/host/routes.json": b"source catalogue\n",
        "dist-ios/index.html": b"shell",
        "dist-ios-native/inventory.json": b"inventory\n",
    }
    for path, content in files.items():
        file = frontend / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(content)
    return frontend


def test_only_native_catalogue_and_build_constant_travel_with_both_roots(tiny, tmp_path):
    target = tmp_path / "package"
    package._assemble(tiny, target)
    assert (target / GENERATED).read_bytes() == pin_source(sha(b"inventory\n"))
    assert (target / ROUTES).read_bytes() == b"source catalogue\n"
    assert (target / WEB / "index.html").read_bytes() == b"shell"


def test_catalogue_cannot_be_a_link(tiny, tmp_path):
    routes = tiny / "src/host/routes.json"
    routes.rename(tmp_path / "external")
    routes.symlink_to(tmp_path / "external")
    with pytest.raises(ValueError, match="linked-source"):
        package._assemble(tiny, tmp_path / "package")


@pytest.mark.parametrize(
    "fault", ["catalogue", "generated", "missing", "extra", "extra-dir", "link", "asset"]
)
def test_every_delivered_byte_must_match(tiny, tmp_path, fault):
    stage = tmp_path / "trusted"
    package._assemble(tiny, stage)
    delivered = tmp_path / "delivered"
    shutil.copytree(stage, delivered)
    package.verify_package(stage, delivered)
    if fault == "catalogue":
        (delivered / ROUTES).write_bytes(b"other catalogue\n")
    elif fault == "generated":
        (delivered / GENERATED).write_bytes(pin_source("0" * 64))
    elif fault == "missing":
        (delivered / ROUTES).unlink()
    elif fault == "extra":
        (delivered / WEB / "extra").write_bytes(b"")
    elif fault == "extra-dir":
        (delivered / "empty").mkdir()
    elif fault == "link":
        (delivered / GENERATED).unlink()
        (delivered / GENERATED).symlink_to(stage / GENERATED)
    else:
        (delivered / WEB / "index.html").write_bytes(b"stale")
    with pytest.raises(ValueError):
        package.verify_package(stage, delivered)


@pytest.mark.parametrize("fault", ["existing", "dangling", "source"])
def test_unsafe_output_stops_before_a_build(tmp_path, monkeypatch, fault):
    output = tmp_path / "unused"
    if fault == "existing":
        output.mkdir()
    elif fault == "dangling":
        output.symlink_to(tmp_path / "absent")
    else:
        output = package.ROOT / "frontend/src/unused"
    attempts = []

    def build_attempt(*_):
        attempts.append(True)
        raise ValueError("unexpected build")

    monkeypatch.setattr(package, "_build", build_attempt)
    with pytest.raises(ValueError):
        package.package(*fixture(tmp_path), output, verify_only=False)
    assert not attempts


def test_bad_catalogue_prevents_publication(tmp_path, monkeypatch):
    assemble = package._assemble

    def corrupt(frontend, stage):
        assemble(frontend, stage)
        (stage / ROUTES).write_bytes(b'{"routes":[]}')

    monkeypatch.setattr(package, "_assemble", corrupt)
    output = tmp_path / "bad-routes"
    with pytest.raises(subprocess.CalledProcessError) as error:
        package.package(*fixture(tmp_path), output, verify_only=False)
    assert Path(error.value.cmd[0]).name == "check"
    assert not output.exists()
    assert not list(tmp_path.glob(".package-*"))
