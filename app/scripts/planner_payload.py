"""Transfer a verified SNAP_OFFLINE build between clean checkouts of the same run.

Pass the SHA-256 printed by package via a trusted job output, separately from
the artifact. Restore and verify run in the receiving checkout with Python 3.11+.
The builder's ordinary public/ placeholder never crosses this boundary.
"""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from app.tiles import stage as maps  # noqa: E402
from app.tiles.errors import PackError  # noqa: E402

PROJECT = ROOT / "app/ios/App/App"
ASSETS = ("public-offline", "capacitor.config.json", "config.xml")
MANIFEST = "planner-manifest.json"


def require(valid: object, reason: str) -> None:
    if not valid:
        raise ValueError(reason)


def check_source(source: str) -> None:
    git = shutil.which("git")
    if not git:
        raise ValueError("missing-git")

    def read(*args: str) -> str:
        return subprocess.run(  # noqa: S603
            [git, *args], cwd=ROOT, check=True, text=True, capture_output=True
        ).stdout.strip()

    require(
        re.fullmatch("[a-f0-9]{40}", source) and read("rev-parse", "HEAD") == source,
        "unexpected-source",
    )
    require(not read("status", "--porcelain", "--untracked-files=all"), "dirty-source")
    require(PROJECT.resolve() == PROJECT and PROJECT.is_dir(), "invalid-project")


def identity(args: argparse.Namespace) -> dict:
    for value in (args.run_id, args.attempt):
        require(re.fullmatch("[1-9][0-9]*", value), "invalid-run")
    require(re.fullmatch("[a-f0-9]{64}", args.elements_sha256), "invalid-elements-pin")
    require(
        datetime.fromisoformat(args.generated_at).strftime("%Y-%m-%dT%H:%M:%SZ")
        == args.generated_at,
        "invalid-build-time",
    )
    return {
        "schema": 1,
        "source": args.source,
        "run_id": args.run_id,
        "attempt": args.attempt,
        "generated_at": args.generated_at,
        "elements_sha256": args.elements_sha256,
        "map_sha256": maps.ARCHIVE_SHA256,
    }


def manifest(directory: Path, build: dict) -> bytes:
    files = {}

    def record(path: Path) -> None:
        require(not path.is_symlink() and path.name != "__g1", "unexpected-asset")
        if path.is_dir():
            children = list(path.iterdir())
            require(children, "empty-directory")
            for child in children:
                record(child)
        else:
            require(path.is_file() and path.stat().st_nlink == 1, "invalid-file")
            with path.open("rb") as stream:
                files[path.relative_to(directory).as_posix()] = hashlib.file_digest(
                    stream, "sha256"
                ).hexdigest()

    for name in ASSETS:
        record(directory / name)
    return (json.dumps({**build, "files": files}, sort_keys=True) + "\n").encode()


def check_planner(directory: Path, build: dict) -> None:
    offline = directory / "public-offline"
    resources = offline / "Resources"
    native = resources / "dist-ios-native"
    index = json.loads((native / "baseline/index.json").read_bytes())
    plan = json.loads((native / "baseline/manifest.json").read_bytes())
    require(
        index["elements_sha256"] == build["elements_sha256"]
        and index["startup"] == {"kind": "public", "snapshotVersion": plan["version"]}
        and plan["generated_at"] == build["generated_at"],
        "wrong-public-generation",
    )
    epoch = datetime.fromisoformat(plan["tle_epoch"])
    now = datetime.now(UTC)
    require(
        epoch <= datetime.fromisoformat(build["generated_at"]) <= now
        and now - epoch < timedelta(hours=48),
        "orbit-outside-build-window",
    )
    pin = hashlib.sha256((native / "inventory.json").read_bytes()).hexdigest()
    require(
        (offline / "PublicBuild.swift").read_bytes()
        == f'enum PublicBuild {{\n  static let inventorySHA256 = "{pin}"\n}}\n'.encode(),
        "unexpected-compiled-source",
    )
    config = (ROOT / "app/capacitor.config.json").read_bytes()
    widget = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<widget id="{json.loads(config)["appId"]}" version="1.0.0" '
        'xmlns="http://www.w3.org/ns/widgets"/>\n'
    ).encode()
    entry = (resources / "dist-ios/index.html").read_bytes()
    require(
        entry
        and entry != (ROOT / "app/www/index.html").read_bytes()
        and (resources / "routes.json").read_bytes()
        == (ROOT / "frontend/src/host/routes.json").read_bytes()
        and (directory / "capacitor.config.json").read_bytes() == config
        and (directory / "config.xml").read_bytes() == widget,
        "wrong-project-resource",
    )
    maps.verify(resources / "maps")


def copy_assets(source: Path, destination: Path) -> None:
    shutil.copytree(source / "public-offline", destination / "public-offline", symlinks=True)
    for name in ASSETS[1:]:
        with (source / name).open("rb") as src, (destination / name).open("xb") as dst:
            shutil.copyfileobj(src, dst)


def check_artifact(artifact: Path, build: dict, digest: str) -> bytes:
    require(artifact.is_dir() and not artifact.is_symlink(), "invalid-artifact")
    require({path.name for path in artifact.iterdir()} == {*ASSETS, MANIFEST}, "artifact-members")
    receipt = artifact / MANIFEST
    require(
        receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_nlink == 1,
        "invalid-manifest",
    )
    data = manifest(artifact, build)
    require(
        hashlib.sha256(data).hexdigest() == digest and receipt.read_bytes() == data,
        "payload-mismatch",
    )
    check_planner(artifact, build)
    return data


def run(args: argparse.Namespace) -> str:
    check_source(args.source)
    build = identity(args)
    artifact = args.artifact
    require(not artifact.resolve().is_relative_to(ROOT), "artifact-in-source")
    forbidden = ["public", "public-proof", "HostProof-Info.plist"]
    if args.action != "verify":
        forbidden.extend(ASSETS)
    for name in forbidden:
        path = PROJECT / name
        require(not path.exists() and not path.is_symlink(), "existing-project-assets")

    if args.action == "package":
        from app.baseline.prepare_ios import stage

        require(not artifact.exists() and not artifact.is_symlink(), "existing-artifact")
        inputs = args.elements, args.elements_sha256, args.generated_at
        stage(*inputs, map_archive=args.map_archive, verify=False)
        data = manifest(PROJECT, build)
        stage(*inputs, map_archive=args.map_archive, verify=True)
        check_source(args.source)
        check_planner(PROJECT, build)
        digest = hashlib.sha256(data).hexdigest()
        artifact.mkdir()
        copy_assets(PROJECT, artifact)
        (artifact / MANIFEST).write_bytes(data)
        check_artifact(artifact, build, digest)
        return digest

    data = check_artifact(artifact, build, args.manifest_sha256)
    if args.action == "restore":
        copy_assets(artifact, PROJECT)
    require(manifest(PROJECT, build) == data, "restored-payload-mismatch")
    return args.manifest_sha256


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("package", "restore", "verify"):
        command = commands.add_parser(action)
        command.add_argument("--artifact", type=Path, required=True)
        for name in ("source", "run-id", "attempt", "generated-at", "elements-sha256"):
            command.add_argument("--" + name, required=True)
        if action == "package":
            command.add_argument("--elements", type=Path, required=True)
            command.add_argument("--map-archive", type=Path, required=True)
        else:
            command.add_argument("--manifest-sha256", required=True)
    args = parser.parse_args()
    try:
        print(run(args))
    except (ValueError, OSError, TypeError, KeyError, PackError, subprocess.CalledProcessError):
        print(f"Planner payload {args.action} failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
