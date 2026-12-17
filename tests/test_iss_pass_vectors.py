import hashlib
import json
import socket
import sys
from datetime import UTC, datetime, timedelta

import pytest

from generator.cloud import lighting_regime, sun_subpoint
from generator.orbit import TLE, angle_off_nadir_deg, find_passes
from generator.score import nadir_proximity, priority_weight, regime_fit
from scripts import iss_pass_accuracy as accuracy
from scripts import iss_pass_vectors as vectors


@pytest.fixture
def first_case(monkeypatch):
    monkeypatch.setattr(vectors, "TARGETS", vectors.TARGETS[:1])
    return vectors._case(*next(iter(vectors.ARCHIVES.items())))


def test_whole_second_grid_keeps_the_original_epoch(first_case):
    assert first_case["epoch"] == "2026-10-05T19:42:02.806848Z"
    assert first_case["window_start"] == "2026-10-05T19:42:03.000000Z"
    assert first_case["window_end"] == "2026-10-12T19:42:03.000000Z"
    rows = first_case["passes"]
    assert len(rows) == 11
    assert rows[0]["closest_approach"] == "2026-10-05T19:42:33.000000Z"
    assert rows[-1]["closest_approach"] == "2026-10-12T17:25:33.000000Z"


def test_encounter_can_precede_window_without_emitting_a_past_pass(first_case):
    first = first_case["passes"][0]
    assert first["encounter"] is not None
    assert first["encounter"]["time"] == "2026-10-05T19:40:33.000000Z"
    assert first["encounter"]["off_nadir_deg"] == pytest.approx(59.92456445, abs=1e-6)
    assert first["encounter"]["rel_bearing_deg"] == pytest.approx(0.35887152, abs=1e-6)
    assert first["encounter"]["time"] < first_case["window_start"] < first["closest_approach"]


def test_real_approach_keeps_geometry_and_three_score_factors():
    name = next(iter(vectors.ARCHIVES))
    tle = TLE.from_text((vectors.FIXTURES / name).read_text())
    target = vectors.TARGETS[0]
    start = datetime(2026, 10, 5, 19, 42, 3, tzinfo=UTC)
    (approach,) = find_passes(tle, target, start, start + timedelta(minutes=3), 30, 800, 600)
    row = vectors._row(target, approach)
    assert row["iss_at_closest"] == pytest.approx(
        {"lat": 1.52695902, "lon": 163.65999318, "alt_km": 424.22877306}, abs=1e-6
    )
    assert row["nadir_distance_km"] == pytest.approx(5.36903681, abs=1e-6)
    assert row["angle_off_nadir_deg"] == pytest.approx(0.72509238, abs=1e-6)
    assert row["iss_relative_bearing_deg"] == pytest.approx(88.64229625, abs=1e-6)
    assert row["pass_regime"] == "terminator"
    assert row["score_components"] == pytest.approx(
        {"regime_fit": 70, "priority_weight": 100, "nadir_proximity": 98.92619264}, abs=1e-6
    )
    assert row["score"] == pytest.approx(69.24833485, abs=1e-6)


def test_forecast_preserves_submillisecond_age_without_calibrating(first_case):
    predicted = vectors.forecast(first_case)
    assert predicted.epoch == datetime(2026, 10, 5, 19, 42, 2, 806848, tzinfo=UTC)
    assert predicted.passes[0].closest - predicted.epoch == timedelta(
        seconds=30, microseconds=193152
    )
    assert predicted.passes == tuple(
        accuracy.Pass(row["target_id"], datetime.fromisoformat(row["closest_approach"]))
        for row in first_case["passes"]
    )
    end = datetime.fromisoformat(first_case["window_end"])
    window = accuracy.Window(predicted.epoch, end, predicted.passes, (predicted,))
    report = accuracy.report(end, [window])
    assert report.threshold_hours is None
    assert sum(len(side["before"].errors_seconds) for side in report.bands.values()) == 11


