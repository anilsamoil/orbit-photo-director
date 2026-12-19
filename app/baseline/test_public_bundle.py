"""Build the real unsigned iOS shell, then exercise its immutable Swift reader offline."""

import base64
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.test_public_baseline import fixture, sha

SWIFT = Path("app/OPDKit/Sources/OPDKit")
FRONTEND = Path("frontend")
ROUTES = FRONTEND / "src/host/routes.json"


@pytest.fixture(scope="module")
def compiled(tmp_path_factory):
    swift = shutil.which("swiftc")
    node = shutil.which("node")
    assert swift and node
    work = tmp_path_factory.mktemp("bundle")
    binary = work / "reader"
    subprocess.run(  # noqa: S603
        [
            swift,
            "-j",
            "1",
            "-whole-module-optimization",
            "-parse-as-library",
            *sorted(SWIFT.glob("*.swift")),
            "app/baseline/check_bundle.swift",
            "-o",
            binary,
        ],
        check=True,
    )
    for relative in [
        "VERSION",
        "targets.json",
        "app/CAPACITOR-LICENSE",
        "app/licenses",
        "frontend/test/fixtures/fonts/OFL-1.1.txt",
        "app/baseline/__init__.py",
        "app/baseline/build.py",
        "generator/__init__.py",
        "generator/manifest.py",
        "generator/orbit.py",
        "frontend/index.html",
        "frontend/package.json",
        "frontend/vite.config.ts",
        "frontend/scripts/ios-build.ts",
        "frontend/scripts/ios-asset-index.ts",
        "frontend/scripts/check-public-baseline.ts",
        "frontend/src",
        "frontend/public/fonts",
        "frontend/public/glyphs",
        "frontend/public/ne_110m_coastline.geojson",
    ]:
        dst = work / relative
        dst.parent.mkdir(parents=True, exist_ok=True)
        if Path(relative).is_dir():
            shutil.copytree(relative, dst)
        else:
            shutil.copy(relative, dst)
    (work / "frontend/node_modules").symlink_to((FRONTEND / "node_modules").resolve())
    source, digest, now = fixture(work)

    subprocess.run(  # noqa: S603
        [node, "node_modules/vite/bin/vite.js", "build", "--mode", "ios"],
        cwd=work / "frontend",
        env={
            **os.environ,
            "OPD_IOS_ELEMENTS": str(source),
            "OPD_IOS_ELEMENTS_SHA256": digest,
            "OPD_IOS_GENERATED_AT": now,
        },
        check=True,
        capture_output=True,
    )
    return work


@pytest.fixture
def package(compiled, tmp_path):
    for name in ["dist-ios", "dist-ios-native"]:
        shutil.copytree(compiled / "frontend" / name, tmp_path / name)
    shutil.copy(ROUTES, tmp_path / "routes.json")
    return tmp_path


def check(compiled, package, probes=(), *, detach=False, pin=None):
    inventory = package / "dist-ios-native/inventory.json"
    output = package / "response.json"
    result = subprocess.run(  # noqa: S603
        [
            compiled / "reader",
            package,
            package / "routes.json",
            pin if pin is not None else sha(inventory.read_bytes()),
            output,
            "detach" if detach else "keep",
        ],
        input=json.dumps(probes),
        capture_output=True,
        text=True,
    )
    assert (result.returncode, result.stdout.strip()) in {(0, "verified"), (1, "rejected")}
    return None if result.returncode else json.loads(output.read_bytes())


def query(path, surface="request", **metadata):
    return {"path": path, "surface": surface, **metadata}


