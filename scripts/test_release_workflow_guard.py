import tempfile
from pathlib import Path
import unittest

from check_release_workflow_guard import check, RELEASE

DISPATCH_MAIN_CHECK = """\
          if [[ "$GITHUB_REF" != refs/heads/main ]]; then
            exit 1
          fi
"""
SIGN_MAIN_CHECK = "    if: github.ref == 'refs/heads/main'\n"
CLEANUP_CONDITION = "        if: always()\n"
SCAN_STEP = """\
      - name: Check redacted release evidence
        id: check-evidence
        if: always() && steps.release.outcome != 'skipped'
        env:
          TEAM_ID: ${{ inputs.team_id }}
        run: python3 app/scripts/release-support.py scan --published-evidence "$RUNNER_TEMP/snap-release-logs"
"""
UPLOAD_STEP = """\
      - name: Upload redacted release evidence
        if: always() && steps.check-evidence.outcome == 'success'
        uses: actions/upload-artifact@0123456789abcdef0123456789abcdef01234567
        with:
          path: ${{ runner.temp }}/snap-release-logs/*.log
"""

VALID = """\
name: signing fixture
on:
  workflow_dispatch:
    inputs:
      team_id:
        type: string
jobs:
  dispatch:
    steps:
      - name: Require main
        run: |
          set -euo pipefail
""" + DISPATCH_MAIN_CHECK + """\
  sign:
""" + SIGN_MAIN_CHECK + """\
    environment: ios-release
    steps:
      - uses: example/action@0123456789abcdef0123456789abcdef01234567 # v1
      - name: Sign
        id: release
        env:
          APP_STORE_CONNECT_KEY_ID: ${{ secrets.APP_STORE_CONNECT_KEY_ID }}
        run: |
          set -euo pipefail
          release
""" + SCAN_STEP + UPLOAD_STEP + """\
      - name: Remove temporary signing credentials, raw logs and signed products
""" + CLEANUP_CONDITION + """\
        run: |
          rm -rf -- "$RUNNER_TEMP/snap-release-auth"
"""


class WorkflowGuardTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def validate(self, release=VALID):
        (self.root / RELEASE).write_text(release, encoding="utf-8")
        return check(self.root)

    def test_accepts_dispatch_with_step_credentials(self):
        self.assertEqual(self.validate(), [])

    def test_rejects_removed_published_evidence_scan(self):
        errors = self.validate(VALID.replace(SCAN_STEP, ""))
        self.assertIn(f"{RELEASE}: published-evidence scan must run between release and evidence upload", errors)

    def test_rejects_published_evidence_scan_after_upload(self):
        errors = self.validate(VALID.replace(SCAN_STEP + UPLOAD_STEP, UPLOAD_STEP + SCAN_STEP))
        self.assertIn(f"{RELEASE}: published-evidence scan must run between release and evidence upload", errors)

    def test_rejects_scan_without_published_evidence_flag(self):
        errors = self.validate(VALID.replace(" --published-evidence", ""))
        self.assertIn(f"{RELEASE}: scan step must run release-support.py scan --published-evidence", errors)

    def test_rejects_second_evidence_upload_before_scan(self):
        early_upload = """\
      - name: Upload diagnostic logs
        uses: actions/upload-artifact@0123456789abcdef0123456789abcdef01234567
        with:
          path: ${{ runner.temp }}/snap-release-logs
"""
        errors = self.validate(VALID.replace(SCAN_STEP, early_upload + SCAN_STEP))
        self.assertIn(f"{RELEASE}: sign job must have a single artifact upload for redacted release evidence", errors)

    def test_rejects_evidence_written_between_scan_and_upload(self):
        evidence_writer = """\
      - name: Write diagnostic log
        run: printf 'fixture\\n' > "$RUNNER_TEMP/snap-release-logs/diagnostic.log"
"""
        errors = self.validate(VALID.replace(UPLOAD_STEP, evidence_writer + UPLOAD_STEP))
        self.assertIn(f"{RELEASE}: evidence upload must immediately follow the published-evidence scan", errors)

    def test_rejects_parallel_upload_before_scan(self):
        parallel_upload = """\
      - parallel:
          - uses: actions/upload-artifact@0123456789abcdef0123456789abcdef01234567
            with:
              path: ${{ runner.temp }}/snap-release-logs
"""
        errors = self.validate(VALID.replace(SCAN_STEP, parallel_upload + SCAN_STEP))
        self.assertIn(f"{RELEASE}: sign job must not use parallel or background keys", errors)

    def test_rejects_background_step(self):
        errors = self.validate(VALID.replace("        id: release\n", "        id: release\n        background: true\n"))
        self.assertIn(f"{RELEASE}: sign job must not use parallel or background keys", errors)

    def test_rejects_signing_names_in_other_workflows(self):
        for text in ("# ios-release", "# APP_STORE_CONNECT_PRIVATE_KEY"):
            with self.subTest(text=text):
                (self.root / "other.yaml").write_text(text, encoding="utf-8")
                self.assertIn("contains a reserved signing name", self.validate()[0])

    def test_rejects_decoded_signing_names_in_other_workflows(self):
        for text in (
            r'env: {"\x41PP_STORE_CONNECT_KEY_ID": fixture}',
            r'env: {FIXTURE: "\x41PP_STORE_CONNECT_KEY_ID"}',
            'jobs:\n  deploy:\n    environment:\n      name: "ios-\\\n        release"\n',
            "jobs:\n  deploy:\n    environment: >-\n      ios-release\n",
        ):
            with self.subTest(text=text):
                (self.root / "other.yaml").write_text(text, encoding="utf-8")
                self.assertIn("other.yaml: contains a reserved signing name", self.validate())

    def test_rejects_invalid_yaml_in_other_workflows(self):
        (self.root / "other.yml").write_text("env: [fixture\n", encoding="utf-8")
        self.assertIn("other.yml: invalid workflow YAML", self.validate())

    def test_rejects_other_events(self):
        for event in ("push", "pull_request", "pull_request_target", "workflow_run"):
            with self.subTest(event=event):
                changed = VALID.replace("  workflow_dispatch:", f"  workflow_dispatch:\n  {event}:")
                self.assertIn("only workflow_dispatch", self.validate(changed)[0])

    def test_rejects_credentials_in_workflow_or_job_env(self):
        workflow_env = "env: { RELEASE_KEY: '${{ secrets.APP_STORE_CONNECT_KEY_ID }}' }\n"
        job_env = "    env: { APP_STORE_CONNECT_KEY_ID: fixture }\n"
        signed_job_env = VALID.replace(SIGN_MAIN_CHECK, SIGN_MAIN_CHECK + job_env)
        for changed in (workflow_env + VALID, signed_job_env):
            with self.subTest(changed=changed):
                self.assertIn("must use step-level env", self.validate(changed)[0])

    def test_rejects_wrong_environment(self):
        self.assertIn("protected environment", self.validate(VALID.replace("ios-release", "other"))[0])

    def test_rejects_protected_environment_on_another_job(self):
        changed = VALID + "  prepare:\n    environment: { name: ios-release }\n"
        self.assertIn("only the sign job", self.validate(changed)[0])

    def test_rejects_secret_reference_outside_protected_step_env(self):
        changed = VALID.replace("          release", "          release '${{ secrets.APP_STORE_CONNECT_KEY_ID }}'")
        self.assertIn("only be supplied to protected step env", self.validate(changed)[0])

    def test_rejects_shell_tracing(self):
        for command in ("set -x", "set -euxo pipefail", "set -o xtrace", "bash -x release"):
            with self.subTest(command=command):
                changed = VALID.replace("set -euo pipefail", command)
                self.assertIn("shell tracing is forbidden", self.validate(changed)[0])

    def test_rejects_unpinned_actions(self):
        for revision in ("main", "v1", "0123456"):
            with self.subTest(revision=revision):
                changed = VALID.replace("0123456789abcdef0123456789abcdef01234567", revision)
                self.assertIn("full commit SHA", self.validate(changed)[0])

    def test_rejects_cleanup_without_always(self):
        errors = self.validate(VALID.replace(CLEANUP_CONDITION, ""))
        self.assertIn(f"{RELEASE}: signing credential cleanup must run with if: always()", errors)

    def test_rejects_removed_main_ref_checks(self):
        errors = self.validate(VALID.replace(DISPATCH_MAIN_CHECK, "").replace(SIGN_MAIN_CHECK, ""))
        self.assertIn(f"{RELEASE}: dispatch job must reject refs other than refs/heads/main", errors)
        self.assertIn(f"{RELEASE}: sign job must run only on refs/heads/main", errors)

    def test_rejects_duplicate_keys(self):
        changed = VALID.replace("  workflow_dispatch:", "  push:\non:\n  workflow_dispatch:")
        self.assertIn("invalid workflow YAML", self.validate(changed)[0])


if __name__ == "__main__":
    unittest.main()
