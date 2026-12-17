"""Produce offline W-12 parity vectors with the unmodified Python pass finder.

Run python -m scripts.iss_pass_vectors --output FILE from the repository root.
The output is derived test data. These predictions do not calibrate an age threshold.
"""

import argparse
import hashlib
import json
import sys
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path

from generator.cloud import lighting_regime, sun_subpoint
from generator.config import (
    ENCOUNTER_PREROLL_SECONDS,
    PASS_MAX_DISTANCE_KM,
    PASS_SAMPLE_STEP_SECONDS,
)
from generator.orbit import TLE, Pass, angle_off_nadir_deg, find_passes
from generator.score import nadir_proximity, priority_weight, regime_fit
from scripts import iss_pass_accuracy as accuracy

FIXTURES = Path(__file__).resolve().parents[1] / "tests/fixtures"
ARCHIVES = {
    "iss-2026-10-05.tle": "fad4a6057dbba0799c024ecf52d2af99bc5642cbae5fb05d8946d89f5ed96870",
    "iss-2026-10-09.tle": "63f4c11bb361928851be9c4abf805d534de9f3c45f0e40c456ec0ce9a0ac36c9",
    "iss-2026-11-14.tle": "0439bb23b7200792f2cea0bb38d882aa327a2473d6d76b88754640a2e9d29fc5",
}
TARGETS = (
    {"id": "a", "geom": {"lat": 1.5, "lon": 163.7}, "regime": "any", "priority": 5},
    {"id": "b", "geom": {"lat": -31.5, "lon": -179.6}, "regime": "night", "priority": 2},
    {"id": "c", "geom": {"lat": 51.3, "lon": 0.0}, "regime": "day", "priority": 3},
    {"id": "d", "geom": {"lat": 10.25, "lon": -45.25}, "regime": "terminator", "priority": 4},
    {"id": "e", "geom": {"lat": 57.2, "lon": 77.0}, "regime": "day", "priority": 1},
)


def _utc(when: datetime) -> str:
    return when.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _row(target: dict, approach: Pass) -> dict:
    at = approach.closest_approach
    pos = approach.iss_position
    distance = approach.nadir_distance_km
    light = lighting_regime(*sun_subpoint(at), approach.target_lat, approach.target_lon)
    fit = regime_fit(target["regime"], light)
    proximity = nadir_proximity(distance)
    weight = priority_weight(target["priority"])
    encounter = approach.encounter
    return {
        "target_id": approach.target_id,
        "closest_approach": _utc(at),
        "nadir_distance_km": distance,
        "angle_off_nadir_deg": angle_off_nadir_deg(distance, pos.alt_km),
        "iss_relative_bearing_deg": approach.iss_relative_bearing_deg,
        "iss_at_closest": {"lat": pos.lat, "lon": pos.lon, "alt_km": pos.alt_km},
        "encounter": None
        if encounter is None
        else {
            "time": _utc(encounter.time),
            "off_nadir_deg": encounter.off_nadir_deg,
            "rel_bearing_deg": encounter.rel_bearing_deg,
        },
        "pass_regime": light,
        "score_components": {
            "regime_fit": fit,
            "nadir_proximity": proximity,
            "priority_weight": weight,
        },
        "score": fit * proximity * weight / 10_000,
    }


def _case(name: str, digest: str) -> dict:
    path = FIXTURES / name
    if path.is_symlink() or not path.is_file():
        raise ValueError("missing archive")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("changed archive")
    tle = TLE.from_text(data.decode("ascii"))
    # Anchor the sample grid to a whole second while retaining the exact TLE epoch.
    start = tle.epoch.replace(microsecond=0) + timedelta(seconds=1)
    end = start + timedelta(days=7)
    passes = [
        _row(target, approach)
        for target in TARGETS
        for approach in find_passes(
            tle,
            target,
            start,
            end,
            step_seconds=PASS_SAMPLE_STEP_SECONDS,
            max_distance_km=PASS_MAX_DISTANCE_KM,
            preroll_seconds=ENCOUNTER_PREROLL_SECONDS,
        )
    ]
    passes.sort(key=lambda row: (row["closest_approach"], row["target_id"]))
    return {
        "tle_fixture": name,
        "tle_sha256": digest,
        "epoch": _utc(tle.epoch),
        "window_start": _utc(start),
        "window_end": _utc(end),
        "passes": passes,
    }


def vectors() -> dict:
    return {
        "schema": 1,
        "step_seconds": PASS_SAMPLE_STEP_SECONDS,
        "max_distance_km": PASS_MAX_DISTANCE_KM,
        "preroll_seconds": ENCOUNTER_PREROLL_SECONDS,
        "targets": deepcopy(list(TARGETS)),
        "cases": [_case(name, digest) for name, digest in ARCHIVES.items()],
    }


def forecast(case: dict) -> accuracy.Forecast:
    """Project a generated case to the evaluator without rounding the prediction epoch."""
    return accuracy.Forecast(
        datetime.fromisoformat(case["epoch"]),
        tuple(
            accuracy.Pass(row["target_id"], datetime.fromisoformat(row["closest_approach"]))
            for row in case["passes"]
        ),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        payload = json.dumps(vectors(), allow_nan=False, separators=(",", ":"), sort_keys=True)
        with args.output.open("xb") as stream:
            stream.write((payload + "\n").encode())
    except (OSError, ValueError, ArithmeticError, RuntimeError):
        print("Reference vector production failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
