"""Exercise archive verification with a synthetic App product and reviewed map fixture."""

import hashlib
import plistlib
import shutil
import sys
from pathlib import Path

import pytest

from app.baseline import prepare_ios
from app.baseline.test_map_archive import app_input as app_input
from tests.test_baseline_stage import pack as pack


@pytest.fixture
def candidate(pack, app_input, tmp_path, monkeypatch):
    archive = tmp_path / "SNAP.xcarchive"
    app = archive / "Products/Applications/App.app"
    app.mkdir(parents=True)
    manifest = Path(__file__).resolve().parents[1] / "app/ios/App/App/PrivacyInfo.xcprivacy"
    shutil.copyfile(manifest, app / manifest.name)
    stage = app_input(pack[0])
    resources = stage / "Resources"
    shutil.copytree(resources / "dist-ios", app / "public")
    native = app / "SNAPOffline"
    shutil.copytree(resources / "dist-ios-native", native / "dist-ios-native")
    shutil.copytree(resources / "maps", native / "maps")
    shutil.copyfile(resources / "routes.json", native / "routes.json")
    inventory = (native / "dist-ios-native/inventory.json").read_bytes()
    pin = hashlib.sha256(inventory).hexdigest().encode()
    header = bytes.fromhex("cffaedfe 0c000001 00000000 02000000")
    (app / "App").write_bytes(header + pin + b"\x00")
    (app / "App").chmod(0o755)
    properties = {
        "CFBundleIdentifier": "dev.astroanil.snap",
        "CFBundleVersion": "12",
        "CFBundleShortVersionString": "1.0",
    }
    info = plistlib.loads((stage / "Info.plist").read_bytes())
    scene = info["UIApplicationSceneManifest"]["UISceneConfigurations"]
    entry = scene["UIWindowSceneSessionRoleApplication"][0]
    entry["UISceneDelegateClassName"] = "App.SceneDelegate"
    info.update(
        properties,
        CFBundleExecutable="App",
        UIDeviceFamily=[1, 2],
        DTPlatformName="iphoneos",
        CAPACITOR_DEBUG="",
    )
    (app / "Info.plist").write_bytes(plistlib.dumps(info))
    properties.update(ApplicationPath="Applications/App.app", Architectures=["arm64"])
    (archive / "Info.plist").write_bytes(
        plistlib.dumps({"SchemeName": "App", "ApplicationProperties": properties})
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "prepare_ios",
            "--elements",
            "fixture",
            "--elements-sha256",
            "pin",
            "--generated-at",
            "now",
            "--verify",
            "--map-archive",
            str(pack[0]),
            "--archive",
            str(archive),
        ],
    )
    return app


def test_accepts_matching_device_app_and_still_checks_staging(candidate, tmp_path):
    assert prepare_ios.main() == 0
    (tmp_path / "app/ios/App/App/public-offline/Resources/routes.json").write_bytes(b"stale")
    assert prepare_ios.main() == 1


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("DTPlatformName", "iphonesimulator"),
        ("CAPACITOR_DEBUG", "true"),
        ("CFBundleVersion", "13"),
        ("CFBundleIdentifier", "wrong"),
        ("UIDeviceFamily", [1]),
        ("UIApplicationSceneManifest", {}),
        ("UIMainStoryboardFile", "Main"),
        ("SNAPMapSHA256", {}),
    ],
)
def test_rejects_wrong_archive_metadata(candidate, field, value):
    path = candidate / "Info.plist"
    info = plistlib.loads(path.read_bytes())
    info[field] = value
    path.write_bytes(plistlib.dumps(info))
    assert prepare_ios.main() == 1


def test_rejects_host_proof_scheme(candidate):
    path = candidate.parents[2] / "Info.plist"
    info = plistlib.loads(path.read_bytes())
    info["SchemeName"] = "HostProof"
    path.write_bytes(plistlib.dumps(info))
    assert prepare_ios.main() == 1