def test_cli_writes_only_offline_geometry_for_all_pinned_inputs(tmp_path, monkeypatch, capsys):
    def offline(*_):
        pytest.fail("outbound request")

    monkeypatch.setattr(socket.socket, "connect", offline)
    output = tmp_path / "reference.json"
    monkeypatch.setattr(sys, "argv", ["iss_pass_vectors", "--output", str(output)])
    assert vectors.main() == 0
    assert capsys.readouterr() == ("", "")
    document = json.loads(output.read_bytes())
    targets = {row["id"]: row for row in document.pop("targets")}
    cases = document.pop("cases")
    assert document == {
        "schema": 1,
        "step_seconds": 30,
        "max_distance_km": 800,
        "preroll_seconds": 600,
    }
    assert len(targets) == 5
    assert all(set(t) == {"id", "geom", "regime", "priority"} for t in targets.values())
    assert all(set(t["geom"]) == {"lat", "lon"} for t in targets.values())
    assert [case["tle_fixture"] for case in cases] == list(vectors.ARCHIVES)
    assert [len(case["passes"]) for case in cases] == [75, 72, 72]
    missing_encounters = 0
    regimes = set()
    for case in cases:
        assert set(case) == {
            "tle_fixture",
            "tle_sha256",
            "epoch",
            "window_start",
            "window_end",
            "passes",
        }
        data = (vectors.FIXTURES / case["tle_fixture"]).read_bytes()
        assert hashlib.sha256(data).hexdigest() == case["tle_sha256"]
        prediction = vectors.forecast(case)
        assert prediction.epoch == TLE.from_text(data.decode()).epoch
        start = datetime.fromisoformat(case["window_start"])
        end = datetime.fromisoformat(case["window_end"])
        assert start - timedelta(seconds=1) <= prediction.epoch < start
        assert end == start + timedelta(days=7)
        pairs = [(p.closest, p.target) for p in prediction.passes]
        assert pairs == sorted(set(pairs))
        assert {p.target for p in prediction.passes} == targets.keys()
        assert end - timedelta(days=1) < pairs[-1][0] < end
        for row, (when, key) in zip(case["passes"], pairs, strict=True):
            assert set(row) == {
                "target_id",
                "closest_approach",
                "nadir_distance_km",
                "angle_off_nadir_deg",
                "iss_relative_bearing_deg",
                "iss_at_closest",
                "encounter",
                "pass_regime",
                "score_components",
                "score",
            }
            assert start <= when < end
            assert (when - start) % timedelta(seconds=30) == timedelta()
            distance = row["nadir_distance_km"]
            assert 0 <= distance < 800
            position = row["iss_at_closest"]
            assert set(position) == {"lat", "lon", "alt_km"}
            assert row["angle_off_nadir_deg"] == angle_off_nadir_deg(distance, position["alt_km"])
            assert 0 <= row["iss_relative_bearing_deg"] < 360
            encounter = row["encounter"]
            if encounter is None:
                missing_encounters += 1
            else:
                assert set(encounter) == {"time", "off_nadir_deg", "rel_bearing_deg"}
                assert datetime.fromisoformat(encounter["time"]) < when
                assert 0 <= encounter["off_nadir_deg"] <= 60
                assert 0 <= encounter["rel_bearing_deg"] < 360
            target = targets[key]
            geom = target["geom"]
            light = lighting_regime(*sun_subpoint(when), geom["lat"], geom["lon"])
            regimes.add(light)
            assert row["pass_regime"] == light
            factors = row["score_components"]
            assert factors == {
                "regime_fit": regime_fit(target["regime"], light),
                "nadir_proximity": nadir_proximity(distance),
                "priority_weight": priority_weight(target["priority"]),
            }
            score = factors["regime_fit"] * factors["priority_weight"] * factors["nadir_proximity"]
            assert row["score"] == pytest.approx(score / 10_000, abs=1e-12)
    assert missing_encounters == 6
    assert regimes == {"day", "night", "terminator"}


@pytest.mark.parametrize("fault", ["absent", "edited", "linked"])
def test_unreviewed_archive_stops_before_output(tmp_path, monkeypatch, capsys, fault):
    name = next(iter(vectors.ARCHIVES))
    source = vectors.FIXTURES / name
    if fault == "edited":
        (tmp_path / name).write_bytes(source.read_bytes() + b"\n")
    if fault == "linked":
        (tmp_path / name).symlink_to(source)
    output = tmp_path / "reference.json"
    monkeypatch.setattr(vectors, "ARCHIVES", {name: vectors.ARCHIVES[name]})
    monkeypatch.setattr(vectors, "TARGETS", vectors.TARGETS[:1])
    monkeypatch.setattr(vectors, "FIXTURES", tmp_path)
    monkeypatch.setattr(sys, "argv", ["iss_pass_vectors", "--output", str(output)])
    assert vectors.main() == 1
    assert not output.exists()
    assert capsys.readouterr() == ("", "Reference vector production failed\n")


def test_existing_output_is_preserved(tmp_path, monkeypatch):
    output = tmp_path / "control"
    output.write_bytes(b"prior")
    monkeypatch.setattr(vectors, "ARCHIVES", {})
    monkeypatch.setattr(sys, "argv", ["iss_pass_vectors", "--output", str(output)])
    assert vectors.main() == 1
    assert output.read_bytes() == b"prior"
