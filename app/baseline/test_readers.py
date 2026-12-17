"""Offline cross-reader integration tests. Run with the project's Bun and Swift toolchains."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app.baseline import build
from tests.test_public_baseline import fixture, sha


@pytest.fixture(scope="module")
def readers(tmp_path_factory):
    swift = shutil.which("swiftc")
    bun = shutil.which("bun")
    assert swift and bun
    binary = tmp_path_factory.mktemp("swift") / "baseline"
    sources = sorted(Path("app/OPDKit/Sources/OPDKit").glob("*.swift"))
    subprocess.run(  # noqa: S603
        [swift, "-j", "1", "-parse-as-library", *sources, "app/baseline/check.swift", "-o", binary],
        check=True,
    )
    return [[binary], [bun, "--no-install", "frontend/scripts/check-public-baseline.ts"]]


def results(readers, root: Path, pin: str) -> list[int]:
    return [
        subprocess.run([*command, root, pin], capture_output=True).returncode  # noqa: S603
        for command in readers
    ]


def test_real_readers_require_the_pinned_public_index(readers, tmp_path):
    root = tmp_path / "public"
    pin = build.build(*fixture(tmp_path), root)
    assert results(readers, root, pin) == [0, 0]
    assert results(readers, root, "0" * 64) == [1, 1]
    snapshot = root / "snapshot.json"
    snapshot.write_bytes(snapshot.read_bytes() + b" ")
    assert results(readers, root, pin) == [1, 1]


@pytest.mark.parametrize("fault", ["private", "version", "route", "published", "track"])
def test_reject_mixed_or_private_data_even_with_recomputed_hashes(readers, tmp_path, fault):
    root = tmp_path / "public"
    build.build(*fixture(tmp_path), root)
    index = json.loads((root / "index.json").read_bytes())
    manifest = json.loads((root / "manifest.json").read_bytes())
    snapshot = json.loads((root / "snapshot.json").read_bytes())
    routes = index["routes"]

    def replace(ref, payload):
        data = json.dumps(payload, sort_keys=True).encode()
        (root / ref["path"]).write_bytes(data)
        ref.update(sha256=sha(data), bytes=len(data))

    if fault == "private":
        snapshot["ios_plan"] = {}
    elif fault == "version":
        snapshot["manifest"]["version"] = "baseline-" + "0" * 64
    elif fault == "route":
        ref = manifest["artifacts"]["track"]
        routes["/" + ref["path"]]["path"] = "snapshot.json"
    elif fault == "published":
        ref = manifest["artifacts"]["passes"]
        replace(ref, [{"unexpected": True}])
        routes["/" + ref["path"]] = ref
        snapshot["manifest"] = manifest
        replace(routes["/manifest.json"], manifest)
    elif fault == "track":
        snapshot["track"]["tle_epoch"] = manifest["generated_at"]
    replace(index["snapshot"], snapshot)
    data = json.dumps(index, sort_keys=True).encode()
    (root / "index.json").write_bytes(data)
    assert results(readers, root, sha(data)) == [1, 1]


@pytest.mark.parametrize(
    "fault",
    [
        "clean",
        "catalogue",
        "target-version",
        "schema",
        "startup",
        "elements",
        "build",
        "version",
        "alias",
        "published",
        "bytes",
        "hash",
        "tle",
        "checksum",
        "epoch",
        "age",
        "boolean",
        "cloud",
        "polynomial",
        "duration",
        "coefficients",
        "cadence",
        "coordinates",
    ],
)
def test_rebound_artifacts(readers, tmp_path, fault):
    """Recompute every dependent digest so checks cannot rely on a stale outer hash."""
    original = build.files(*fixture(tmp_path))
    manifest = json.loads(original["manifest.json"])
    snapshot = json.loads(original["snapshot.json"])
    index = json.loads(original["index.json"])
    data = {k: json.loads(original[ref["path"]]) for k, ref in manifest["artifacts"].items()}
    track = data["track"]
    poly = track["iss_polynomial"]
    if fault == "catalogue":
        data["targets"][0]["name"] = "changed"
    elif fault == "target-version":
        manifest["target_data_version"] = "0" * 64
    elif fault == "schema":
        index["schema"] = 2
    elif fault == "startup":
        index["startup"]["scope"] = "unexpected"
    elif fault == "elements":
        index["elements_sha256"] = "bad"
    elif fault == "build":
        manifest["build_version"] = "unexpected"
    elif fault == "published":
        data["passes"] = [{"unexpected": True}]
    elif fault == "tle":
        track["tle"]["scope"] = "unexpected"
    elif fault == "checksum":
        first = track["tle"]["line1"]
        track["tle"]["line1"] = first[:-1] + str((int(first[-1]) + 1) % 10)
    elif fault == "epoch":
        # One microsecond is invisible to JavaScript Date's millisecond parser.
        manifest["tle_epoch"] = track["tle_epoch"] = track["tle_epoch"][:-2] + "1Z"
    elif fault == "age":
        manifest["freshness"]["tle_hours"] = track["tle_age_hours"] = 0
    elif fault == "cloud":
        manifest["freshness"]["cloud_hours"] = 1
    elif fault == "polynomial":
        poly["scope"] = "unexpected"
    elif fault == "duration":
        poly["duration_seconds"] = 0
    elif fault == "coefficients":
        poly["lat_coeffs"] = []
    elif fault == "cadence":
        track["track_points"][2][0] = 61
    elif fault == "coordinates":
        track["track_points"][2][1] = 91.5

    def encoded(value):
        return (
            json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n"
        ).encode()

    hashes = {k: sha(encoded(v)) for k, v in data.items()}
    version = "baseline-" + sha(encoded(hashes))
    if fault == "version":
        version = "baseline-" + "0" * 64
    manifest["version"] = index["startup"]["snapshotVersion"] = version
    routes = {}
    output = {}

    def record(path, payload):
        body = encoded(payload)
        output[path] = body
        return {"path": path, "sha256": sha(body), "bytes": len(body)}

    for key, value in data.items():
        path = f"v/{version}/{key}.json"
        entry = record(path, value)
        manifest["artifacts"][key] = entry.copy()
        routes["/" + path] = entry.copy()
    if fault == "bytes":
        manifest["artifacts"]["track"]["bytes"] += 1
    elif fault == "hash":
        del manifest["artifacts"]["track"]["sha256"]
    elif fault == "alias":
        routes["/unused.json"] = record("unused.json", [])
    routes["/manifest.json"] = record("manifest.json", manifest)
    snapshot.update(manifest=manifest, track=track)
    if fault == "boolean":
        snapshot["manifest"]["freshness"]["ok"] = 0
    index["snapshot"] = record("snapshot.json", snapshot)
    index["routes"] = routes
    output["index.json"] = encoded(index)
    if fault == "clean":
        assert original == output
    root = tmp_path / "resealed"
    for name, body in output.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
    expected = 0 if fault == "clean" else 1
    assert results(readers, root, sha(output["index.json"])) == [expected, expected]
