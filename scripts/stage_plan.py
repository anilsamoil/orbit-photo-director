"""Snapshot the verified artifacts of one tick for the two additive publishers."""

import hashlib
import json
import os
import re
import shutil
import sys
from copy import deepcopy
from pathlib import Path


def stage(out: Path, stage_dir: Path, *, forecast: bool) -> str:
    public = json.loads((out / "manifest.json").read_bytes())
    version = public["version"]
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", version):
        raise ValueError("invalid plan version")
    if "protected_plan" in public:
        raise ValueError("only the publisher can declare a website-only plan")

    # A stock tick can follow a protected tick. An older pointer is inert
    # only if this version has no candidate descriptors or private files.
    folder = out / "v" / version
    protected_path = out / "protected/manifest.json"
    has_candidates = "ios_passes" in public["artifacts"] or any(
        os.path.lexists(path) for path in (folder / "private", folder / "ios_passes.json")
    )
    guarded = False
    if has_candidates or os.path.lexists(protected_path.parent):
        if protected_path.resolve() != protected_path.absolute():
            raise ValueError("protected manifest symlink")
        protected = json.loads(protected_path.read_bytes())
        prior = protected["version"]
        guarded = prior == version
        if not guarded and (
            has_candidates or not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", prior) or prior > version
        ):
            raise ValueError("inconsistent plan version")
    if not guarded:
        public["protected_plan"] = False
        protected = deepcopy(public)
    if not forecast:
        for manifest in (public, protected):
            manifest.pop("forecast_clouds", None)

    shared = public["artifacts"]
    private = protected["artifacts"]
    expected = deepcopy(public)
    for name, block in private.get("profiles", {}).items():
        if "ios_passes" in block:
            entry = block["ios_passes"]
            if (
                not re.fullmatch("[a-z0-9][a-z0-9-]{0,31}", name)
                or entry["path"] != f"v/{version}/private/{name}/ios_passes.json"
            ):
                raise ValueError("unexpected private plan path")
            profiles = expected["artifacts"].setdefault("profiles", {})
            profiles.setdefault(name, {})["ios_passes"] = entry
    if expected != protected:
        raise ValueError("protected and public plan disagree")

    def copy_verified(entry: dict, *, personal: bool) -> None:
        path = entry["path"]
        if not personal and (
            not re.fullmatch(rf"v/{version}/[A-Za-z0-9_.-]+", path)
            or Path(path).name.startswith("ios_passes_")
        ):
            raise ValueError("unexpected public artifact path")
        source = out / path
        if source.resolve() != source.absolute() or not source.is_file():
            raise ValueError("missing artifact or symlink")
        dest = (stage_dir / "protected" if personal else stage_dir) / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        if (
            dest.stat().st_size != entry["bytes"]
            or hashlib.sha256(dest.read_bytes()).hexdigest() != entry["sha256"]
        ):
            raise ValueError("artifact byte length or digest mismatch")

    for key, entry in shared.items():
        if key != "profiles":
            copy_verified(entry, personal=False)
    for block in shared.get("profiles", {}).values():
        if "ios_passes" in block:
            raise ValueError("private descriptor in public plan")
        for entry in block.values():
            copy_verified(entry, personal=False)
    for block in private.get("profiles", {}).values():
        if "ios_passes" in block:
            copy_verified(block["ios_passes"], personal=True)

    if "forecast_clouds" in public:
        index = public["forecast_clouds"]
        prefix = index["prefix"]
        if not re.fullmatch(r"clouds-fcst/[0-9]{8}T[0-9]{6}Z", prefix):
            raise ValueError("invalid forecast prefix")
        if (
            json.loads((out / prefix / "index.json").read_bytes()) != index
            or not index["valid_times"]
        ):
            raise ValueError("missing forecast run")
        (stage_dir / prefix).mkdir(parents=True)
        (stage_dir / prefix / "index.json").write_text(json.dumps(index, indent=2))
        for when in index["valid_times"]:
            frame = when.replace("-", "").replace(":", "")
            if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", frame):
                raise ValueError("invalid forecast time")
            for zoom in range(index["max_zoom"] + 1):
                for x in range(2**zoom):
                    for y in range(2**zoom):
                        tile = Path(prefix, frame, str(zoom), str(x), f"{y}.png")
                        source = out / tile
                        if source.resolve() != source.absolute() or not source.is_file():
                            raise ValueError("missing forecast tile or symlink")
                        (stage_dir / tile).parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(source, stage_dir / tile)
        (stage_dir / "forecast").write_text(prefix)

    (stage_dir / "protected").mkdir(exist_ok=True)
    if guarded:
        (stage_dir / "protected/manifest.json").write_text(
            json.dumps(protected, sort_keys=True, indent=2)
        )
    else:
        (stage_dir / "website_only").touch()
    (stage_dir / "manifest.json").write_text(json.dumps(public, sort_keys=True, indent=2))
    return version


if __name__ == "__main__":
    print(stage(Path(sys.argv[1]).resolve(), Path(sys.argv[2]), forecast=sys.argv[3] == "rclone"))
