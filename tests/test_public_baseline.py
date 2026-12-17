"""Public snapshot build proof. Only a historical, already bundled public ISS TLE is used."""

import hashlib
import json
import socket
from datetime import datetime
from pathlib import Path

import pytest

from app.baseline import build
from generator.orbit import TLE, propagate

HISTORICAL = Path(__file__).parent / "fixtures/iss-2026-11-14.tle"
EPOCH = "2026-11-14T07:16:30.203040Z"
NOW = "2026-11-14T08:00:00Z"
KEYS = {"top5", "top_24h", "passes", "track", "targets"}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fixture(directory: Path) -> tuple[Path, str, str]:
    data = HISTORICAL.read_bytes()
    assert sha(data) == "0439bb23b7200792f2cea0bb38d882aa327a2473d6d76b88754640a2e9d29fc5"
    first, second = data.decode("ascii").splitlines()[-2:]
    source = directory / "iss-elements.json"
    source.write_text(json.dumps(dict(source="celestrak", epoch=EPOCH, line1=first, line2=second)))
    return source, sha(source.read_bytes()), NOW


def test_offline_atomic_generation_has_only_the_public_contract(tmp_path, monkeypatch):
    def deny_network(*args, **kwargs):
        pytest.fail("unexpected outbound request")

    monkeypatch.setattr(socket.socket, "connect", deny_network)
    inputs = fixture(tmp_path)
    output = tmp_path / "baseline"
    index_sha = build.build(*inputs, output)
    assert index_sha == sha((output / "index.json").read_bytes())
    index = json.loads((output / "index.json").read_bytes())
    manifest = json.loads((output / "manifest.json").read_bytes())
    snapshot = json.loads((output / "snapshot.json").read_bytes())
    version = manifest["version"]
    assert version.startswith("baseline-") and len(version) == 73
    assert set(index) == {"schema", "startup", "elements_sha256", "snapshot", "routes"}
    assert index["elements_sha256"] == inputs[1]
    assert index["startup"] == {"kind": "public", "snapshotVersion": version}
    assert set(index["routes"]) == {"/manifest.json", *(f"/v/{version}/{k}.json" for k in KEYS)}
    assert index["snapshot"]["path"] == "snapshot.json"
    assert set(manifest["artifacts"]) == KEYS
    assert set(manifest) == {
        "version",
        "generated_at",
        "tle_epoch",
        "build_version",
        "artifacts",
        "freshness",
        "cloud_composite_hour",
        "target_data_version",
    }
    assert set(snapshot) == {"manifest", "track", "status", "top5", "top_24h", "savedAt"}
    assert snapshot["status"] is None
    assert snapshot["top5"] == snapshot["top_24h"] == []
    assert snapshot["manifest"] == manifest
    assert snapshot["savedAt"] == int(datetime.fromisoformat(NOW).timestamp()) * 1000
    for route, entry in {**index["routes"], "/snapshot.json": index["snapshot"]}.items():
        assert route == "/" + entry["path"]
        body = (output / entry["path"]).read_bytes()
        assert entry["bytes"] == len(body)
        assert entry["sha256"] == sha(body)
    bodies = {}
    for key, ref in manifest["artifacts"].items():
        assert ref["path"] == f"v/{version}/{key}.json"
        assert ref == index["routes"]["/" + ref["path"]]
        bodies[key] = json.loads((output / ref["path"]).read_bytes())
    assert bodies["top5"] == bodies["top_24h"] == bodies["passes"] == []
    assert bodies["targets"] == json.loads(build.PUBLIC_TARGETS.read_bytes())
    assert len(bodies["targets"]) == 146
    assert bodies["track"] == snapshot["track"]
    assert manifest["tle_epoch"] == snapshot["track"]["tle_epoch"] == EPOCH
    build.verify(output, build.files(*inputs))
    with pytest.raises(ValueError, match="output-exists"):
        build.build(*inputs, output)


