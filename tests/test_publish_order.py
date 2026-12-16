"""Publishers activate one current-version pointer after the bodies exist."""

import hashlib
import json
import os
import stat
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _script(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


def _tree(tmp_path: Path, *, body: bytes = b"[]", declared_bytes: int | None = None, forecast: bool = False) -> Path:
    out = tmp_path / "out"
    version = "20261211T000000Z"
    private = out / "v" / version / "private" / "jack" / "ios_passes.json"
    private.parent.mkdir(parents=True)
    private.write_bytes(body)
    public = out / "v" / version / "passes.json"
    public.write_text("[]", encoding="utf-8")
    manifest = {
        "version": version,
        "artifacts": {"passes": {"path": f"v/{version}/passes.json", "sha256": hashlib.sha256(b"[]").hexdigest(), "bytes": 2}},
    }
    if forecast:
        manifest["forecast_clouds"] = {"prefix": "clouds-fcst/run"}
    protected = {
        "version": version,
        "artifacts": {
            "profiles": {
                "jack": {
                    "ios_passes": {
                        "path": f"v/{version}/private/jack/ios_passes.json",
                        "sha256": hashlib.sha256(body).hexdigest(),
                        "bytes": len(body) if declared_bytes is None else declared_bytes,
                    },
                },
            },
        },
    }
    protected["artifacts"].update(manifest["artifacts"])
    if forecast:
        protected["forecast_clouds"] = manifest["forecast_clouds"]
    (out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    protected_dir = out / "protected"
    protected_dir.mkdir()
    (protected_dir / "manifest.json").write_text(json.dumps(protected), encoding="utf-8")
    return out


def _run(tmp_path: Path, script: str, out: Path, *, fail_find: bool = False, fail_put: str = "") -> subprocess.CompletedProcess[str]:
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    log = tmp_path / "commands.log"
    log.touch()
    stub = """#!/bin/sh
printf '%s\\n' "$*" >> "$OPD_COMMAND_LOG"
if [ -n "$FAIL_PUT" ]; then
  case "$*" in *"$FAIL_PUT"*) exit 23 ;; esac
fi
if [ "$1" = "cat" ]; then
  echo '{"version":"20261211T000000Z"}'
elif [ "$1" = "r2" ]; then
  mkdir -p "$OPD_UPLOADS/$(dirname "$4")"
  cp "$6" "$OPD_UPLOADS/$4"
fi
"""
    _script(bindir / "rclone", stub)
    _script(bindir / "wrangler", stub)
    if fail_find:
        _script(bindir / "find", "#!/bin/sh\nexit 1\n")
    env = os.environ.copy()
    env["PATH"] = f"{bindir}{os.pathsep}{env.get('PATH', '')}"
    env["OPD_OUT"] = str(out)
    env["OPD_RCLONE_REMOTE"] = "r2:test-bucket"
    env["OPD_R2_BUCKET"] = "test-bucket"
    env["OPD_COMMAND_LOG"] = str(log)
    env["OPD_UPLOADS"] = str(tmp_path / "uploads")
    env["FAIL_PUT"] = fail_put
    return subprocess.run(  # noqa: S603
        ["/bin/bash", str(ROOT / "scripts" / script)],
        cwd=ROOT, env=env, capture_output=True, text=True, check=False,
    )


def _log(tmp_path: Path) -> str:
    return (tmp_path / "commands.log").read_text(encoding="utf-8")


def test_rclone_activates_the_pointer_after_the_current_bodies(tmp_path: Path) -> None:
    out = _tree(tmp_path)
    result = _run(tmp_path, "deploy.sh", out)
    assert result.returncode == 0, result.stderr
    lines = _log(tmp_path).splitlines()
    body = next(index for index, line in enumerate(lines) if "private/jack/ios_passes.json" in line)
    public = next(index for index, line in enumerate(lines) if "r2:test-bucket/manifest.json" in line)
    protected = next(index for index, line in enumerate(lines) if "r2:test-bucket/protected/v/20261211T000000Z/manifest.json" in line)
    assert body < protected < public
    assert public == len(lines) - 1


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
def test_rclone_publishes_a_no_profile_pointer_without_old_bodies(tmp_path: Path, script: str) -> None:
    out = _tree(tmp_path)
    private = out / "v" / "20261211T000000Z" / "private"
    for path in private.rglob("*"):
        if path.is_file():
            path.unlink()
    protected = json.loads((out / "manifest.json").read_text())
    (out / "protected" / "manifest.json").write_text(json.dumps(protected), encoding="utf-8")
    result = _run(tmp_path, script, out)
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "private/jack/ios_passes.json" not in log
    assert "test-bucket/protected/v/20261211T000000Z/manifest.json" in log
    assert "test-bucket/manifest.json" in log.splitlines()[-1]


def test_rclone_refuses_an_incomplete_body_and_a_lost_listing(tmp_path: Path) -> None:
    out = _tree(tmp_path, declared_bytes=99)
    refused = _run(tmp_path, "deploy.sh", out)
    assert refused.returncode != 0
    assert not _log(tmp_path)
    private = out / "v/20261211T000000Z/private/jack/ios_passes.json"
    private.write_bytes(b"XX")
    data = json.loads((out / "protected/manifest.json").read_bytes())
    data["artifacts"]["profiles"]["jack"]["ios_passes"]["bytes"] = 2
    (out / "protected/manifest.json").write_text(json.dumps(data))
    corrupt = _run(tmp_path, "deploy.sh", out)
    assert corrupt.returncode != 0
    assert not _log(tmp_path)
    private.write_bytes(b"[]")
    listed = _run(tmp_path, "deploy.sh", out, fail_find=True)
    assert listed.returncode != 0
    assert not _log(tmp_path)


def test_wrangler_strips_forecast_from_both_pointers_after_the_bodies(tmp_path: Path) -> None:
    out = _tree(tmp_path, forecast=True)
    result = _run(tmp_path, "deploy_wrangler.sh", out)
    assert result.returncode == 0, result.stderr
    lines = _log(tmp_path).splitlines()
    body = next(index for index, line in enumerate(lines) if "private/jack/ios_passes.json" in line)
    pointer = next(index for index, line in enumerate(lines) if "test-bucket/protected/v/20261211T000000Z/manifest.json" in line)
    assert body < pointer < len(lines) - 1
    assert "test-bucket/manifest.json" in lines[-1]
    uploaded = {}
    for line in lines:
        if "--file" not in line:
            continue
        parts = line.split()
        key = parts[3]
        uploaded[key] = (tmp_path / "uploads" / key).read_text(encoding="utf-8")
    assert "forecast_clouds" not in uploaded["test-bucket/manifest.json"]
    assert "forecast_clouds" not in uploaded["test-bucket/protected/v/20261211T000000Z/manifest.json"]
    lost = _run(tmp_path, "deploy_wrangler.sh", out, fail_find=True)
    assert lost.returncode != 0


def test_prune_covers_the_protected_prefix_and_keeps_the_current_version(tmp_path: Path) -> None:
    result = _run(tmp_path, "prune_versions.sh", tmp_path / "unused")
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "delete r2:test-bucket/v/" in log
    assert "delete r2:test-bucket/protected/v/" in log
    assert log.count("--exclude 20261211T000000Z/**") == 2


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
@pytest.mark.parametrize("failed", ["private/jack/ios_passes.json", "protected/v/20261211T000000Z/manifest.json"])
def test_interrupted_publish_never_commits(tmp_path: Path, script: str, failed: str) -> None:
    out = _tree(tmp_path)
    result = _run(tmp_path, script, out, fail_put=failed)
    assert result.returncode == 23
    assert "test-bucket/manifest.json" not in _log(tmp_path)


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
def test_only_declared_private_bodies_are_staged(tmp_path: Path, script: str) -> None:
    out = _tree(tmp_path)
    for version in ["20261211T000000Z", "20261210T000000Z"]:
        orphan = out / "v" / version / "private/orphan/ios_passes.json"
        orphan.parent.mkdir(parents=True)
        orphan.write_text("[]")
    result = _run(tmp_path, script, out)
    assert result.returncode == 0, result.stderr
    assert "orphan" not in _log(tmp_path)
    assert "20261210T000000Z" not in _log(tmp_path)
    assert "protected/v/20261211T000000Z/private/jack/ios_passes.json" in _log(tmp_path)


def test_rclone_rejects_a_missing_forecast_before_commit(tmp_path: Path) -> None:
    out = _tree(tmp_path, forecast=True)
    result = _run(tmp_path, "deploy.sh", out)
    assert result.returncode != 0
    assert not _log(tmp_path)


def test_forecast_upload_precedes_both_manifests_and_failure_stops_commit(tmp_path: Path) -> None:
    out = _tree(tmp_path)
    prefix = "clouds-fcst/20261211T000000Z"
    index = {"prefix": prefix, "valid_times": ["2026-12-11T00:00:00Z"], "max_zoom": 0}
    tile = out / prefix / "20261211T000000Z/0/0/0.png"
    tile.parent.mkdir(parents=True)
    tile.write_bytes(b"tile")
    (out / prefix / "index.json").write_text(json.dumps(index))
    for path in (out / "manifest.json", out / "protected/manifest.json"):
        doc = json.loads(path.read_bytes())
        doc["forecast_clouds"] = index
        path.write_text(json.dumps(doc))
    failed = _run(tmp_path, "deploy.sh", out, fail_put=prefix)
    assert failed.returncode == 23
    assert "manifest.json" not in _log(tmp_path)
    result = _run(tmp_path, "deploy.sh", out)
    assert result.returncode == 0, result.stderr
    lines = _log(tmp_path).splitlines()
    assert prefix in lines[-3]
    assert "test-bucket/protected/v/20261211T000000Z/manifest.json" in lines[-2]
    assert "test-bucket/manifest.json" in lines[-1]


def _website_tree(tmp_path: Path, *, hour: int = 0) -> Path:
    from datetime import UTC, datetime

    from generator.manifest import version_id, write_manifest

    out = tmp_path / "out"
    now = datetime(2026, 12, 11, hour, tzinfo=UTC)
    version = version_id(now)
    path = out / "v" / version / "passes.json"
    path.parent.mkdir(parents=True)
    path.write_text("[]")
    profile = path.with_name("passes_sample.json")
    profile.write_text("[]")
    write_manifest(
        out, version, now, now, now, "fixture", "test", {"passes": path},
        profile_artifacts={"sample": {"passes": profile}},
    )
    return out


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
def test_website_tick_only_activates_public_files(tmp_path: Path, script: str) -> None:
    out = _website_tree(tmp_path)
    result = _run(tmp_path, script, out)
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "/protected/" not in log
    assert "test-bucket/manifest.json" in log.splitlines()[-1]
    if script == "deploy_wrangler.sh":
        uploaded = tmp_path / "uploads" / "test-bucket"
        original = json.loads((out / "manifest.json").read_bytes())
        sent = json.loads((uploaded / "manifest.json").read_bytes())
        assert sent == {**original, "protected_plan": False}
        assert (uploaded / "v/20261211T000000Z/passes_sample.json").is_file()


@pytest.mark.parametrize("issue", ["corrupt", "symlink", "private", "canonical", "descriptor", "partial"])
def test_website_tick_cannot_bypass_plan_validation(tmp_path: Path, issue: str) -> None:
    out = _website_tree(tmp_path)
    folder = out / "v/20261211T000000Z"
    if issue == "corrupt":
        (folder / "passes.json").write_text("{}")
    elif issue == "symlink":
        (folder / "passes.json").unlink()
        (folder / "passes.json").symlink_to("passes_sample.json")
    elif issue == "private":
        (folder / "private").mkdir()
    elif issue == "canonical":
        (folder / "ios_passes.json").write_text("[]")
    elif issue == "descriptor":
        manifest = out / "manifest.json"
        doc = json.loads(manifest.read_bytes())
        doc["artifacts"]["ios_passes"] = doc["artifacts"]["passes"]
        manifest.write_text(json.dumps(doc))
    else:
        (out / "protected").mkdir()
    result = _run(tmp_path, "deploy.sh", out)
    assert result.returncode != 0
    assert not _log(tmp_path)


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
def test_unsafe_projection_flag_cannot_hide_a_protected_tick(tmp_path: Path, script: str) -> None:
    out = _tree(tmp_path)
    for path in (out / "manifest.json", out / "protected/manifest.json"):
        doc = json.loads(path.read_bytes())
        doc["protected_plan"] = False
        path.write_text(json.dumps(doc))
    result = _run(tmp_path, script, out)
    assert result.returncode != 0
    assert not _log(tmp_path)


@pytest.mark.parametrize("issue", ["stale", "missing", "symlink"])
def test_incomplete_projection_stops_before_staging_uploads(tmp_path: Path, issue: str) -> None:
    out = _tree(tmp_path)
    source = out / "protected/manifest.json"
    if issue == "stale":
        doc = json.loads(source.read_bytes())
        doc["version"] = "20261210T000000Z"
        source.write_text(json.dumps(doc))
    elif issue == "missing":
        source.unlink()
        source.parent.rmdir()
    else:
        alternate = tmp_path / "other.json"
        source.rename(alternate)
        source.symlink_to(alternate)
    result = _run(tmp_path, "deploy_wrangler.sh", out)
    assert result.returncode != 0
    assert not _log(tmp_path)


@pytest.mark.parametrize("script", ["deploy.sh", "deploy_wrangler.sh"])
def test_website_publication_ignores_a_previous_private_run(tmp_path: Path, script: str) -> None:
    out = _tree(tmp_path)
    previous = (out / "protected/manifest.json").read_bytes()
    _website_tree(tmp_path, hour=1)
    result = _run(tmp_path, script, out)
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "20261211T010000Z" in log
    assert "20261211T000000Z" not in log
    assert "/protected/" not in log
    assert "/private/" not in log
    assert (out / "protected/manifest.json").read_bytes() == previous
    if script == "deploy_wrangler.sh":
        uploaded = tmp_path / "uploads" / "test-bucket"
        assert json.loads((uploaded / "manifest.json").read_bytes())["protected_plan"] is False
        assert not (uploaded / "protected").exists()
