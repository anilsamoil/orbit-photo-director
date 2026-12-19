"""Exercise the unprivileged builder boundary and the dependency-free handoff."""

import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from argparse import Namespace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import planner_payload as payload  # noqa: E402


def sha(data):
    return hashlib.sha256(data).hexdigest()


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def utc(offset=0):
    return (datetime.now(UTC) + timedelta(hours=offset)).strftime("%Y-%m-%dT%H:%M:%SZ")


class TransferTests(unittest.TestCase):
    def setUp(self):
        temp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.root = temp / "checkout"
        self.project = self.root / "project"
        self.project.mkdir(parents=True)
        self.enterContext(patch.object(payload, "ROOT", self.root))
        self.enterContext(patch.object(payload, "PROJECT", self.project))
        self.enterContext(patch("subprocess.run", side_effect=self.git))
        self.args = Namespace(
            action="package",
            source="a" * 40,
            artifact=temp / "transfer",
            run_id="2",
            attempt="3",
            elements_sha256="b" * 64,
            generated_at=utc(-1),
            elements=temp / "elements",
            map_archive=temp / "maps.zip",
        )
        self.head = self.args.source
        self.status = ""
        self.artifact = self.args.artifact
        self.offline = self.artifact / "public-offline"
        self.resources = self.offline / "Resources"
        put(self.root / "app/www/index.html", b"placeholder")
        put(self.root / "frontend/src/host/routes.json", b"routes")
        put(self.root / "app/capacitor.config.json", b'{"appId":"test.snap"}')
        lock = temp / "lock"
        lock.write_text(
            json.dumps({"assets": [{"path": "map", "bytes": 3, "sha256": sha(b"map")}]})
        )
        self.enterContext(
            patch.multiple(payload.maps, LOCK=lock, LOCK_SHA256=sha(lock.read_bytes()))
        )
        self.stages = []
        self.stub = SimpleNamespace(stage=self.stage)
        self.enterContext(patch.dict(sys.modules, {"app.baseline.prepare_ios": self.stub}))

    def git(self, cmd, **kwargs):
        return SimpleNamespace(stdout={"rev-parse": self.head, "status": self.status}[cmd[1]])

    def stage(self, elements, pin, when, *, map_archive, verify):
        self.assertEqual(
            (elements, pin, when, map_archive),
            (
                self.args.elements,
                self.args.elements_sha256,
                self.args.generated_at,
                self.args.map_archive,
            ),
        )
        self.stages.append(verify)
        if verify:
            return
        offline = self.project / "public-offline"
        resources = offline / "Resources"
        native = resources / "dist-ios-native"
        put(self.project / "capacitor.config.json", b'{"appId":"test.snap"}')
        put(
            self.project / "config.xml",
            b'<?xml version="1.0" encoding="UTF-8"?>\n'
            b'<widget id="test.snap" version="1.0.0" xmlns="http://www.w3.org/ns/widgets"/>\n',
        )
        put(self.project / "public/index.html", b"placeholder")
        put(offline / "Info.plist", b"info")
        put(resources / "routes.json", b"routes")
        put(resources / "dist-ios/index.html", b"planner")
        put(resources / "maps/map", b"map")
        put(native / "inventory.json", b"inventory")
        put(
            native / "baseline/index.json",
            json.dumps(
                {
                    "elements_sha256": pin,
                    "startup": {"kind": "public", "snapshotVersion": "v"},
                }
            ).encode(),
        )
        put(
            native / "baseline/manifest.json",
            json.dumps(
                {
                    "generated_at": when,
                    "tle_epoch": utc(-2),
                    "version": "v",
                }
            ).encode(),
        )
        digest = sha(b"inventory")
        put(
            offline / "PublicBuild.swift",
            f'enum PublicBuild {{\n  static let inventorySHA256 = "{digest}"\n}}\n'.encode(),
        )

    def package(self):
        self.args.manifest_sha256 = payload.run(self.args)
        self.assertEqual(self.stages, [False, True])
        self.assertEqual(
            sha((self.artifact / payload.MANIFEST).read_bytes()), self.args.manifest_sha256
        )
        shutil.rmtree(self.project)
        self.project.mkdir()
        self.args.action = "restore"

    def reject(self, message):
        with self.assertRaisesRegex(ValueError, message):
            payload.run(self.args)
        self.assertEqual(list(self.project.iterdir()), [])

    def test_verified_restore_and_independent_readback(self):
        self.package()
        self.assertEqual(payload.run(self.args), self.args.manifest_sha256)
        self.assertEqual({p.name for p in self.project.iterdir()}, set(payload.ASSETS))
        with self.assertRaisesRegex(ValueError, "existing-project-assets"):
            payload.run(self.args)
        self.args.action = "verify"
        self.assertEqual(payload.run(self.args), self.args.manifest_sha256)
        self.assertEqual(self.stages, [False, True])
        put(self.project / "config.xml", b"changed")
        with self.assertRaisesRegex(ValueError, "restored-payload-mismatch"):
            payload.run(self.args)

    def test_failed_fresh_rebuild_does_not_publish(self):
        def fail(*args, **kwargs):
            if kwargs["verify"]:
                raise ValueError("rebuild-failed")
            self.stage(*args, **kwargs)

        with patch.object(self.stub, "stage", side_effect=fail):
            with self.assertRaisesRegex(ValueError, "rebuild-failed"):
                payload.run(self.args)
        self.assertFalse(self.artifact.exists())

    def test_unchecked_configuration_sibling_fails_before_packaging(self):
        def wrong_widget(*args, **kwargs):
            self.stage(*args, **kwargs)
            if not kwargs["verify"]:
                put(self.project / "config.xml", b'<widget id="wrong"/>')

        with patch.object(self.stub, "stage", side_effect=wrong_widget):
            with self.assertRaisesRegex(ValueError, "wrong-project-resource"):
                payload.run(self.args)
        self.assertFalse(self.artifact.exists())

    def test_placeholder_is_not_transferred_or_accepted_on_receiver(self):
        self.package()
        self.assertFalse((self.artifact / "public").exists())
        put(self.project / "public/index.html", b"placeholder")
        with self.assertRaisesRegex(ValueError, "existing-project-assets"):
            payload.run(self.args)
        self.assertFalse((self.project / "public-offline").exists())

    def test_wrong_or_dirty_source(self):
        self.package()
        self.head = "f" * 40
        self.reject("unexpected-source")
        self.head = self.args.source
        self.status = "?? new"
        self.reject("dirty-source")

    def test_mixed_origin_or_run(self):
        self.package()
        for field, bad in (
            ("attempt", "4"),
            ("run_id", "9"),
            ("generated_at", utc(-2)),
            ("elements_sha256", "c" * 64),
            ("manifest_sha256", "d" * 64),
        ):
            with self.subTest(field=field), patch.object(self.args, field, bad):
                self.reject("payload-mismatch")
        with patch.object(self.args, "source", "e" * 40):
            self.head = self.args.source
            self.reject("payload-mismatch")

    def test_removed_or_extra_assets(self):
        self.package()
        for path in (
            self.artifact / "public-proof/__g1/build.json",
            self.resources / "extra",
            self.resources / "dist-ios/__g1/build.json",
        ):
            with self.subTest(path=path):
                put(path, b"fixture")
                self.reject("artifact-members|payload-mismatch|unexpected-asset")
                path.unlink()
                if path.parent.name == "__g1":
                    path.parent.rmdir()
                if path.parent.parent.name == "public-proof":
                    path.parent.parent.rmdir()
        (self.resources / "dist-ios-native/inventory.json").unlink()
        self.reject("payload-mismatch")

    def test_link_even_to_identical_bytes(self):
        self.package()
        file = self.resources / "routes.json"
        file.unlink()
        file.symlink_to(self.root / "frontend/src/host/routes.json")
        self.reject("unexpected-asset")

    def test_rewritten_receipt_does_not_reseal_content(self):
        self.package()
        put(self.offline / "Info.plist", b"old")
        data = payload.manifest(self.artifact, payload.identity(self.args))
        (self.artifact / payload.MANIFEST).write_bytes(data)
        self.reject("payload-mismatch")

    def test_reject_placeholder_compiled_injection_and_changed_map_even_before_transfer(self):
        self.package()
        for path, bad, failure in (
            ("Resources/dist-ios/index.html", b"placeholder", ValueError),
            ("PublicBuild.swift", b"new code", ValueError),
            ("Resources/maps/map", b"bad", payload.PackError),
        ):
            with self.subTest(path=path):
                file = self.offline / path
                old = file.read_bytes()
                file.write_bytes(bad)
                with self.assertRaises(failure):
                    payload.check_planner(self.artifact, payload.identity(self.args))
                file.write_bytes(old)

    def test_epoch_and_generation_window(self):
        self.package()
        file = self.resources / "dist-ios-native/baseline/manifest.json"
        plan = json.loads(file.read_bytes())
        for epoch, generated in ((-48, -1), (0, -1), (-2, 1)):
            with self.subTest(epoch=epoch, generated=generated):
                plan.update(tle_epoch=utc(epoch), generated_at=utc(generated))
                file.write_text(json.dumps(plan))
                self.args.generated_at = plan["generated_at"]
                with self.assertRaisesRegex(ValueError, "orbit-outside-build-window"):
                    payload.check_planner(self.artifact, payload.identity(self.args))


if __name__ == "__main__":
    unittest.main()
