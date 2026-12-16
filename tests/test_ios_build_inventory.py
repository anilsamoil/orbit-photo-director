"""Every retained build must exercise both the publisher and the Worker."""

import json
from pathlib import Path


def test_ios_build_contracts_are_paired() -> None:
    root = Path(__file__).parent / "fixtures/ios"
    builds = sorted(path for path in root.iterdir() if path.is_dir())
    assert "snap-synthetic-1" in {path.name for path in builds}
    for build in builds:
        artifacts = build / "artifacts.json"
        worker = build / "worker.json"
        assert artifacts.is_file(), f"{build.name} missing {artifacts.name}"
        assert worker.is_file(), f"{build.name} missing {worker.name}"
        plan = json.loads(artifacts.read_bytes())
        routes = json.loads(worker.read_bytes())
        for key in ("build", "superseded", "enrolled", "reported_build_number"):
            assert key in plan and key in routes, f"{build.name} missing {key}"
            assert type(plan[key]) is type(routes[key]) and plan[key] == routes[key], (
                f"{build.name} inconsistent {key}"
            )
        assert plan["build"] == build.name
