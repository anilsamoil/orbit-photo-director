"""Build the signed-out web and native inputs for the App target."""

import argparse
import json
import plistlib
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from app.baseline.archive import verify_archive
from app.baseline.package import ROOT, package, verify_package
from app.tiles import stage as map_stage
from app.tiles.errors import PackError


def stage(
    elements: Path,
    digest: str,
    generated_at: str,
    *,
    verify: bool,
    map_archive: Path | None = None,
    archive: Path | None = None,
) -> None:
    if archive is not None and (not verify or map_archive is None):
        raise ValueError("archive-requires-verified-map")
    project = ROOT / "app/ios/App/App"
    output = project / "public-offline"
    with tempfile.TemporaryDirectory() as tmp:
        fresh = Path(tmp) / "offline"
        package(elements, digest, generated_at, fresh, verify_only=False)
        info = plistlib.loads((project / "Info.plist").read_bytes())
        info.pop("SNAPMapSHA256", None)
        if map_archive is not None:
            resources = fresh / "Resources"
            map_stage.stage(map_archive, resources / "maps")
            lock = json.loads(map_stage._reviewed(map_stage.LOCK, map_stage.LOCK_SHA256))
            pins = {asset["path"]: asset["sha256"] for asset in lock["assets"]}
            info["SNAPMapSHA256"] = pins
            (resources / "maps.sha256").write_text(
                "".join(f"{pins[name]}  {name}\n" for name in sorted(pins)), encoding="ascii"
            )
        info.pop("UIMainStoryboardFile", None)
        info.pop("UILaunchStoryboardName", None)
        info["UILaunchScreen"] = {"UIColorName": "PlannerBackground"}
        scenes = info["UIApplicationSceneManifest"]["UISceneConfigurations"]
        for scene in scenes["UIWindowSceneSessionRoleApplication"]:
            scene.pop("UISceneStoryboardFile", None)
        (fresh / "Info.plist").write_bytes(plistlib.dumps(info, sort_keys=False))
        if verify:
            verify_package(fresh, output)
            if archive is not None:
                verify_archive(fresh, archive)
            return
        subprocess.run(  # noqa: S603
            [sys.executable, ROOT / "app/scripts/prepare-ios.py"],
            check=True,
            capture_output=True,
        )
        if output.is_symlink() or (output.exists() and not output.is_dir()):
            raise ValueError("unexpected offline output")
        with tempfile.TemporaryDirectory(dir=project) as local:
            staged = Path(local) / "new"
            old = Path(local) / "old"
            shutil.copytree(fresh, staged)
            verify_package(fresh, staged)
            if output.exists():
                output.rename(old)
            try:
                staged.rename(output)
            except OSError:
                if old.exists():
                    old.rename(output)
                raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--elements", type=Path, required=True)
    parser.add_argument("--elements-sha256", required=True)
    parser.add_argument("--generated-at", required=True)
    parser.add_argument("--map-archive", type=Path, help="Reviewed six-file baseline ZIP")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--archive", type=Path, help="Check a device App archive with the map")
    args = parser.parse_args()
    try:
        stage(
            args.elements,
            args.elements_sha256,
            args.generated_at,
            verify=args.verify,
            map_archive=args.map_archive,
            archive=args.archive,
        )
    except (OSError, ValueError, PackError, zipfile.BadZipFile, subprocess.CalledProcessError):
        operation = "archive verification" if args.archive else "preparation"
        print(f"Offline app {operation} failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
