"""Build the signed-out iOS snapshot from public local inputs without running a tick."""

import argparse
import hashlib
import json
import math
import re
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from generator.orbit import TLE

PUBLIC_TARGETS = Path(__file__).resolve().parents[2] / "targets.json"
# Changing the curated catalogue requires reviewing the public file and updating this pin.
TARGETS_SHA256 = "22d3b3afff82f92e60afcd1a02f45aab09a0363ed2651b1044dcbe419ccff6dd"
EMPTY = ("passes", "top5", "top_24h")


def _require(condition: object, code: str) -> None:
    if not condition:
        raise ValueError(code)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _encode(value: object) -> bytes:
    return (
        json.dumps(
            value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":")
        )
        + "\n"
    ).encode()


def _unique(pairs: list[tuple[str, object]]) -> dict:
    _require(len(dict(pairs)) == len(pairs), "duplicate-field")
    return dict(pairs)


def _pinned(path: Path, digest: str) -> object:
    _require(not path.is_symlink() and path.is_file(), "missing-input")
    data = path.read_bytes()
    _require(_sha(data) == digest, "input-digest")
    return json.loads(data.decode("utf-8"), object_pairs_hook=_unique)


def _elements(path: Path, digest: str) -> "TLE":
    from sgp4.earth_gravity import wgs72
    from sgp4.io import twoline2rv, verify_checksum

    from generator.manifest import utcnow_iso
    from generator.orbit import TLE

    document = _pinned(path, digest)
    _require(
        isinstance(document, dict) and set(document) == {"source", "epoch", "line1", "line2"},
        "element-fields",
    )
    _require(document["source"] == "celestrak", "element-source")
    first, second = document["line1"], document["line2"]
    for number, line in enumerate((first, second), 1):
        _require(
            isinstance(line, str)
            and re.fullmatch(r"[ -~]{68}[0-9]", line)
            and line.startswith(f"{number} 25544"),
            "invalid-iss-line",
        )
    try:
        verify_checksum(first, second)
        parsed = twoline2rv(first, second, wgs72)
        tle = TLE.from_text(first + "\n" + second)
    except (ValueError, OverflowError, IndexError, ZeroDivisionError) as error:
        raise ValueError("invalid-elements") from error
    _require(
        parsed.satnum == 25544
        and 0 <= parsed.ecco < 1
        and 0 < parsed.inclo < math.pi
        and parsed.no_kozai > 0,
        "invalid-elements",
    )
    _require(
        document["epoch"] == utcnow_iso(tle.epoch) and tle.epoch.strftime("%y%j") == first[18:23],
        "element-epoch",
    )
    return tle


def _targets() -> list:
    targets = _pinned(PUBLIC_TARGETS, TARGETS_SHA256)
    _require(isinstance(targets, list) and targets, "empty-catalogue")
    fields = {
        "id",
        "name",
        "geom",
        "priority",
        "regime",
        "tier",
        "category",
        "notes",
        "caption_hook",
    }
    ids = set()
    for t in targets:
        _require(isinstance(t, dict) and set(t) <= fields, "unexpected-target-field")
        _require(
            all(isinstance(t.get(k), str) and t[k].strip() for k in ("id", "name"))
            and t["id"] not in ids,
            "target-identity",
        )
        ids.add(t["id"])
        _require(
            t.get("regime") in ("day", "night", "terminator", "any")
            and type(t.get("priority")) is int
            and 1 <= t["priority"] <= 5,
            "target-policy",
        )
        _require(
            ("tier" not in t or type(t["tier"]) is int)
            and all(isinstance(t[k], str) for k in ("notes", "caption_hook", "category") if k in t),
            "target-metadata",
        )
        geom = t.get("geom")
        _require(
            isinstance(geom, dict)
            and set(geom) == {"type", "lat", "lon"}
            and geom["type"] == "point"
            and type(geom["lat"]) in (float, int)
            and type(geom["lon"]) in (float, int)
            and -90 <= geom["lat"] <= 90
            and -180 <= geom["lon"] <= 180,
            "target-geometry",
        )
    return targets


def _entry(path: str, data: bytes) -> dict:
    return {"path": path, "bytes": len(data), "sha256": _sha(data)}


