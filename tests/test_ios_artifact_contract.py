"""Keep the fields required by each installed iOS build on real serialized ticks."""

import hashlib
import json
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from generator import main
from generator.config import Settings
from generator.orbit import TLE, propagate
from scripts import ios_plan

FIXTURES = Path(__file__).parent / "fixtures/ios"
SYNTHETIC = "snap-synthetic-1"
CONTRACTS = {path.parent.name: path for path in FIXTURES.glob("*/artifacts.json")}
JSON_TYPES = {"string": (str,), "number": (int, float), "integer": (int,), "boolean": (bool,)}


@pytest.fixture
def published(
    settings_in_tmp: Settings, now_utc: datetime, sample_tle: TLE, monkeypatch: pytest.MonkeyPatch,
) -> Path:
    """Place targets under the sample orbit in both Queue and Upcoming."""
    targets = []
    for minute in (20, 50, 180):
        pos = propagate(sample_tle, now_utc + timedelta(minutes=minute))
        targets.append({
            "id": f"ground-{minute}", "name": f"Ground {minute}",
            "geom": {"type": "point", "lat": pos.lat, "lon": pos.lon},
            "priority": 4, "regime": "any",
        })
    settings_in_tmp.targets_file.write_text(json.dumps(targets))
    monkeypatch.setattr("requests.sessions.Session.request", Mock(side_effect=AssertionError))
    monkeypatch.setattr(main, "load_water_mask", lambda: None)
    monkeypatch.setattr(main, "fetch_tle", lambda *a, **kw: sample_tle)
    empty = SimpleNamespace(launches=[], last_successful_fetch=None, schema_hash=None)
    monkeypatch.setattr(main, "fetch_upcoming_launches", lambda *a, **kw: empty)
    monkeypatch.setattr(main, "multiplex_enabled", lambda: True)
    monkeypatch.setattr(main, "profile_names", lambda: ("sample",))
    monkeypatch.setattr(main, "fetch_profile_targets", lambda name: {
        "targets": [], "removed_curated_ids": [], "source": "fixture",
    })
    ios_plan.run_tick(settings_in_tmp, now_utc)
    return settings_in_tmp.out_dir


def _require(value: object, shape: object, path: str) -> None:
    """Objects list required keys. A one-item array describes each row, a longer one a tuple."""
    if isinstance(shape, dict):
        assert isinstance(value, dict), f"{path} expected object"
        for key, child in shape.items():
            assert key in value, f"{path}.{key} missing"
            _require(value[key], child, f"{path}.{key}")
    elif isinstance(shape, list):
        assert isinstance(value, list) and value, f"{path} expected nonempty array"
        if len(shape) != 1:
            assert len(value) == len(shape), f"{path} expected {len(shape)} elements"
        for index, item in enumerate(value):
            _require(item, shape[0] if len(shape) == 1 else shape[index], f"{path}[{index}]")
    else:
        assert type(value) in JSON_TYPES[shape], f"{path} expected {shape}"


def _check_plan(out: Path, fixture: Path) -> None:
    contract = json.loads(fixture.read_bytes())
    build = fixture.parent.name
    assert contract["build"] == build
    shared = dict(contract["artifacts"])
    for key, extra in contract["pass_lists"].items():
        shared[key] = [{**contract["pass"], **extra}]

    for manifest in ("manifest.json", "protected/manifest.json"):
        context = f"{build} {manifest}"
        assert (out / manifest).is_file(), f"{context} missing"
        plan = json.loads((out / manifest).read_bytes())
        _require(plan, contract["manifest"], context)
        names = list(contract["profile_artifacts"])
        if manifest == "protected/manifest.json":
            names.extend(contract["protected_profile_artifacts"])
        profile = {name: shared[name] for name in names}
        descriptor = contract["descriptor"]
        entries = dict.fromkeys(shared, descriptor)
        entries["profiles"] = {"sample": dict.fromkeys(profile, descriptor)}
        _require(plan, {"artifacts": entries}, context)
        files = plan["artifacts"]
        for prefix, group, shapes in (
            ("", files, shared),
            ("profiles.sample.", files["profiles"]["sample"], profile),
        ):
            for name, shape in shapes.items():
                path = f"{context}.artifacts.{prefix}{name}"
                body = out / group[name]["path"]
                assert body.is_file(), f"{path}.path missing artifact"
                _require(json.loads(body.read_bytes()), shape, path)


def test_superseded_build_is_retained() -> None:
    assert SYNTHETIC in CONTRACTS
    fixture = json.loads(CONTRACTS[SYNTHETIC].read_bytes())
    assert fixture["build"] == SYNTHETIC
    assert fixture["superseded"] is True
    assert fixture["enrolled"] is False
    assert fixture["reported_build_number"] is None


@pytest.mark.parametrize("build", sorted(CONTRACTS))
def test_installed_build_can_read_generated_plan(published: Path, build: str) -> None:
    _check_plan(published, CONTRACTS[build])


def test_added_generator_fields_are_compatible(published: Path) -> None:
    for manifest_path in (published / "manifest.json", published / "protected/manifest.json"):
        manifest = json.loads(manifest_path.read_bytes())
        manifest["additional"] = True
        entry = manifest["artifacts"]["top5"]
        entry["future"] = 1
        path = published / entry["path"]
        rows = json.loads(path.read_bytes())
        rows[0]["future"] = {"source": "new"}
        body = json.dumps(rows).encode()
        path.write_bytes(body)
        entry.update(bytes=len(body), sha256=hashlib.sha256(body).hexdigest())
        manifest_path.write_text(json.dumps(manifest))
    _check_plan(published, CONTRACTS[SYNTHETIC])


def test_missing_pass_field_names_the_installed_build(published: Path) -> None:
    _check_plan(published, CONTRACTS[SYNTHETIC])
    manifest = json.loads((published / "manifest.json").read_bytes())
    path = published / manifest["artifacts"]["ios_passes"]["path"]
    rows = json.loads(path.read_bytes())
    del rows[1]["closest_approach"]
    path.write_text(json.dumps(rows))
    error = rf"{SYNTHETIC} .*ios_passes\[1\]\.closest_approach missing"
    with pytest.raises(AssertionError, match=error):
        _check_plan(published, CONTRACTS[SYNTHETIC])


def test_wrong_nested_type_names_the_installed_build(published: Path) -> None:
    _check_plan(published, CONTRACTS[SYNTHETIC])
    manifest = json.loads((published / "protected/manifest.json").read_bytes())
    path = published / manifest["artifacts"]["profiles"]["sample"]["ios_passes"]["path"]
    rows = json.loads(path.read_bytes())
    rows[0]["iss_at_closest"]["lat"] = False
    path.write_text(json.dumps(rows))
    error = (
        rf"{SYNTHETIC} protected/manifest\.json.*profiles\.sample\."
        r"ios_passes\[0\]\.iss_at_closest\.lat expected number"
    )
    with pytest.raises(AssertionError, match=error):
        _check_plan(published, CONTRACTS[SYNTHETIC])