@pytest.mark.parametrize(
    "change",
    [
        "map",
        "partial",
        "web",
        "marker",
        "extra",
        "link",
        "binary",
        "sibling",
        "plist",
        "cpu",
        "product-link",
    ],
)
def test_rejects_incomplete_or_substituted_archive(candidate, change):
    native = candidate / "SNAPOffline"
    web = candidate / "public"
    if change == "map":
        next((native / "maps").iterdir()).write_bytes(b"wrong")
    elif change == "partial":
        (native / "routes.json").unlink()
    elif change == "web":
        (web / "index.html").write_bytes(b"placeholder")
    elif change == "marker":
        (web / "__g1").mkdir()
        (web / "__g1/build.json").write_bytes(b"{}")
    elif change == "extra":
        (native / "maps.sha256").touch()
    elif change == "link":
        native.rename(candidate / "other")
        native.symlink_to(candidate / "other")
    elif change == "binary":
        executable = candidate / "App"
        executable.write_bytes(executable.read_bytes()[:16] + b"0" * 64 + b"\x00")
    elif change == "cpu":
        executable = candidate / "App"
        binary = bytearray(executable.read_bytes())
        binary[4] = 7
        executable.write_bytes(binary)
    elif change == "product-link":
        products = candidate.parents[1]
        outside = products.with_name("outside")
        products.rename(outside)
        products.symlink_to(outside)
    elif change == "sibling":
        (candidate.parent / "Other.app").mkdir()
    else:
        (candidate / "Info.plist").write_bytes(b"<plist>")
    assert prepare_ios.main() == 1


@pytest.mark.parametrize("flag", ["--verify", "--map-archive"])
def test_archive_never_rebuilds_in_place_or_silently_omits_map(candidate, flag, tmp_path):
    index = sys.argv.index(flag)
    del sys.argv[index : index + (1 if flag == "--verify" else 2)]
    routes = tmp_path / "app/ios/App/App/public-offline/Resources/routes.json"
    routes.write_bytes(b"untouched")
    assert prepare_ios.main() == 1
    assert routes.read_bytes() == b"untouched"


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "link",
        "broken",
        "numeric",
        "tracking",
        "domains",
        "collection",
        "reason",
        "extra",
    ],
)
def test_rejects_wrong_app_privacy_manifest(candidate, change):
    path = candidate / "PrivacyInfo.xcprivacy"
    manifest = plistlib.loads(path.read_bytes())
    if change == "missing":
        path.unlink()
    elif change == "link":
        path.symlink_to(path.rename(candidate / "other"))
    elif change == "broken":
        path.write_bytes(b"<plist>")
    else:
        if change == "numeric":
            manifest["NSPrivacyTracking"] = 0
        elif change == "tracking":
            manifest["NSPrivacyTracking"] = True
        elif change == "domains":
            manifest["NSPrivacyTrackingDomains"] = []
        elif change == "collection":
            manifest["NSPrivacyCollectedDataTypes"] = [{}]
        elif change == "reason":
            manifest["NSPrivacyAccessedAPITypes"][0]["NSPrivacyAccessedAPITypeReasons"] = []
        else:
            manifest["NSPrivacyAccessedAPITypes"].append({})
        path.write_bytes(plistlib.dumps(manifest))
    assert prepare_ios.main() == 1


@pytest.fixture
def trial(candidate, tmp_path):
    project = tmp_path / "app/ios/App/App"
    for name in ("capacitor.config.json", "config.xml"):
        (project / name).write_text(name)
        (candidate / name).write_text(name)
    options = tmp_path / "options"
    options.mkdir()
    for destination in ("export", "upload"):
        data = {
            "method": "app-store-connect",
            "destination": destination,
            "manageAppVersionAndBuildNumber": False,
            "testFlightInternalTestingOnly": True,
        }
        (options / f"{destination}.plist").write_bytes(plistlib.dumps(data))
    return [
        "--project",
        str(project),
        "--version",
        "1.0",
        "--build",
        "12",
        "--options",
        str(options),
        "--archive",
        str(candidate.parents[2]),
    ]


def test_internal_readback_uses_only_the_standard_library(trial, candidate):
    import subprocess

    args = [sys.executable, "-B", "-S", "-m", "app.baseline.archive"]
    for product in (trial, [*trial[:-2], "--app", str(candidate)]):
        run = subprocess.run([*args, *product], capture_output=True, text=True)  # noqa: S603
        assert run.returncode == 0
        assert run.stdout.strip() == "Verified internal planner contents and distribution options"
        assert not run.stderr


@pytest.mark.parametrize("index,value", [(3, "1.1"), (5, "13"), (5, "")])
def test_reject_different_intended_version(trial, index, value):
    from app.baseline import archive

    trial[index] = value
    assert archive.main(trial) == 1