def test_swift_bytes_start_the_real_shell(compiled, package):
    web = package / "dist-ios"
    native = package / "dist-ios-native"
    index = json.loads((native / "baseline/index.json").read_bytes())
    files = json.loads((native / "assets.json").read_bytes())["files"]
    script = next("/" + f["path"] for f in files if f["path"].endswith(".js"))
    probes = []
    expected = []
    reads = {}
    for path, entry in index["routes"].items():
        data = (native / "baseline" / entry["path"]).read_bytes()
        probes.append(query(path))
        expected.append((data, "application/json"))
        reads[path] = data.decode()
    for item in files:
        file = web / item["path"]
        data = file.read_bytes()
        mime = {
            ".js": "text/javascript",
            ".css": "text/css",
            ".woff2": "font/woff2",
            ".html": "text/html",
            ".pbf": "application/x-protobuf",
            ".geojson": "application/geo+json",
            ".txt": "text/plain",
            ".json": "application/json",
        }[file.suffix]
        if item["path"] == "index.html":
            for path in ["/", "/public", "/?u=ignored&map-chunk=1&map-retry=7", "/x?map-retry=0"]:
                probes.append(query(path, "navigation"))
                expected.append((data, mime))
            continue
        path = "/" + item["path"].replace(" ", "%20")
        probes.append(query(path, "resource"))
        expected.append((data, mime))
        if file.suffix not in {".txt", ".woff2"}:
            probes.append(query(path))
            expected.append((data, mime))
        if file.suffix == ".json":
            reads[path] = data.decode()
    for surface in ["request", "resource"]:
        for suffix in ["?map-probe=0", "?map-retry=12345678901234567890&map-probe=1"]:
            probes.append(query(script + suffix, surface))
            expected.append(((web / script[1:]).read_bytes(), "text/javascript"))
    snapshot = (native / "baseline/snapshot.json").read_text()
    result = check(compiled, package, probes, detach=True)
    assert result is not None
    assert result["startup"] == index["startup"]
    assert result["snapshot"] == snapshot
    assert result["reads"] == reads
    for i, (data, mime) in enumerate(expected):
        answer = result["answers"][i]
        assert answer is not None, i
        assert answer["mime"] == mime
        assert base64.b64decode(answer["data"]) == data
    (package / "probes.json").write_text(json.dumps(probes))
    node = shutil.which("node")
    assert node
    drive = subprocess.run(  # noqa: S603
        [node, "scripts/check-public-bundle.mjs", package],
        cwd=FRONTEND,
        capture_output=True,
        text=True,
    )
    assert drive.returncode == 0, drive.stderr


def test_noncanonical_and_unsupported_requests_stay_closed(compiled, package):
    web = package / "dist-ios"
    script = "/assets/" + next((web / "assets").glob("*.js")).name
    style = "/assets/" + next((web / "assets").glob("*.css")).name
    glyph = "/glyphs/Open%20Sans%20Regular/0-255.pbf"
    paths = [
        "/index.html",
        "/inventory.json",
        "/assets.json",
        "/snapshot.json",
        "/baseline/index.json",
        "/manifest.json?",
        "/manifest.json#x",
        "/manifest.json?map-probe=1",
        "/v/old/track.json",
        "/api/browser/session",
        "/api/log",
        "/api/app",
        "/api/cal",
        "/api/geocode",
        "/api/kp",
        "/api/browser/profiles/x/targets",
        "/launch/latest.json",
        "/lightning/latest.json",
        "/__opd_probe",
        "/d/public/iss-elements.json",
        "/sw.js",
        "/registerSW.js",
        "//host/manifest.json",
        "https://snap.invalid/manifest.json",
        "/./manifest.json",
        "/assets/../manifest.json",
        glyph.replace("%20", "%2520"),
        glyph.replace("%20", " "),
        glyph.replace("%20", "+"),
        glyph + "?map-retry=1",
        style + "?map-probe=0",
        script.upper(),
        script + "#ignored",
        script + "?map-probe=1&map-probe=1",
        script + "?map-probe=123456789012345678901",
        script + "?map-probe=",
        script + "?map-retry=-1",
        script + "?map-retry=1&",
        script + "?map-chunk=1",
        script + "?map%2Dprobe=2",
        script + "?map-retry=1?map-probe=1",
        script + "?unknown=1",
    ]
    probes = [query(path, surface) for path in paths for surface in ["request", "resource"]]
    probes += [
        query("/fonts/D-DIN.woff2"),
        query("/glyphs/SOURCE.txt"),
        query("/manifest.json", "resource"),
        query("/"),
        query("/manifest.json", method="POST"),
        query(script, body=""),
        query("/manifest.json", headers={"x-extra": "1"}),
        query("/", "navigation", method="HEAD"),
    ]
    probes += [
        query(path, "navigation")
        for path in [
            "/api/app",
            "/__opd_probe",
            "/__opd_probe?map-retry=1",
            "/__opd_probe?map-chunk=1",
            "/x/y",
            "/?map-chunk=2",
            "/?map-retry=1&map-retry=2",
            "/?map-probe=1",
            "/x?u=y",
            "/?u=../",
            "/?u=x&u=x",
            "/?u=",
            "/%2e",
        ]
    ]
    result = check(compiled, package, probes)
    assert result is not None
    assert [i for i, answer in enumerate(result["answers"]) if answer is not None] == []


