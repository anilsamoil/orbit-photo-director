"""Stage or verify the unsigned signed-out iOS resources from a clean local build."""

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from app.baseline.build import verify

ROOT = Path(__file__).resolve().parents[2]
BUILD_INPUTS = (
    "VERSION",
    "targets.json",
    "app/CAPACITOR-LICENSE",
    "app/licenses",
    "app/baseline/__init__.py",
    "app/baseline/build.py",
    "generator/__init__.py",
    "generator/manifest.py",
    "generator/orbit.py",
    "frontend/index.html",
    "frontend/package.json",
    "frontend/tsconfig.json",
    "frontend/vite.config.ts",
    "frontend/scripts",
    "frontend/src",
    "frontend/test",
    ".cursor/skills/verify-opd/scripts/drive.d.mts",
    "frontend/public/fonts",
    "frontend/public/glyphs",
    "frontend/public/ne_110m_coastline.geojson",
)


def _copy(source: Path, dest: Path) -> None:
    if source.is_symlink():
        raise ValueError("linked-source")
    if source.is_dir():
        for item in source.iterdir():
            _copy(item, dest / item.name)
    elif source.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
    else:
        raise ValueError("invalid-source")


def _run(tool: str, *args: str | Path, **options) -> None:
    binary = shutil.which(tool)
    if not binary:
        raise ValueError("missing-build-tool")
    subprocess.run(  # noqa: S603
        [binary, *args], check=True, capture_output=True, **options
    )


def _build(work: Path, elements: Path, digest: str, generated_at: str) -> Path:
    for path in BUILD_INPUTS:
        _copy(ROOT / path, work / path)
    frontend = work / "frontend"
    (frontend / "node_modules").symlink_to(ROOT / "frontend/node_modules")
    _run(
        "bun",
        "--no-install",
        "run",
        "build:ios",
        cwd=frontend,
        env={
            **os.environ,
            "OPD_IOS_ELEMENTS": str(elements.absolute()),
            "OPD_IOS_ELEMENTS_SHA256": digest,
            "OPD_IOS_GENERATED_AT": generated_at,
        },
    )
    stage = work / "package"
    _assemble(frontend, stage)
    generated = stage / "PublicBuild.swift"
    checker = work / "check"
    _run(
        "swiftc",
        "-j",
        "1",
        "-whole-module-optimization",
        "-parse-as-library",
        *sorted((ROOT / "app/OPDKit/Sources/OPDKit").glob("*.swift")),
        ROOT / "app/baseline/check_package.swift",
        generated,
        "-o",
        checker,
    )
    _run(str(checker), stage / "Resources")
    return stage


def _assemble(frontend: Path, stage: Path) -> None:
    resources = stage / "Resources"
    resources.mkdir(parents=True)
    for name in ("dist-ios", "dist-ios-native"):
        (frontend / name).rename(resources / name)
    _copy(frontend / "src/host/routes.json", resources / "routes.json")
    inventory = (resources / "dist-ios-native/inventory.json").read_bytes()
    pin = hashlib.sha256(inventory).hexdigest()
    generated = stage / "PublicBuild.swift"
    generated.write_bytes(
        f'enum PublicBuild {{\n  static let inventorySHA256 = "{pin}"\n}}\n'.encode()
    )


def verify_package(stage: Path, output: Path) -> None:
    expected = {
        file.relative_to(stage).as_posix(): file.read_bytes()
        for file in stage.rglob("*")
        if file.is_file()
    }
    verify(output, expected)


def package(
    elements: Path, digest: str, generated_at: str, output: Path, *, verify_only: bool
) -> None:
    if output.resolve().is_relative_to(ROOT):
        raise ValueError("output-in-source")
    if output.is_symlink() or (output.exists() and not verify_only):
        raise ValueError("invalid-output")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".package-") as tmp:
        stage = _build(Path(tmp), elements, digest, generated_at)
        if verify_only:
            verify_package(stage, output)
        else:
            stage.rename(output)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--elements", type=Path, required=True)
    parser.add_argument("--elements-sha256", required=True)
    parser.add_argument("--generated-at", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    try:
        package(
            args.elements,
            args.elements_sha256,
            args.generated_at,
            args.output,
            verify_only=args.verify,
        )
    except (OSError, ValueError, subprocess.CalledProcessError):
        print("Unsigned iOS package verification failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
