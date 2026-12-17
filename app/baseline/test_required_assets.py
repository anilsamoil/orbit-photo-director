"""A resealed inventory must still contain every asset class required by the iOS build."""

import json

import pytest

from app.baseline import test_public_bundle as bundle

compiled = bundle.compiled
package = bundle.package


@pytest.mark.parametrize("suffix", [".pbf", ".css", ".js", ".json", ".html"])
def test_required_asset_removed_without_any_stale_files(compiled, package, suffix):
    assert without_asset(compiled, package, lambda path: path.endswith(suffix)) is None


@pytest.mark.parametrize("role", ["index", "public-worker"])
def test_missing_required_script_role(compiled, package, role):
    def matches(path):
        return path.startswith(f"assets/{role}-") and path.endswith(".js")

    rejected = without_asset(compiled, package, matches) is None
    assert rejected


def without_asset(compiled, package, matches):
    web = package / "dist-ios"
    native = package / "dist-ios-native"
    assets = native / "assets.json"
    index = json.loads(assets.read_bytes())
    removed = next(row for row in index["files"] if matches(row["path"]))
    index["files"].remove(removed)
    file = web / removed["path"]
    file.unlink()
    if not any(file.parent.iterdir()):
        file.parent.rmdir()
    assets.write_text(json.dumps(index))
    inventory = native / "inventory.json"
    pins = json.loads(inventory.read_bytes())
    pins["assets"] = bundle.sha(assets.read_bytes())
    inventory.write_text(json.dumps(pins))
    return bundle.check(compiled, package)
