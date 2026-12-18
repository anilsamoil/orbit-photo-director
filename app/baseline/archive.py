"""Compare a device App archive with a freshly rebuilt offline planner and map."""

import hashlib
import os
import plistlib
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


def verify_archive(stage: Path, archive: Path) -> None:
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
    for field in ("CFBundleIdentifier", "CFBundleVersion", "CFBundleShortVersionString"):
        _require(info.get(field) and info[field] == properties.get(field), "wrong-archive-version")

    expected = _info(stage)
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