def test_track_uses_actual_epoch_and_sgp4_with_a_version_per_generation(tmp_path):
    source, digest, now = fixture(tmp_path)
    current = build.files(source, digest, now)
    older = build.files(source, digest, "2026-11-14T07:30:00Z")
    state = json.loads(current["snapshot.json"])
    previous = json.loads(older["snapshot.json"])
    assert state["manifest"]["version"] != previous["manifest"]["version"]
    track = state["track"]
    expected_age = (
        datetime.fromisoformat(now) - datetime.fromisoformat(EPOCH)
    ).total_seconds() / 3600
    assert track["tle_age_hours"] == state["manifest"]["freshness"]["tle_hours"] == expected_age
    assert track["tle_freshness_factor"] == 1
    assert track["iss_polynomial"]["start"] == now
    assert track["iss_polynomial"]["duration_seconds"] == 7200
    assert [row[0] for row in track["track_points"]] == list(range(0, 372 * 60 + 1, 30))
    tle = TLE.from_text(HISTORICAL.read_text())
    assert track["tle"] == {"line1": tle.line1, "line2": tle.line2}
    position = propagate(tle, datetime.fromisoformat(now))
    assert track["track_points"][0] == [0, round(position.lat, 3), round(position.lon, 3)]


def test_rejects_unpinned_and_mixed_publisher_data(tmp_path):
    path, digest, now = fixture(tmp_path)
    original = json.loads(path.read_bytes())
    with pytest.raises(ValueError, match="input-digest"):
        build.files(path, "0" * 64, now)
    with pytest.raises(ValueError, match="future-elements"):
        build.files(path, digest, "2026-11-14T07:00:00Z")
    for patch, code in [
        ({"account": "unexpected"}, "element-fields"),
        ({"source": "demo"}, "element-source"),
        ({"epoch": NOW}, "element-epoch"),
        ({"line1": original["line1"].replace("25544", "25545")}, "invalid-iss-line"),
        ({"line2": original["line2"].replace("25544", "25545")}, "invalid-iss-line"),
        (
            {"line2": original["line2"][:-1] + str((int(original["line2"][-1]) + 1) % 10)},
            "invalid-elements",
        ),
    ]:
        path.write_text(json.dumps({**original, **patch}))
        with pytest.raises(ValueError, match=code):
            build.files(path, sha(path.read_bytes()), now)
    path.write_text('{"source":"demo",' + json.dumps(original)[1:])
    with pytest.raises(ValueError, match="duplicate-field"):
        build.files(path, sha(path.read_bytes()), now)


def test_curated_pin_precedes_any_field_projection(tmp_path, monkeypatch):
    rows = json.loads(build.PUBLIC_TARGETS.read_bytes())
    replacement = tmp_path / "unreviewed.json"
    monkeypatch.setattr(build, "PUBLIC_TARGETS", replacement)
    rows[0]["name"] = "another"
    replacement.write_text(json.dumps(rows))
    with pytest.raises(ValueError, match="input-digest"):
        build._targets()
    rows[0]["profile"] = "unexpected"
    replacement.write_text(json.dumps(rows))
    monkeypatch.setattr(build, "TARGETS_SHA256", sha(replacement.read_bytes()))
    with pytest.raises(ValueError, match="unexpected-target-field"):
        build._targets()


def test_rejects_unindexed_extra_missing_wrong_and_linked_files(tmp_path):
    inputs = fixture(tmp_path)
    output = tmp_path / "baseline"
    build.build(*inputs, output)
    expected = build.files(*inputs)
    extra = output / "status.json"
    extra.write_bytes(b"{}")
    with pytest.raises(ValueError, match="unexpected-content"):
        build.verify(output, expected)
    extra.unlink()
    path = output / "snapshot.json"
    original = path.read_bytes()
    path.write_bytes(original + b" ")
    with pytest.raises(ValueError, match="unexpected-content"):
        build.verify(output, expected)
    path.unlink()
    with pytest.raises(ValueError, match="missing-file"):
        build.verify(output, expected)
    copy = tmp_path / "elsewhere"
    copy.write_bytes(original)
    path.symlink_to(copy)
    with pytest.raises(ValueError, match="unexpected-link"):
        build.verify(output, expected)


def test_interruption_cannot_promote_or_replace_a_generation(tmp_path, monkeypatch):
    inputs = fixture(tmp_path)
    output = tmp_path / "new"
    prior = tmp_path / "previous"
    build.build(*inputs, prior)
    original = (prior / "snapshot.json").read_bytes()
    verify = build.verify

    def interrupted(directory, expected):
        (directory / "manifest.json").write_bytes(b"{}")
        verify(directory, expected)

    monkeypatch.setattr(build, "verify", interrupted)
    with pytest.raises(ValueError, match="unexpected-content"):
        build.build(*inputs, output)
    assert not output.exists()
    assert (prior / "snapshot.json").read_bytes() == original
    assert not list(tmp_path.glob(".baseline-*"))