@pytest.mark.parametrize("name", ["config.xml", "capacitor.config.json"])
@pytest.mark.parametrize("change", ["different", "link", "missing"])
def test_reject_wrong_capacitor_resource(trial, candidate, name, change):
    from app.baseline import archive

    asset = candidate / name
    asset.unlink()
    if change == "different":
        asset.write_text("unreviewed host")
    elif change == "link":
        asset.symlink_to(Path(trial[1]) / name)
    assert archive.main(trial) == 1


@pytest.mark.parametrize("destination", ["export", "upload"])
@pytest.mark.parametrize(
    "field,value",
    [
        ("testFlightInternalTestingOnly", False),
        ("testFlightInternalTestingOnly", 1),
        ("testFlightInternalTestingOnly", None),
        ("method", "development"),
        ("manageAppVersionAndBuildNumber", True),
        ("manageAppVersionAndBuildNumber", 0),
        ("destination", "other"),
    ],
)
def test_reject_noninternal_delivery(trial, field, value, destination):
    from app.baseline import archive

    path = Path(trial[7]) / f"{destination}.plist"
    data = plistlib.loads(path.read_bytes())
    if value is None:
        del data[field]
    else:
        data[field] = value
    path.write_bytes(plistlib.dumps(data))
    assert archive.main(trial) == 1


@pytest.mark.parametrize("value", [0, True, None])
def test_reject_different_export_declaration(trial, candidate, value):
    from app.baseline import archive

    path = candidate / "Info.plist"
    info = plistlib.loads(path.read_bytes())
    key = "ITSAppUsesNonExemptEncryption"
    if value is None:
        del info[key]
    else:
        info[key] = value
    path.write_bytes(plistlib.dumps(info))
    assert archive.main(trial) == 1


@pytest.mark.parametrize("change", ["host", "placeholder", "map", "privacy", "scene"])
def test_exported_app_is_rechecked_independently(trial, candidate, change):
    from app.baseline import archive

    args = [*trial[:-2], "--app", str(candidate)]
    assert archive.main(args) == 0
    if change == "host":
        (candidate / "public/__g1").mkdir()
        (candidate / "public/__g1/build.json").write_bytes(b"{}")
    elif change == "placeholder":
        (candidate / "public/index.html").write_text("fixture")
    elif change == "map":
        next((candidate / "SNAPOffline/maps").iterdir()).unlink()
    elif change == "privacy":
        (candidate / "PrivacyInfo.xcprivacy").unlink()
    else:
        path = candidate / "Info.plist"
        info = plistlib.loads(path.read_bytes())
        info["UIMainStoryboardFile"] = "Main"
        path.write_bytes(plistlib.dumps(info))
    assert archive.main(args) == 1


@pytest.mark.parametrize("product", ["app", "archive"])
@pytest.mark.parametrize("wrong", ["storyboard", "color", "override", "ipad", "device", "empty"])
def test_reject_drift_from_the_prepared_launch_screen(trial, candidate, product, wrong):
    from app.baseline import archive

    if product == "app":
        trial = [*trial[:-2], "--app", str(candidate)]
    stage = Path(trial[1]) / "public-offline/Info.plist"
    plist = candidate / "Info.plist"
    for path in (stage, plist):
        info = plistlib.loads(path.read_bytes())
        info.pop("UILaunchStoryboardName", None)
        info["UILaunchScreen"] = {"UIColorName": "PlannerBackground"}
        path.write_bytes(plistlib.dumps(info))
    assert archive.main(trial) == 0
    if wrong == "storyboard":
        info.pop("UILaunchScreen")
        info["UILaunchStoryboardName"] = "LaunchScreen"
    elif wrong == "color":
        info["UILaunchScreen"]["UIColorName"] = "OtherBackground"
    elif wrong == "ipad":
        info["UILaunchScreen~ipad"] = {"UIColorName": "OtherBackground"}
    elif wrong == "device":
        info["UILaunchStoryboardName-iphoneos~iphone"] = "LaunchScreen"
    elif wrong == "override":
        info["UILaunchStoryboards"] = {"UIDefaultLaunchStoryboard": "LaunchScreen"}
    else:
        info.pop("UILaunchScreen")
    plist.write_bytes(plistlib.dumps(info))
    assert archive.main(trial) == 1
