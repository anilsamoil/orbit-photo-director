"""Exercise both manual release choices without Apple access or a network."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml
from check_release_workflow_guard import RELEASE, WORKFLOWS, WorkflowLoader


class PlannerRelease(unittest.TestCase):
    def setUp(self):
        self.flow = yaml.load((WORKFLOWS / RELEASE).read_bytes(), Loader=WorkflowLoader)  # noqa: S506 - BaseLoader with duplicate-key checks
        self.jobs = self.flow["jobs"]
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.event = self.temp / "event"
        self.event.write_text(json.dumps({"inputs": {"team_id": "X" * 10}}))
        self.inputs = {
            "GITHUB_EVENT_PATH": str(self.event),
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": "a" * 40,
            "SNAP_PRODUCT": "offline_planner",
            "TESTING_AUDIENCE": "internal",
            "REVIEWED_MAIN": "a" * 40,
            "ELEMENTS_SHA256": "b" * 64,
            "ORBIT_CLEARED": "true",
        }

    def dispatch(self, **changes):
        step = self.jobs["dispatch"]["steps"][0]
        return subprocess.run(  # noqa: S603 - local dispatch, fake event
            ["/bin/bash", "-c", step["run"]],
            cwd=self.temp,
            env={"PATH": os.environ["PATH"], **self.inputs, **changes},
            capture_output=True,
        ).returncode

    def test_default_preserves_host_proof_and_audience_choices(self):
        fields = self.flow["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(fields["product"]["default"], "host_proof")
        self.assertEqual(fields["product"]["options"], ["host_proof", "offline_planner"])
        self.assertEqual(fields["testing_audience"]["default"], "internal")
        self.assertEqual(fields["orbit_cleared"]["default"], "false")
        for audience in ("internal", "external"):
            self.assertEqual(
                self.dispatch(
                    SNAP_PRODUCT="host_proof",
                    TESTING_AUDIENCE=audience,
                    REVIEWED_MAIN="",
                    ELEMENTS_SHA256="",
                    ORBIT_CLEARED="false",
                ),
                0,
            )

    def test_planner_accepts_only_reviewed_internal_dispatch(self):
        self.assertEqual(self.dispatch(), 0)
        for key, value in (
            ("SNAP_PRODUCT", "other"),
            ("SNAP_PRODUCT", ""),
            ("GITHUB_REF", "refs/heads/test"),
            ("REVIEWED_MAIN", "c" * 40),
            ("REVIEWED_MAIN", ""),
            ("ELEMENTS_SHA256", "0" * 63),
            ("ELEMENTS_SHA256", "a" * 64 + "\n"),
            ("TESTING_AUDIENCE", "external"),
            ("ORBIT_CLEARED", "false"),
            ("ORBIT_CLEARED", ""),
        ):
            with self.subTest(key=key, value=value):
                self.assertNotEqual(self.dispatch(**{key: value}), 0)
        self.event.write_text(json.dumps({"inputs": {"team_id": "invalid"}}))
        self.assertNotEqual(self.dispatch(), 0)

    def test_credential_and_artifact_boundaries(self):
        prepare = self.jobs["prepare"]["steps"]
        sign = self.jobs["sign"]["steps"]
        host = "inputs.product == 'host_proof'"
        planner = "inputs.product == 'offline_planner'"
        for step in prepare:
            if "proof" in step.get("run", "") or "upload-artifact" in step.get("uses", ""):
                self.assertEqual(step["if"], host)
        (download,) = [s for s in sign if "download-artifact" in s.get("uses", "")]
        self.assertEqual(download["if"], host)
        self.assertEqual(self.jobs["sign"]["environment"], "ios-release")
        (receive,) = [s for s in sign if "planner_transfer.py" in s.get("run", "")]
        self.assertEqual(receive["if"], planner)
        self.assertEqual(set(receive["env"]), {"MANIFEST_SHA256", "SNAP_PLANNER_URL"})
        for key in ("SNAP_PLANNER_URL", "SNAP_PLANNER_MANIFEST_SHA256"):
            self.assertEqual(str(self.flow).count("secrets." + key), 1)
            self.assertIn("${{ secrets." + key + " }}", receive["env"].values())
        self.assertNotIn("SNAP_PLANNER_URL", str(self.flow["on"]))
        (evidence,) = [s for s in sign if "upload-artifact" in s.get("uses", "")]
        self.assertEqual(
            set(evidence["with"]["path"].splitlines()),
            {"${{ runner.temp }}/snap-release-logs/*." + ext for ext in ("json", "log", "md")},
        )
        (cleanup,) = [s for s in sign if s.get("if") == "always()" and "rm -rf" in s.get("run", "")]
        for name in ("snap-planner", "snap-planner.sha256"):
            self.assertIn(f'"$RUNNER_TEMP/{name}"', cleanup["run"])

    def test_both_products_and_failures_at_archive_export_and_upload(self):
        (release,) = [s for s in self.jobs["sign"]["steps"] if s.get("id") == "release"]
        commands = release["run"].split("product=", 1)
        self.assertEqual(len(commands), 2)
        body = "product=" + commands[1]
        # Only the command sequence is executed. No credentials, signing tools or network.
        harness = r"""
