"""iOS candidate membership is time order, not score rank."""

from generator.main import ios_candidate_passes


def test_ios_candidates_keep_a_low_score_pass_and_drop_launches() -> None:
    passes = [
        {"target_id": "late", "closest_approach": "2024-10-17T18:00:00Z", "score": 99},
        {"target_id": "launch:site", "closest_approach": "2024-10-17T12:10:00Z", "score": 100, "launch": {"name": "Demo"}},
        {"target_id": "early", "closest_approach": "2024-10-17T12:20:00Z", "score": 1},
    ]
    assert [row["target_id"] for row in ios_candidate_passes(passes)] == ["early", "late"]
