"""Compare a device App archive with a freshly rebuilt offline planner and map."""

import argparse
import hashlib
import os
import plistlib
import sys
from pathlib import Path
from struct import unpack_from
from xml.parsers.expat import ExpatError

from app.baseline.build import _require, verify
from app.baseline.package import verify_package


def _read(path: Path) -> bytes:
    _require(not path.is_symlink() and path.is_file(), "invalid-archive-file")
    return path.read_bytes()


def _info(root: Path, name: str = "Info.plist") -> dict:
    try:
        data = plistlib.loads(_read(root / name))
    except (plistlib.InvalidFileException, ExpatError, OverflowError) as error:
        raise ValueError("invalid-archive-plist") from error
    _require(isinstance(data, dict), "invalid-archive-plist")
    return data


def _verify_privacy(app: Path) -> None:
    manifest = _info(app, "PrivacyInfo.xcprivacy")
    expected = {
        "NSPrivacyTracking": False,
        "NSPrivacyCollectedDataTypes": [],
        "NSPrivacyAccessedAPITypes": [
            {
                "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryFileTimestamp",
                "NSPrivacyAccessedAPITypeReasons": ["C617.1"],
            }
        ],
    }
    # Python compares plist integer zero equal to False.
    _require(
        manifest.get("NSPrivacyTracking") is False and manifest == expected,
        "wrong-offline-privacy-manifest",
    )


def verify_archive(stage: Path, archive: Path) -> dict:
    products = archive / "Products"
    applications = products / "Applications"
    app = applications / "App.app"
    for folder in (archive, products, applications, app):
        _require(not folder.is_symlink() and folder.is_dir(), "invalid-archive-directory")
    _require(list(applications.iterdir()) == [app], "unexpected-archive-product")

    metadata = _info(archive)
    properties = metadata.get("ApplicationProperties")
    _require(
        metadata.get("SchemeName") == "App"
        and isinstance(properties, dict)
        and properties.get("ApplicationPath") == "Applications/App.app"
        and properties.get("Architectures") == ["arm64"],
        "wrong-archive-scheme-or-product",
    )
    info = verify_app(stage, app)
    for field in ("CFBundleIdentifier", "CFBundleVersion", "CFBundleShortVersionString"):
        _require(info.get(field) and info[field] == properties.get(field), "wrong-archive-version")
    return info


def verify_app(stage: Path, app: Path) -> dict:
    _require(app.is_dir() and not app.is_symlink(), "invalid-app-directory")
    _verify_privacy(app)
    info = _info(app)
    _require(
        info.get("CFBundleIdentifier") == "dev.astroanil.snap"
        and info.get("CFBundleExecutable") == "App"
        and info.get("DTPlatformName") == "iphoneos"
        and info.get("UIDeviceFamily") == [1, 2]
        and info.get("CAPACITOR_DEBUG") == "",
        "wrong-device-app",
    )

    expected = _info(stage)

    def launch(settings: dict) -> dict:
        return {key: value for key, value in settings.items() if key.startswith("UILaunch")}

    _require(launch(info) == launch(expected), "wrong-planner-launch")
    scenes = expected["UIApplicationSceneManifest"]
    entries = scenes["UISceneConfigurations"]["UIWindowSceneSessionRoleApplication"]
    delegate = entries[0]["UISceneDelegateClassName"]
    entries[0]["UISceneDelegateClassName"] = delegate.replace("$(PRODUCT_MODULE_NAME)", "App")
    _require(
        "UIMainStoryboardFile" not in info and info.get("UIApplicationSceneManifest") == scenes,
        "wrong-planner-scene",
    )
    _require(
        expected.get("SNAPMapSHA256") and info.get("SNAPMapSHA256") == expected["SNAPMapSHA256"],
        "wrong-archive-map-pins",
    )

    resources = stage / "Resources"
    verify_package(resources / "dist-ios", app / "public")
    native = {
        file.relative_to(resources).as_posix(): file.read_bytes()
        for folder in ("maps", "dist-ios-native")
        for file in (resources / folder).rglob("*")
        if file.is_file()
    }
    native["routes.json"] = (resources / "routes.json").read_bytes()
    verify(app / "SNAPOffline", native)

    binary = app / "App"
    executable = _read(binary)
    pin = hashlib.sha256(native["dist-ios-native/inventory.json"]).hexdigest().encode("ascii")
    _require(
        os.access(binary, os.X_OK)
        and len(executable) >= 32
        and unpack_from("<II4xI", executable) == (0xFEEDFACF, 0x0100000C, 2)
        and pin + b"\x00" in executable,
        "wrong-device-executable-or-inventory",
    )
    return info


def verify_internal(args: argparse.Namespace) -> None:
    project = args.project
    stage = project / "public-offline"
    if args.archive:
        info = verify_archive(stage, args.archive)
        app = args.archive / "Products/Applications/App.app"
    else:
        app = args.app
        info = verify_app(stage, app)
    _require(
        args.version
        and info.get("CFBundleShortVersionString") == args.version
        and args.build
        and info.get("CFBundleVersion") == args.build,
        "unexpected-release-version",
    )
    _require(info.get("ITSAppUsesNonExemptEncryption") is False, "wrong-export-declaration")
    for name in ("capacitor.config.json", "config.xml"):
        _require(_read(project / name) == _read(app / name), "wrong-capacitor-resource")
    for destination in ("export", "upload"):
        options = _info(args.options, f"{destination}.plist")
        _require(
            options.get("method") == "app-store-connect"
            and options.get("destination") == destination
            and options.get("manageAppVersionAndBuildNumber") is False
            and options.get("testFlightInternalTestingOnly") is True,
            "wrong-internal-options",
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check the restored internal planner build")
    parser.add_argument("--project", required=True, type=Path)
    product = parser.add_mutually_exclusive_group(required=True)
    product.add_argument("--archive", type=Path)
    product.add_argument("--app", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--options", required=True, type=Path)
    try:
        verify_internal(parser.parse_args(argv))
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
        print("Internal planner verification failed", file=sys.stderr)
        return 1
    print("Verified internal planner contents and distribution options")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
