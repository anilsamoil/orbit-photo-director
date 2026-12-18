"""Check the offline launch palette and opaque universal icon."""

import json
import plistlib
from pathlib import Path
from struct import unpack_from

from app.baseline.test_map_archive import app_input as app_input
from tests.test_baseline_stage import pack as pack

APP = Path(__file__).resolve().parents[1] / "app/ios/App/App"
ASSETS = APP / "Assets.xcassets"


def test_planner_starts_on_the_shell_background_without_the_template(pack, app_input):
    stage = app_input(pack[0])
    app_input(pack[0], verify=True)
    launch = plistlib.loads((stage / "Info.plist").read_bytes())
    assert "UILaunchStoryboardName" not in launch
    assert launch["UILaunchScreen"] == {"UIColorName": "PlannerBackground"}
    color = ASSETS / "PlannerBackground.colorset/Contents.json"
    (record,) = json.loads(color.read_text())["colors"]
    assert record["idiom"] == "universal"
    channels = record["color"]["components"]
    assert tuple(round(float(channels[k]) * 255) for k in ("red", "green", "blue", "alpha")) == (
        7,
        10,
        13,
        255,
    )
    original = plistlib.loads((APP / "Info.plist").read_bytes())
    assert original["UILaunchStoryboardName"] == "LaunchScreen"


def test_planner_uses_an_opaque_1024px_icon():
    folder = ASSETS / "PlannerIcon.appiconset"
    (image,) = json.loads((folder / "Contents.json").read_text())["images"]
    assert (image["idiom"], image["platform"], image["size"]) == ("universal", "ios", "1024x1024")
    data = (folder / image["filename"]).read_bytes()
    assert data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
    assert unpack_from(">IIBB", data, 16) == (1024, 1024, 8, 2)
    assert b"tRNS" not in data
    assert data != (ASSETS / "AppIcon.appiconset/AppIcon-512@2x.png").read_bytes()
