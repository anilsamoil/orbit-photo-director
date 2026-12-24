from base64 import b64encode
from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import plistlib
from struct import pack
from subprocess import CompletedProcess, run
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import call, patch
from zipfile import ZIP_DEFLATED, ZipFile

SPEC = importlib.util.spec_from_file_location(
    "release_support", Path(__file__).with_name("release-support.py")
)
support = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(support)
TEAM_ID_FIXTURE = "TEAMID0000"


class ReleaseSupportTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def test_assets_are_transferred_only_after_integrity_checks(self):
        project = self.root / "project"
        fixture = project / "public-proof" / "__g1"
        fixture.mkdir(parents=True)
        (fixture / "build.json").write_text("{}")
        (fixture.parent / "index.html").write_text("<html></html>")
        (project / "public").mkdir()
        for name in support.PROJECT_ASSETS[1:]:
            (project / name).write_text(name)

        artifact = self.root / "artifact"
        support.package_assets(project, artifact)
        destination = self.root / "native"
        destination.mkdir()
        with redirect_stdout(io.StringIO()):
            support.restore_assets(destination, artifact)
        self.assertEqual({file.name for file in destination.iterdir()}, set(support.PROJECT_ASSETS))
        manifest = json.loads((artifact / support.MANIFEST).read_text())
        self.assertIn("public-proof/__g1/build.json", manifest)
        (artifact / "public-proof" / "index.html").write_text("<html>Tampered</html>")
        aborted = self.root / "aborted"
        aborted.mkdir()
        with self.assertRaisesRegex(support.ReleaseError, "SHA-256 manifest mismatch"):
            support.restore_assets(aborted, artifact)
        self.assertEqual(list(aborted.iterdir()), [])

    def test_build_numbers_increase_across_run_boundaries(self):
        self.assertEqual(support.build_number(99, 99), "1.99.99")
        self.assertEqual(support.build_number(100, 1), "2.0.1")
        self.assertEqual(support.build_number(999_899, 99), "9999.99.99")
        for run, attempt in ((1, 100), (999_900, 1), (0, 1)):
            with self.assertRaises(support.ReleaseError):
                support.build_number(run, attempt)

    def test_export_plists_preserve_the_build_and_limit_it_to_internal_testing(self):
        options = self.root / "options"
        with patch.dict("os.environ", TEAM_ID="TEAMID0000", GITHUB_RUN_NUMBER="2", GITHUB_RUN_ATTEMPT="4"):
            support.prepare_export(options)
        self.assertEqual((options / "build-number").read_text(), "1.2.4\n")
        for destination in ("export", "upload"):
            value = plistlib.loads((options / f"{destination}.plist").read_bytes())
            self.assertEqual(value, {
                "method": "app-store-connect",
                "signingStyle": "automatic",
                "teamID": "TEAMID0000",
                "destination": destination,
                "uploadSymbols": True,
                "manageAppVersionAndBuildNumber": False,
                "testFlightInternalTestingOnly": True,
            })

    def test_cli_audience_controls_both_exports_and_the_redacted_receipt(self):
        for audience, internal_only in (("internal", True), ("external", False)):
            with self.subTest(audience=audience):
                options = self.root / audience
                with patch.dict("os.environ", TEAM_ID="TEAMID0000", GITHUB_RUN_NUMBER="3", GITHUB_RUN_ATTEMPT="1"):
                    run([sys.executable, SPEC.origin, "prepare-export", options, "--audience", audience],
                        capture_output=True, check=True, text=True)
                self.assertEqual((options / "build-number").read_text(), "1.3.1\n")
                self.assertEqual(json.loads((options / "distribution.json").read_text()), {
                    "testflight_audience": audience,
                    "internal_testing_only": internal_only,
                })
                for destination in ("export", "upload"):
                    value = plistlib.loads((options / f"{destination}.plist").read_bytes())
                    self.assertIs(value["testFlightInternalTestingOnly"], internal_only)
                    self.assertIs(value["manageAppVersionAndBuildNumber"], False)
                    self.assertEqual(value["method"], "app-store-connect")
                    self.assertEqual(value["destination"], destination)
                    self.assertEqual(value["signingStyle"], "automatic")

    def test_invalid_audience_fails_before_creating_export_options(self):
        options = self.root / "invalid"
        with self.assertRaisesRegex(support.ReleaseError, "Invalid TestFlight audience"):
            support.prepare_export(options, "externl")
        result = run([sys.executable, SPEC.origin, "prepare-export", options, "--audience", "externl"],
                     capture_output=True, check=False, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(options.exists())

    def test_published_summary_contains_only_fixed_codes_and_counts(self):
        source = self.root / "raw.log"
        output = self.root / "archive.json"
        encoded = b64encode(b"synthetic credential data").decode("ascii")
        source.write_text("\n".join([
            f"error: transport refused {encoded}",
            f"/Users/fixture-account/file.swift:2:1: error: No profiles for test.fixture {encoded}",
            'warning: Your team "FIXTURE_TEAM" has no devices from which to generate a provisioning profile',
            "warning: configuration at /home/fixture-account/settings",
            "error: another unmatched failure",
            "error: No profiles for test.fixture",
            "** ARCHIVE FAILED **",
        ]))
        result = run([sys.executable, SPEC.origin, "summarize-xcode", source, output, "archive", "65"],
                     capture_output=True, check=True, text=True)
        published = output.read_text()
        self.assertNotIn(encoded, published + result.stdout + result.stderr)
        self.assertEqual(json.loads(published), {
            "phase": "archive",
            "outcome": "failed",
            "exit_status": 65,
            "diagnostics": [
                {"code": "NO_MATCHING_PROFILE"},
                {"code": "NO_REGISTERED_DEVICES"},
                {"code": "UNCLASSIFIED_ERROR", "count": 2},
            ],
        })

    def test_recognizes_signing_build_and_upload_failures(self):
        source = self.root / "raw.log"
        output = self.root / "release.json"
        for message, expected in (
            ('error: exportArchive No signing certificate "iOS Distribution" found', "NO_SIGNING_CERTIFICATE"),
            ("error: Authentication credentials are missing or invalid", "AUTH_KEY_REJECTED"),
            ('error: No Accounts: Add an account in Accounts settings.', "ACCOUNT_NOT_FOUND"),
            ("error: Failed to register bundle identifier", "BUNDLE_ID_NOT_REGISTERED"),
            ("error: No suitable application records were found", "APP_RECORD_MISSING"),
            ("error: The license agreement must be signed", "AGREEMENT_PENDING"),
            ("error: The build number has already been used", "BUILD_NUMBER_IN_USE"),
            ("Validation failed (409)", "UPLOAD_VALIDATION_FAILED"),
            ("xcodebuild: error: Could not resolve package dependencies:", "PACKAGE_RESOLUTION_FAILED"),
            ("Command SwiftCompile failed with a nonzero exit code", "COMPILE_FAILED"),
        ):
            with self.subTest(code=expected):
                source.write_text(message)
                support.summarize_xcode(source, output, "upload", 65)
                self.assertEqual(json.loads(output.read_text())["diagnostics"], [{"code": expected}])

    def test_success_markers_depend_on_phase_and_exit_status(self):
        source = self.root / "raw.log"
        output = self.root / "release.json"
        for phase, marker, expected in (
            ("archive", "ARCHIVE", "ARCHIVE_SUCCEEDED"),
            ("export", "EXPORT", "EXPORT_SUCCEEDED"),
            ("upload", "EXPORT", "UPLOAD_SUCCEEDED"),
            ("upload", "UPLOAD", "UPLOAD_SUCCEEDED"),
        ):
            with self.subTest(phase=phase, marker=marker):
                source.write_text(f"** {marker} SUCCEEDED **\n")
                support.summarize_xcode(source, output, phase, 0)
                self.assertEqual(json.loads(output.read_text()), {
                    "phase": phase, "outcome": "succeeded", "exit_status": 0,
                    "diagnostics": [{"code": expected}],
                })
                support.summarize_xcode(source, output, phase, 65)
                self.assertEqual(json.loads(output.read_text())["diagnostics"], [])

    def test_summary_refuses_private_key_marker_even_on_discarded_line(self):
        source = self.root / "raw.log"
        source.write_bytes(support.PRIVATE_MARKER)
        with self.assertRaisesRegex(support.ReleaseError, "marker found"):
            support.summarize_xcode(source, self.root / "refused.json", "archive", 0)
        self.assertFalse((self.root / "refused.json").exists())

    def test_entitlements_request_codesign_xml(self):
        app = self.root / "App.app"
        command = ("codesign", "-d", "--entitlements", "-", "--xml", app)
        entitlements = {"com.apple.developer.team-identifier": "TEAMID0000"}
        with patch.object(support.subprocess, "run", return_value=CompletedProcess(
            command, 0, stdout=plistlib.dumps(entitlements), stderr=b"fixture diagnostic",
        )) as run:
            self.assertEqual(support.read_entitlements(app), entitlements)
        run.assert_called_once_with(command, input=None, capture_output=True, check=False)

    def test_entitlements_fall_back_to_checked_der_conversion(self):
        app = self.root / "App.app"
        xml = ("codesign", "-d", "--entitlements", "-", "--xml", app)
        der = ("codesign", "-d", "--entitlements", "-", "--der", app)
        derq = ("derq", "query", "--xml")
        encoded = b"fixture DER"
        entitlements = {"com.apple.developer.team-identifier": "TEAMID0000"}
        for status, data in ((1, b"unsupported option"), (0, b"[Dict]"), (0, b"")):
            with self.subTest(xml_status=status, xml_shape=data), patch.object(
                support.subprocess, "run", side_effect=[
                    CompletedProcess(xml, status, stdout=data),
                    CompletedProcess(der, 0, stdout=encoded),
                    CompletedProcess(derq, 0, stdout=plistlib.dumps(entitlements)),
                ],
            ) as run:
                self.assertEqual(support.read_entitlements(app), entitlements)
                self.assertEqual(run.call_args_list, [
                    call(xml, input=None, capture_output=True, check=False),
                    call(der, input=None, capture_output=True, check=False),
                    call(derq, input=encoded, capture_output=True, check=False),
                ])

    def test_entitlements_reject_nonzero_der_and_converter_statuses(self):
        for statuses, failing_tool in (((1, 1), "codesign"), ((1, 0, 1), "derq")):
            with self.subTest(tool=failing_tool), patch.object(support.subprocess, "run", side_effect=[
                CompletedProcess((), status, stdout=plistlib.dumps({})) for status in statuses
            ]) as run:
                with self.assertRaisesRegex(support.ReleaseError, f"{failing_tool} failed"):
                    support.read_entitlements(self.root / "App.app")
                self.assertEqual(run.call_count, len(statuses))

    def test_scans_uncompressed_data_inside_an_ipa(self):
        ipa = self.root / "fixture.ipa"
        with ZipFile(ipa, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr("Payload/App.app/fixture.txt", b"valid artifact")
        support.scan_artifacts([ipa])
        with ZipFile(ipa, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr("Payload/App.app/fixture.txt", b"x" * (1024 * 1024 - 3) + support.PRIVATE_MARKER)
        with self.assertRaisesRegex(support.ReleaseError, "marker found"):
            support.scan_artifacts([ipa])

    def test_published_evidence_scan_rejects_raw_team_id(self):
        evidence = self.root / "snap-release-logs"
        evidence.mkdir()
        command = [sys.executable, SPEC.origin, "scan", "--published-evidence", evidence]
        for name, redacted in (
            ("signing.log", "Team ID: matches dispatch input\n"),
            ("signing.json", '{"team": "matches dispatch input"}\n'),
            ("signing.md", "**Team ID:** matches dispatch input\n"),
        ):
            with self.subTest(name=name):
                log = evidence / name
                log.write_text(redacted.replace("matches dispatch input", TEAM_ID_FIXTURE))
                leaked = run(command, env={"TEAM_ID": TEAM_ID_FIXTURE}, capture_output=True, text=True)
                log.write_text(redacted)
                clean = run(command, env={"TEAM_ID": TEAM_ID_FIXTURE}, capture_output=True, text=True)
                self.assertEqual(leaked.returncode, 1, leaked.stderr)
                self.assertIn("Team ID found", leaked.stderr)
                self.assertNotIn(TEAM_ID_FIXTURE, leaked.stdout + leaked.stderr)
                self.assertEqual(clean.returncode, 0, clean.stderr)

    def test_general_scan_allows_team_id_in_signed_products(self):
        plist = plistlib.dumps({"TeamIdentifier": [TEAM_ID_FIXTURE]})
        archive = self.root / "fixture.xcarchive"
        archive.mkdir()
        (archive / "signing.json").write_text(json.dumps({"TeamIdentifier": [TEAM_ID_FIXTURE]}))
        ipa = self.root / "fixture.ipa"
        with ZipFile(ipa, "w", compression=ZIP_DEFLATED) as package:
            package.writestr("Payload/App.app/Info.plist", plist)
        result = run([sys.executable, SPEC.origin, "scan", archive, ipa],
                     env={"TEAM_ID": TEAM_ID_FIXTURE}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_planner_cli_refuses_proof_marker_without_signing_tools(self):
        app = self.root / "App.app"
        marker = app / "public" / "__g1"
        marker.mkdir(parents=True)
        (marker / "build.json").write_text("{}")
        (app / "Info.plist").write_bytes(plistlib.dumps({
            "CFBundleIdentifier": support.BUNDLE_ID,
            "CFBundleVersion": "1.2.4",
            "ITSAppUsesNonExemptEncryption": False,
        }))

        def reject(reason):
            result = run(  # noqa: S603
                [sys.executable, "-IBS", SPEC.origin, "verify-signing", str(app), "1.2.4",
                 "export", "--product", "offline_planner"],
                env={"TEAM_ID": TEAM_ID_FIXTURE, "PATH": ""}, cwd=self.root,
                text=True, capture_output=True,
            )
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr.strip(), reason)
            self.assertEqual(result.stdout, "")

        reject("Unexpected HostProof marker in offline planner")
        (marker / "build.json").unlink()
        marker.rmdir()
        reject("Offline planner verification failed")

    def test_planner_checks_staged_files_and_still_verifies_both_signatures(self):
        app = self.root / "App.app"
        stage = self.root / "public-offline"
        stage.mkdir()
        app.mkdir()
        info = {
            "CFBundleIdentifier": support.BUNDLE_ID,
            "CFBundleVersion": "1.2.4",
            "CFBundleShortVersionString": "1.0",
            "ITSAppUsesNonExemptEncryption": False,
            "CFBundleExecutable": "App",
            "DTPlatformName": "iphoneos",
            "UIDeviceFamily": [1, 2],
            "CAPACITOR_DEBUG": "",
            "SNAPMapSHA256": {"day": hashlib.sha256(b"map").hexdigest()},
            "UIApplicationSceneManifest": {"UISceneConfigurations": {
                "UIWindowSceneSessionRoleApplication": [
                    {"UISceneDelegateClassName": "App.SceneDelegate"}
                ]
            }},
        }
        for folder in (stage, app):
            (folder / "Info.plist").write_bytes(plistlib.dumps(info))
        privacy = Path(SPEC.origin).parents[1] / "ios/App/App/PrivacyInfo.xcprivacy"
        (app / privacy.name).write_bytes(privacy.read_bytes())
        for name, data in {
            "dist-ios/index.html": b"plan", "maps/day": b"map",
            "dist-ios-native/inventory.json": b"{}", "routes.json": b"[]",
        }.items():
            path = app / (
                "public/index.html" if name.startswith("dist-ios/") else f"SNAPOffline/{name}"
            )
            for file in (stage / "Resources" / name, path):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
        pin = hashlib.sha256(b"{}").hexdigest().encode()
        (app / "App").write_bytes(pack("<II4xI", 0xFEEDFACF, 0x0100000C, 2) + pin + b"\0")
        (app / "App").chmod(0o755)
        self.enterContext(patch.object(support, "PLANNER_STAGE", stage))
        self.assert_signatures(app, "offline_planner")

        with (
            patch.dict("os.environ", TEAM_ID=TEAM_ID_FIXTURE),
            patch.object(support, "run_silently") as tools,
        ):
            with self.assertRaisesRegex(support.ReleaseError, "missing its bundled build marker"):
                support.verify_signing(app, "1.2.4", "archive")
            (app / "SNAPOffline/maps/day").write_bytes(b"changed")
            with self.assertRaisesRegex(
                support.ReleaseError, "Offline planner verification failed"
            ):
                support.verify_signing(app, "1.2.4", "export", "offline_planner")
            tools.assert_not_called()

    def test_signing_verification_reports_only_public_fields(self):
        bundle = support.BUNDLE_ID
        app = self.root / "App.app"
        markers = app / "public" / "__g1"
        markers.mkdir(parents=True)
        (markers / "build.json").write_text("{}")
        (app / "Info.plist").write_bytes(plistlib.dumps({
            "CFBundleIdentifier": bundle,
            "CFBundleVersion": "1.2.4",
            "CFBundleShortVersionString": "1.0",
            "ITSAppUsesNonExemptEncryption": False,
        }))
        self.assert_signatures(app)

    def assert_signatures(self, app, *product):
        team = TEAM_ID_FIXTURE
        bundle = support.BUNDLE_ID
        for phase, identity, profile_type in (
            ("archive", "Apple Development", "Development"),
            ("export", "Apple Distribution", "App Store"),
        ):
            entitlements = {
                "application-identifier": f"{team}.{bundle}",
                "com.apple.developer.team-identifier": team,
            }
            profile = {
                "TeamIdentifier": [team],
                "ApplicationIdentifierPrefix": [team],
                "Entitlements": entitlements,
            }
            if phase == "archive":
                entitlements["get-task-allow"] = True
                profile["ProvisionedDevices"] = ["FIXTURE_DEVICE_IDENTIFIER"]
            signature = f"Identifier={bundle}\nTeamIdentifier={team}\nAuthority={identity}: fixture identity\n"
            results = [b"", signature.encode(), plistlib.dumps(entitlements), plistlib.dumps(profile)]
            with (
                self.subTest(phase=phase),
                patch.dict("os.environ", TEAM_ID=team),
                patch.object(support, "run_silently", side_effect=results),
                redirect_stdout(io.StringIO()) as log,
            ):
                support.verify_signing(app, "1.2.4", phase, *product)
                output = log.getvalue()
                self.assertNotIn(team, output)
                self.assertEqual(output.splitlines(), [
                    f"Build 1.2.4 · {bundle}",
                    f"Verified {phase} signature · {identity}, {profile_type} profile",
                    "Team ID: matches dispatch input",
                    f"Entitlement keys: {', '.join(sorted(entitlements))}",
                ])


if __name__ == "__main__":
    unittest.main()