@pytest.mark.parametrize(
    "fault",
    [
        "pin",
        "inventory",
        "schema",
        "missing",
        "size",
        "same-size",
        "link",
        "linked-directory",
        "plan",
        "baseline-mix",
        "route",
        "extra",
        "extra-native",
        "duplicate-field",
        "same-duplicate",
        "collision",
        "unknown",
        "duplicate-label",
        "no-glyph",
        "asset-pin",
        "bad-path",
        "font-leading-dash",
        "font-leading-underscore",
        "extra-key",
    ],
)
def test_malformed_bundles_do_not_open(compiled, package, fault):
    web = package / "dist-ios"
    native = package / "dist-ios-native"
    inventory = native / "inventory.json"
    pins = json.loads(inventory.read_bytes())
    assets = native / "assets.json"
    index = json.loads(assets.read_bytes())
    files = index["files"]
    first = web / files[0]["path"]
    route = package / "routes.json"
    if fault == "pin":
        assert check(compiled, package, pin="0" * 64) is None
        return
    if fault == "inventory":
        pins["profile"] = True
    elif fault == "missing":
        first.unlink()
    elif fault == "same-size":
        first.write_bytes(b"x" * first.stat().st_size)
    elif fault == "link":
        first.rename(package / "other")
        first.symlink_to(package / "other")
    elif fault == "linked-directory":
        (web / "assets").rename(package / "other")
        (web / "assets").symlink_to(package / "other")
    elif fault == "plan":
        (native / "baseline/snapshot.json").write_bytes(b"{}")
    elif fault == "baseline-mix":
        pins["baseline"] = pins["assets"]
    elif fault == "asset-pin":
        pins["assets"] = pins["baseline"]
    elif fault == "route":
        table = json.loads(route.read_bytes())
        next(row for row in table["routes"] if row["path"] == "/manifest.json")["class"] = "api"
        route.write_text(json.dumps(table))
    elif fault in {"extra", "extra-native"}:
        directory = web if fault == "extra" else native / "baseline"
        (directory / "unlisted.json").write_bytes(b"{}")
    else:
        if fault == "schema":
            index["schema"] = True
        elif fault == "size":
            files[0]["bytes"] += 1
        elif fault == "extra-key":
            files[0]["grant"] = True
        elif fault.startswith("font-leading-"):
            ref = next(f for f in files if f["path"].endswith(".woff2"))
            path = "fonts/" + ("-" if fault.endswith("dash") else "_") + "a.woff2"
            (web / ref["path"]).rename(web / path)
            ref["path"] = path
        elif fault == "bad-path":
            files[0]["path"] = "./" + files[0]["path"]
        elif fault == "no-glyph":
            glyph = next(f for f in files if f["path"].endswith(".pbf"))
            files.remove(glyph)
            (web / glyph["path"]).unlink()
        elif fault in {"collision", "unknown", "duplicate-label"}:
            ref = next(f for f in files if "label-catalog-" in f["path"])
            path = {
                "unknown": "sw.js",
                "duplicate-label": "assets/label-catalog-stale.json",
                "collision": "assets/" + first.name.swapcase().replace(".CSS", ".css"),
            }[fault]
            if fault == "collision":
                ref = files[0]
            files.append({**ref, "path": path})
            (web / path).write_bytes((web / ref["path"]).read_bytes())
        contents = json.dumps(index)
        if fault == "duplicate-field":
            contents = contents.replace('"path":', '"p\\u0061th": "discarded", "path":', 1)
        if fault == "same-duplicate":
            duplicate = '"p\\u0061th": ' + json.dumps(files[0]["path"]) + ', "path":'
            contents = contents.replace('"path":', duplicate, 1)
        assets.write_text(contents)
        pins["assets"] = sha(assets.read_bytes())
    inventory.write_text(json.dumps(pins))
    assert check(compiled, package) is None


@pytest.mark.parametrize(
    ("path", "field"),
    [
        ("inventory.json", "schema"),
        ("assets.json", "schema"),
        ("assets.json", "bytes"),
        ("baseline/index.json", "schema"),
        ("baseline/index.json", "bytes"),
        ("baseline/manifest.json", "bytes"),
        ("baseline/snapshot.json", "bytes"),
        ("baseline/snapshot.json", "savedAt"),
    ],
)
def test_fractional_integers_are_not_rounded_into_valid_metadata(compiled, package, path, field):
    native = package / "dist-ios-native"
    target = native / path
    text = target.read_text()
    altered, count = re.subn(
        rf'("{field}"\s*:\s*\d+)', lambda m: m[1] + ".00000000000000000001", text, count=1
    )
    assert count == 1
    target.write_text(altered)
    plan = native / "baseline/index.json"
    if target.name in {"manifest.json", "snapshot.json"}:
        index = json.loads(plan.read_bytes())
        ref = (
            index["snapshot"]
            if target.name == "snapshot.json"
            else index["routes"]["/manifest.json"]
        )
        ref.update(bytes=target.stat().st_size, sha256=sha(target.read_bytes()))
        plan.write_text(json.dumps(index))
    if target.name != "inventory.json":
        pins = native / "inventory.json"
        document = json.loads(pins.read_bytes())
        document.update(
            baseline=sha(plan.read_bytes()), assets=sha((native / "assets.json").read_bytes())
        )
        pins.write_text(json.dumps(document))
    assert check(compiled, package) is None
