"""iOS candidate membership is time order, not score rank."""

import json
from datetime import UTC, datetime
from pathlib import Path

from scripts.ios_plan import (
    authorize_profile_plan,
    ios_candidate_passes,
    profile_plan_path,
    write_manifest,
)


def test_ios_candidates_keep_a_low_score_pass_and_drop_launches() -> None:
    passes = [
        {"target_id": "late", "closest_approach": "2024-10-17T18:00:00Z", "score": 99},
        {"target_id": "launch:site", "closest_approach": "2024-10-17T12:10:00Z", "score": 100, "launch": {"name": "Demo"}},
        {"target_id": "early", "closest_approach": "2024-10-17T12:20:00Z", "score": 1},
    ]
    assert [row["target_id"] for row in ios_candidate_passes(passes)] == ["early", "late"]
    assert ios_candidate_passes(passes)[0]["provenance"] == "public-catalog"
    assert ios_candidate_passes(passes, provenance="account")[0]["provenance"] == "account"


def test_both_launch_encodings_stay_out_of_the_ground_pool() -> None:
    candidates = ios_candidate_passes([
        {"target_id": "launch:site"},
        {"target_id": "site", "launch": {"name": "Demo"}},
    ])
    assert candidates == []


def test_profile_plans_stay_off_the_public_artifact_path() -> None:
    path = profile_plan_path(Path("out"), "20241017T120000Z", "jack")
    assert path.as_posix() == "out/v/20241017T120000Z/private/jack/ios_passes.json"
    public = Path("out") / "v" / "20241017T120000Z" / "ios_passes.json"
    assert path != public
    assert "/private/" in path.as_posix()
    assert authorize_profile_plan("jack", "chris") is False
    assert authorize_profile_plan("jack", "jack") is True
    assert authorize_profile_plan(None, "jack") is False


def test_public_manifest_omits_private_plan_descriptors(tmp_path: Path) -> None:
    private = tmp_path / "v" / "20241017T120000Z" / "private" / "jack" / "ios_passes.json"
    private.parent.mkdir(parents=True)
    private.write_text("[]", encoding="utf-8")
    public = tmp_path / "v" / "20241017T120000Z" / "passes_jack.json"
    public.write_text("[]", encoding="utf-8")
    now = datetime(2024, 10, 17, 12, tzinfo=UTC)
    write_manifest(
        tmp_path,
        "20241017T120000Z",
        now,
        now,
        now,
        "v1",
        "test",
        {"passes": public},
        profile_artifacts={"jack": {"passes": public, "ios_passes": private}},
    )
    website = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    protected = json.loads((tmp_path / "protected" / "manifest.json").read_text(encoding="utf-8"))
    assert "ios_passes" not in website["artifacts"]["profiles"]["jack"]
    assert "/private/" not in json.dumps(website)
    assert protected["artifacts"]["profiles"]["jack"]["ios_passes"]["path"].endswith("/private/jack/ios_passes.json")


def test_a_tick_without_a_private_profile_replaces_the_protected_pointer(tmp_path: Path) -> None:
    now = datetime(2024, 10, 17, 12, tzinfo=UTC)
    private = tmp_path / "v" / "20241017T120000Z" / "private" / "jack" / "ios_passes.json"
    private.parent.mkdir(parents=True)
    private.write_text("[]", encoding="utf-8")
    public = tmp_path / "v" / "20241017T120000Z" / "passes.json"
    public.write_text("[]", encoding="utf-8")
    write_manifest(
        tmp_path, "20241017T120000Z", now, now, now, "v1", "test",
        {"passes": public}, profile_artifacts={"jack": {"ios_passes": private}},
    )
    later = datetime(2024, 10, 17, 13, tzinfo=UTC)
    public_later = tmp_path / "v" / "20241017T130000Z" / "passes.json"
    public_later.parent.mkdir(parents=True)
    public_later.write_text("[]", encoding="utf-8")
    write_manifest(
        tmp_path, "20241017T130000Z", later, later, later, "v1", "test",
        {"passes": public_later},
    )
    protected = json.loads((tmp_path / "protected" / "manifest.json").read_text(encoding="utf-8"))
    website = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert protected["version"] == website["version"] == "20241017T130000Z"
    assert "ios_passes" not in json.dumps(protected)
