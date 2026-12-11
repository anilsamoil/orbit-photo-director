"""iOS candidate membership is time order, not score rank."""

from pathlib import Path

from generator.main import authorize_profile_plan, ios_candidate_passes, profile_plan_path


def test_ios_candidates_keep_a_low_score_pass_and_drop_launches() -> None:
    passes = [
        {"target_id": "late", "closest_approach": "2024-10-17T18:00:00Z", "score": 99},
        {"target_id": "launch:site", "closest_approach": "2024-10-17T12:10:00Z", "score": 100, "launch": {"name": "Demo"}},
        {"target_id": "early", "closest_approach": "2024-10-17T12:20:00Z", "score": 1},
    ]
    assert [row["target_id"] for row in ios_candidate_passes(passes)] == ["early", "late"]


def test_profile_plans_stay_off_the_public_artifact_path() -> None:
    path = profile_plan_path(Path("out"), "20241017T120000Z", "jack")
    assert path.as_posix() == "out/v/20241017T120000Z/private/jack/ios_passes.json"
    public = Path("out") / "v" / "20241017T120000Z" / "ios_passes.json"
    assert path != public
    assert "/private/" in path.as_posix()
    assert authorize_profile_plan("jack", "chris") is False
    assert authorize_profile_plan("jack", "jack") is True
    assert authorize_profile_plan(None, "jack") is False
