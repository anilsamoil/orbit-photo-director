"""Capture the W-40(a) candidate pool in an isolated launcher process.

The ordinary generator entry points do not import this adapter. A guarded
launcher supplies an isolated output directory and owns the input policy.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from generator import manifest

if TYPE_CHECKING:
    from generator.config import Settings


def profile_plan_path(out_dir: Path, version: str, profile_name: str) -> Path:
    if not re.fullmatch("[a-z0-9][a-z0-9-]{0,31}", profile_name):
        raise ValueError("invalid profile name")
    return out_dir / "v" / version / "private" / profile_name / "ios_passes.json"


def authorize_profile_plan(caller: str | None, requested: str) -> bool:
    return caller is not None and caller == requested


def ios_candidate_passes(
    passes: list[dict[str, Any]], *, provenance: str = "public-catalog",
) -> list[dict[str, Any]]:
    """Stamp provenance per view, including private overrides of shared target IDs."""
    ground = [
        p for p in passes
        if not p.get("launch") and not str(p.get("target_id", "")).startswith("launch:")
    ]
    ordered = sorted(ground, key=lambda p: p.get("closest_approach", ""))
    return [{**p, "provenance": provenance} for p in ordered]


def write_manifest(
    out_dir: Path,
    version: str,
    generated_at: datetime,
    tle_epoch: datetime,
    cloud_composite_hour: datetime,
    target_data_version: str,
    build_version: str,
    artifacts: dict[str, Path],
    *,
    profile_artifacts: dict[str, dict[str, Path]] | None = None,
    forecast_clouds: dict[str, Any] | None = None,
) -> Path:
    """Give the website writer only flat files. Add private plans to its protected copy."""
    folder = out_dir / "v" / version
    shared: dict[str, dict[str, Path]] = {}
    personal: dict[str, dict[str, Any]] = {}
    for name, files in (profile_artifacts or {}).items():
        visible = dict(files)
        path = visible.pop("ios_passes", None)
        if path is not None:
            if path != profile_plan_path(out_dir, version, name):
                raise ValueError("unexpected private plan path")
            personal[name] = {
                "path": path.relative_to(out_dir).as_posix(),
                "sha256": manifest.hash_file(path),
                "bytes": path.stat().st_size,
            }
        if visible:
            shared[name] = visible

    for block in (artifacts, *shared.values()):
        if any(path.parent != folder for path in block.values()):
            raise ValueError("unexpected public artifact path")
    public = manifest.write_manifest(
        out_dir, version, generated_at, tle_epoch, cloud_composite_hour,
        target_data_version, build_version, artifacts, profile_artifacts=shared,
        forecast_clouds=forecast_clouds,
    )
    protected = json.loads(public.read_bytes())
    for name, entry in personal.items():
        profiles = protected["artifacts"].setdefault("profiles", {})
        profiles.setdefault(name, {})["ios_passes"] = entry
    pointer = out_dir / "protected/manifest.json"
    pointer.parent.mkdir(exist_ok=True)
    temporary = pointer.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(protected, indent=2, sort_keys=True))
    temporary.replace(pointer)
    return public


def run_tick(settings: Settings, now: datetime | None = None) -> dict[str, Any]:
    """Run in a dedicated, single-tick process. Never install these hooks in the daemon."""
    from generator import main

    settings.out_dir.mkdir(parents=True)
    original_view = main._write_view_artifacts
    original_manifest = main.write_manifest
    canonical: Path | None = None

    def capture(**view: Any) -> dict[str, Path]:
        nonlocal canonical
        name = view["profile_name"]
        candidates = ios_candidate_passes(
            view["all_passes"], provenance="account" if name is not None else "public-catalog",
        )
        paths = original_view(**view)
        if name is None:
            canonical = view["v_dir"] / "ios_passes.json"
            path = canonical
        else:
            path = profile_plan_path(settings.out_dir, view["version"], name)
            path.parent.mkdir(parents=True, exist_ok=True)
            paths["ios_passes"] = path
        path.write_text(json.dumps(candidates, indent=2))
        return paths

    def project(*, artifacts: dict[str, Path], **tick: Any) -> Path:
        if canonical is None:
            raise ValueError("missing canonical candidate pool")
        return write_manifest(artifacts={**artifacts, "ios_passes": canonical}, **tick)

    main._write_view_artifacts = capture
    main.write_manifest = project
    try:
        return main.run_tick(settings, now)
    finally:
        main._write_view_artifacts = original_view
        main.write_manifest = original_manifest