def files(elements: Path, digest: str, generated_at: str) -> dict[str, bytes]:
    """Return exactly one immutable, content-addressed public generation."""
    from generator.manifest import utcnow_iso
    from generator.orbit import (
        fit_iss_polynomial,
        freshness_factor,
        sample_track_points,
        tle_age_hours,
    )

    now = datetime.fromisoformat(generated_at)
    _require(
        generated_at.endswith("Z") and now.microsecond == 0 and generated_at == utcnow_iso(now),
        "invalid-generation-time",
    )
    tle = _elements(elements, digest)
    age = tle_age_hours(tle, now)
    _require(age >= 0, "future-elements")
    track = {
        "iss_polynomial": fit_iss_polynomial(tle, now, minutes=120),
        "track_points": sample_track_points(tle, now, minutes=372, step_seconds=30),
        "tle": {"line1": tle.line1, "line2": tle.line2},
        "tle_epoch": utcnow_iso(tle.epoch),
        "tle_age_hours": age,
        "tle_freshness_factor": freshness_factor(age),
    }
    bodies = {key: _encode([]) for key in EMPTY}
    bodies["track"] = _encode(track)
    bodies["targets"] = _encode(_targets())
    version = "baseline-" + _sha(_encode({key: _sha(body) for key, body in bodies.items()}))
    refs = {key: _entry(f"v/{version}/{key}.json", body) for key, body in bodies.items()}
    manifest = {
        "version": version,
        "generated_at": generated_at,
        "tle_epoch": track["tle_epoch"],
        "cloud_composite_hour": "",
        "target_data_version": refs["targets"]["sha256"],
        "build_version": "baseline-1",
        "freshness": {"tle_hours": age, "cloud_hours": 0, "ok": False},
        "artifacts": refs,
    }
    snapshot = {
        "manifest": manifest,
        "track": track,
        "status": None,
        "top5": [],
        "top_24h": [],
        "savedAt": int(now.timestamp()) * 1000,
    }
    output = {refs[key]["path"]: body for key, body in bodies.items()}
    output["manifest.json"] = _encode(manifest)
    output["snapshot.json"] = _encode(snapshot)
    output["index.json"] = _encode(
        {
            "schema": 1,
            "elements_sha256": digest,
            "startup": {"kind": "public", "snapshotVersion": version},
            "snapshot": _entry("snapshot.json", output["snapshot.json"]),
            "routes": {
                "/" + path: _entry(path, body)
                for path, body in output.items()
                if path != "snapshot.json"
            },
        }
    )
    return output


def verify(directory: Path, expected: dict[str, bytes]) -> None:
    files_on_disk = set()
    _require(directory.is_dir() and not directory.is_symlink(), "invalid-directory")
    for path in directory.rglob("*"):
        _require(not path.is_symlink(), "unexpected-link")
        relative = path.relative_to(directory).as_posix()
        if path.is_dir():
            _require(
                any(name.startswith(relative + "/") for name in expected), "unexpected-directory"
            )
            continue
        _require(
            relative in expected and path.is_file() and path.read_bytes() == expected[relative],
            "unexpected-content",
        )
        files_on_disk.add(relative)
    _require(files_on_disk == expected.keys(), "missing-file")


def build(elements: Path, digest: str, generated_at: str, output: Path) -> str:
    _require(not output.exists() and not output.is_symlink(), "output-exists")
    expected = files(elements, digest, generated_at)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".baseline-") as tmp:
        stage = Path(tmp)
        for path, data in expected.items():
            dest = stage / path
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_bytes(data)
        verify(stage, expected)
        stage.rename(output)
    return _sha(expected["index.json"])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--elements", type=Path, required=True)
    parser.add_argument("--elements-sha256", required=True)
    parser.add_argument("--generated-at", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    try:
        inputs = args.elements, args.elements_sha256, args.generated_at
        if args.verify:
            expected = files(*inputs)
            verify(args.output, expected)
            digest = _sha(expected["index.json"])
        else:
            digest = build(*inputs, args.output)
    except (OSError, ValueError, ArithmeticError, RuntimeError):
        print("Public baseline verification failed", file=sys.stderr)
        return 1
    print(digest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
