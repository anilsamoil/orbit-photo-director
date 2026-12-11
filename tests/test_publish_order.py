"""Publishers activate one current-version pointer after the bodies exist."""

import json
import os
import stat
import subprocess
from pathlib import Path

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
        "artifacts": {"passes": {"path": f"v/{version}/passes.json", "sha256": "aa", "bytes": 2}},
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
                        "sha256": "bb",
                        "bytes": len(body) if declared_bytes is None else declared_bytes,
                    },
                },
            },
        },
    }
    if forecast:
        protected["forecast_clouds"] = {"prefix": "clouds-fcst/run"}
    (out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    protected_dir = out / "protected"
    protected_dir.mkdir()
    (protected_dir / "manifest.json").write_text(json.dumps(protected), encoding="utf-8")
    return out


def _run(tmp_path: Path, script: str, out: Path, *, fail_find: bool = False) -> subprocess.CompletedProcess[str]:
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    log = tmp_path / "commands.log"
    _script(bindir / "rclone", "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$OPD_COMMAND_LOG\"\n"
            "if [ \"$1\" = \"cat\" ]; then printf '%s\\n' '{\"version\":\"20261211T000000Z\"}'; fi\n")
    _script(bindir / "wrangler", "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$OPD_COMMAND_LOG\"\n")
    if fail_find:
        _script(bindir / "find", "#!/bin/sh\nexit 1\n")
    env = os.environ.copy()
    env["PATH"] = f"{bindir}{os.pathsep}{env.get('PATH', '')}"
    env["OPD_OUT"] = str(out)
    env["OPD_RCLONE_REMOTE"] = "r2:test-bucket"
    env["OPD_R2_BUCKET"] = "test-bucket"
    env["OPD_COMMAND_LOG"] = str(log)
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
    protected = next(index for index, line in enumerate(lines) if "r2:test-bucket/protected/manifest.json" in line)
    assert body < public < protected


def test_rclone_publishes_a_no_profile_pointer_without_old_bodies(tmp_path: Path) -> None:
    out = _tree(tmp_path)
    private = out / "v" / "20261211T000000Z" / "private"
    for path in private.rglob("*"):
        if path.is_file():
            path.unlink()
    protected = {"version": "20261211T000000Z", "artifacts": {}}
    (out / "protected" / "manifest.json").write_text(json.dumps(protected), encoding="utf-8")
    result = _run(tmp_path, "deploy.sh", out)
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "private/jack/ios_passes.json" not in log
    assert "r2:test-bucket/protected/manifest.json" in log


def test_rclone_refuses_an_incomplete_body_and_a_lost_listing(tmp_path: Path) -> None:
    out = _tree(tmp_path, declared_bytes=99)
    refused = _run(tmp_path, "deploy.sh", out)
    assert refused.returncode != 0
    assert "protected/manifest.json" not in _log(tmp_path)
    listed = _run(tmp_path, "deploy.sh", out, fail_find=True)
    assert listed.returncode != 0
    assert "protected/manifest.json" not in _log(tmp_path)


def test_wrangler_strips_forecast_from_both_pointers_after_the_bodies(tmp_path: Path) -> None:
    out = _tree(tmp_path, forecast=True)
    result = _run(tmp_path, "deploy_wrangler.sh", out)
    assert result.returncode == 0, result.stderr
    lines = _log(tmp_path).splitlines()
    body = next(index for index, line in enumerate(lines) if "private/jack/ios_passes.json" in line)
    pointer = next(index for index, line in enumerate(lines) if "protected/manifest.json" in line)
    assert body < pointer
    uploaded = {}
    for line in lines:
        if "--file" not in line:
            continue
        parts = line.split()
        key = parts[3]
        uploaded[key] = Path(parts[parts.index("--file") + 1]).read_text(encoding="utf-8")
    assert "forecast_clouds" not in uploaded["test-bucket/manifest.json"]
    assert "forecast_clouds" not in uploaded["test-bucket/protected/manifest.json"]
    lost = _run(tmp_path, "deploy_wrangler.sh", out, fail_find=True)
    assert lost.returncode != 0


def test_prune_covers_the_protected_prefix_and_keeps_the_current_version(tmp_path: Path) -> None:
    result = _run(tmp_path, "prune_versions.sh", tmp_path / "unused")
    assert result.returncode == 0, result.stderr
    log = _log(tmp_path)
    assert "delete r2:test-bucket/v/" in log
    assert "delete r2:test-bucket/protected/v/" in log
    assert log.count("--exclude 20261211T000000Z/**") == 2