set -euo pipefail
project=fake
archive=archive
build=1.3.1
options=options
support=release-support.py
logs=.
raw_logs=.
packages=packages
export_dir=.
RUNNER_TEMP=.
TEAM_ID=unused
count=0
run_xcode() { echo "$1 $*" >> calls; }
ditto() { :; }
bash() {
  test "$1" = app/scripts/planner-receive.sh
  test "$2" = verify
  count=$((count+1))
  echo "verify $count" >> calls
  test "$FAIL_STEP" != "verify$count"
}
python3() {
  if [[ "$*" == *app.baseline.archive* ]]; then
    echo "content $*" >> calls
    [[ "$*" != *"$FAIL_STEP"* ]] || return 1
  elif [[ "$2" == verify-signing ]]; then
    echo "signature $4 $5 $6 $7" >> calls
    test "$FAIL_STEP" != "sign-$5" || return 1
  elif [[ "$1" == app/scripts/check-archive-privacy.py ]]; then
    echo privacy >> calls
    test "$FAIL_STEP" != privacy || return 1
  elif [[ "$2" == scan ]]; then
    echo scan >> calls
    test "$FAIL_STEP" != scan || return 1
  else
    return 1
  fi
}
"""
        (self.temp / "test.ipa").touch()
        for failure in (
            "none",
            "verify1",
            "--archive",
            "sign-archive",
            "privacy",
            "--app",
            "sign-export",
            "scan",
            "verify2",
            "verify3",
            "host",
        ):
            with self.subTest(failure=failure):
                name = "host_proof" if failure == "host" else "offline_planner"
                calls = self.temp / "calls"
                calls.write_text("")
                outcome = subprocess.run(  # noqa: S603 - isolated command harness
                    ["/bin/bash", "-c", harness + body],
                    env={"PATH": "/nonexistent", "SNAP_PRODUCT": name, "FAIL_STEP": failure},
                    cwd=self.temp,
                    capture_output=True,
                )
                trace = calls.read_text().splitlines()
                events = [line.split()[0] for line in trace]
                if failure not in {"none", "host"}:
                    self.assertNotEqual(outcome.returncode, 0)
                    self.assertNotIn("upload", events)
                    continue
                self.assertEqual(outcome.returncode, 0)
                self.assertIn("signature 1.3.1 archive --product " + name, trace)
                self.assertIn("signature 1.3.1 export --product " + name, trace)
                if failure == "host":
                    self.assertIn("-scheme HostProof -configuration HostProof", trace[0])
                    self.assertEqual(
                        events,
                        [
                            "archive",
                            "signature",
                            "privacy",
                            "export",
                            "signature",
                            "scan",
                            "upload",
                        ],
                    )
                else:
                    self.assertIn("-scheme App -configuration Release SNAP_OFFLINE=YES", trace[1])
                    self.assertIn(
                        "--version 1.0 --build 1.3.1 --options options --archive archive", trace[3]
                    )
                    self.assertIn("--app ./snap-release-inspect/Payload/App.app", trace[7])
                    self.assertEqual(
                        events,
                        [
                            "verify",
                            "archive",
                            "verify",
                            "content",
                            "signature",
                            "privacy",
                            "export",
                            "content",
                            "signature",
                            "scan",
                            "verify",
                            "upload",
                        ],
                    )

    def test_receiver_checks_run_and_main_before_restore(self):
        script = WORKFLOWS.parents[1] / "app/scripts/planner-receive.sh"
        path = self.temp / "bin"
        path.mkdir()
        for name, program in {
            "git": 'echo "$REMOTE_MAIN refs/heads/main" | tr " " "\\t"',
            "jq": "echo 2026-12-01T00:00:00Z",
            "python3": 'echo "$*" >> calls',
        }.items():
            f = path / name
            f.write_text("#!/bin/bash\n" + program + "\n")
            f.chmod(0o700)
        (self.temp / "snap-planner.sha256").write_text("c" * 64 + "\n")
        expected = self.inputs["GITHUB_SHA"]
        for action, branch, valid in (
            ("restore", expected, True),
            ("verify", expected, True),
            ("restore", "f" * 40, False),
            ("package", expected, False),
        ):
            with self.subTest(action=action, branch=branch):
                calls = self.temp / "calls"
                calls.unlink(missing_ok=True)
                env = {
                    **self.inputs,
                    "PATH": f"{path}:/usr/bin:/bin",
                    "REMOTE_MAIN": branch,
                    "RUNNER_TEMP": str(self.temp),
                    "GITHUB_RUN_ID": "768",
                    "GITHUB_RUN_ATTEMPT": "2",
                }
                result = subprocess.run(  # noqa: S603 - local receiver with test tools
                    ["/bin/bash", str(script), action], env=env, cwd=self.temp, capture_output=True
                )
                if not valid:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(calls.exists())
                    continue
                self.assertEqual(result.returncode, 0)
                actual = calls.read_text()
                self.assertIn(
                    f"planner_payload.py {action} --artifact {self.temp}/snap-planner", actual
                )
                self.assertIn(f"--source {expected} --run-id 768 --attempt 2", actual)
                self.assertIn("--generated-at 2026-12-01T00:00:00Z", actual)
                self.assertIn("--elements-sha256 " + "b" * 64, actual)
                self.assertIn("--manifest-sha256 " + "c" * 64, actual)
