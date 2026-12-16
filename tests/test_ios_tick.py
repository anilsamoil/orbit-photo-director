"""Exercise the regular website tick and isolated iOS producer on identical inputs."""

import json
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from generator import main
from generator.config import Settings
from generator.manifest import utcnow_iso
from generator.orbit import TLE
from scripts import ios_plan
from scripts.stage_plan import stage


@pytest.fixture
def synthetic_tick(
    settings_in_tmp: Settings, now_utc: datetime, sample_tle: TLE, monkeypatch: pytest.MonkeyPatch,
) -> Settings:
    """Use the real tick with a deterministic set of scored passes and no remote inputs."""
    target = json.loads(settings_in_tmp.targets_file.read_bytes())[0]
    settings_in_tmp.targets_file.write_text(json.dumps([target]))
    monkeypatch.setattr("requests.sessions.Session.request", Mock(side_effect=AssertionError))
    monkeypatch.setattr(main, "fetch_tle", lambda *a, **kw: sample_tle)
    no_launches = SimpleNamespace(launches=[], last_successful_fetch=None, schema_hash=None)
    monkeypatch.setattr(main, "fetch_upcoming_launches", lambda *a, **kw: no_launches)
    monkeypatch.setattr(main, "multiplex_enabled", lambda: True)
    monkeypatch.setattr(main, "profile_names", lambda: ("sample",))
    override = {**target, "name": "Override"}
    monkeypatch.setattr(main, "fetch_profile_targets", lambda name: {
        "targets": [override], "removed_curated_ids": [], "source": "fixture",
    })
    monkeypatch.setattr(main, "find_passes", lambda **kw: range(30, 0, -1))

    def score(row, minute, *args, **kwargs):
        return {
            "target_id": row["id"], "name": row["name"], "score": minute,
            "closest_approach": utcnow_iso(now_utc + timedelta(minutes=minute)),
            "cloud_source": "mock",
        }

    monkeypatch.setattr(main, "score_pass_for_target", score)
    return settings_in_tmp


def test_ios_tick_preserves_the_website_and_captures_both_complete_inputs(
    synthetic_tick: Settings, now_utc: datetime, tmp_path: Path,
) -> None:
    out = tmp_path / "isolated"
    wrapped = ios_plan.run_tick(replace(synthetic_tick, out_dir=out), now_utc)
    stock = main.run_tick(synthetic_tick, now_utc)
    assert "ios_passes" not in stock["artifacts"]
    assert not (synthetic_tick.out_dir / "protected").exists()
    assert "/private/" not in json.dumps(wrapped)
    canonical = wrapped["artifacts"]["ios_passes"]
    assert wrapped == {**stock, "artifacts": {**stock["artifacts"], "ios_passes": canonical}}
    ranked = json.loads((out / wrapped["artifacts"]["passes"]["path"]).read_bytes())
    assert [row["score"] for row in ranked] == list(range(30, 5, -1))
    assert all("provenance" not in row for row in ranked)

    dest = tmp_path / "staged"
    assert stage(out, dest, forecast=False) == stock["version"]
    public = json.loads((dest / "manifest.json").read_bytes())
    assert public == wrapped
    guarded = json.loads((dest / "protected/manifest.json").read_bytes())
    account = guarded["artifacts"]["profiles"]["sample"]["ios_passes"]
    assert not (dest / account["path"]).exists()
    shared = json.loads((dest / canonical["path"]).read_bytes())
    assert [row["score"] for row in shared] == list(range(1, 31))
    assert {row["provenance"] for row in shared} == {"public-catalog"}
    assert all(row["name"] != "Override" for row in shared)
    private = json.loads((dest / "protected" / account["path"]).read_bytes())
    assert [row["score"] for row in private] == list(range(1, 31))
    assert {row["provenance"] for row in private} == {"account"}
    assert {row["name"] for row in private} == {"Override"}


def test_guarded_tick_without_profiles_still_stages_both_views(
    synthetic_tick: Settings, now_utc: datetime, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "multiplex_enabled", lambda: False)
    actual = ios_plan.run_tick(synthetic_tick, now_utc)
    dest = tmp_path / "staged"
    stage(synthetic_tick.out_dir, dest, forecast=False)
    assert "ios_passes" in actual["artifacts"]
    assert "profiles" not in actual["artifacts"]
    assert not (dest / "website_only").exists()
    assert json.loads((dest / "protected/manifest.json").read_bytes()) == actual
    with pytest.raises(FileExistsError):
        ios_plan.run_tick(synthetic_tick, now_utc)


def test_failed_capture_does_not_change_next_website_tick(
    synthetic_tick: Settings, now_utc: datetime, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as failure:
        failure.setattr(ios_plan, "ios_candidate_passes", Mock(side_effect=ValueError("invalid row")))
        with pytest.raises(ValueError, match="invalid row"):
            ios_plan.run_tick(synthetic_tick, now_utc)
    assert not (synthetic_tick.out_dir / "manifest.json").exists()
    stock = main.run_tick(replace(synthetic_tick, out_dir=tmp_path / "stock"), now_utc)
    assert "ios_passes" not in stock["artifacts"]
    assert "ios_passes" not in stock["artifacts"]["profiles"]["sample"]


def test_website_after_ios_only_stages_its_own_files(
    synthetic_tick: Settings, now_utc: datetime, tmp_path: Path,
) -> None:
    out = synthetic_tick.out_dir
    guarded = ios_plan.run_tick(synthetic_tick, now_utc)
    protected = (out / "protected/manifest.json").read_bytes()
    stock = main.run_tick(synthetic_tick, now_utc + timedelta(minutes=1))
    dest = tmp_path / "published"
    assert stage(out, dest, forecast=False) == stock["version"]
    assert (out / "protected/manifest.json").read_bytes() == protected
    assert json.loads((dest / "manifest.json").read_bytes()) == {**stock, "protected_plan": False}
    assert not (dest / "v" / guarded["version"]).exists()
    assert not any((dest / "protected").iterdir())
    assert not list(dest.rglob("ios_passes.json"))
