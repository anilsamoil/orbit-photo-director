"""Offline tests of the private planner download and publication boundary."""

import io
import json
import os
import stat
import sys
import tempfile
import unittest
import warnings
from contextlib import redirect_stderr, redirect_stdout
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock, patch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import planner_transfer as transfer  # noqa: E402

HOST = "a" * 32 + ".r2.cloudflarestorage.com"
KEY = "/snap-private/inputs/snap-planner-7-1.zip"
FILES = {
    "capacitor.config.json": b"config",
    "config.xml": b"widget",
    "public-offline/glyphs/Open Sans Regular/0-255.pbf": b"map",
}


def url(offset=-30):
    now = datetime.now(UTC) + timedelta(seconds=offset)
    return (
        f"https://{HOST}{KEY}?X-Amz-Algorithm=AWS4-HMAC-SHA256"
        f"&X-Amz-Date={now:%Y%m%dT%H%M%SZ}&X-Amz-Expires=3600"
        "&X-Amz-Credential=example%2Fscope&X-Amz-SignedHeaders=host&X-Amz-Signature=" + "a" * 64
    )


def archive(files=FILES, edit=None):
    hashes = {name: sha256(data).hexdigest() for name, data in files.items()}
    manifest = (json.dumps({"files": hashes}, sort_keys=True) + "\n").encode()
    members = [
        ("payload/", b"", stat.S_IFDIR),
        ("payload/public-offline/", b"", stat.S_IFDIR),
        ("payload/planner-manifest.json", manifest, stat.S_IFREG),
        *(("payload/" + k, v, stat.S_IFREG) for k, v in files.items()),
    ]
    if edit:
        edit(members)
    data = io.BytesIO()
    with ZipFile(data, "w") as z, warnings.catch_warnings():
        warnings.filterwarnings("ignore", "Duplicate name")
        for name, content, kind in members:
            entry = ZipInfo(name)
            entry.external_attr = (kind | 0o600) << 16
            z.writestr(entry, content, compress_type=ZIP_DEFLATED)
    return data.getvalue(), sha256(manifest).hexdigest()


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.parent = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.dest = self.parent / "new"
        self.http = self.enterContext(patch.object(transfer, "HTTPSConnection"))
        self.connection = self.http.return_value

    def run_transfer(self, pair=None, address=None, status=200, length=None):
        body, pin = pair or archive()
        response = Mock(status=status)
        response.getheader.side_effect = {
            "Content-Length": str(len(body) if length is None else length),
        }.get
        response.read.side_effect = io.BytesIO(body).read
        self.connection.getresponse.return_value = response
        command = ["transfer", "--destination", str(self.dest), "--manifest-sha256", pin]
        output = io.StringIO()
        with (
            patch.dict(os.environ, SNAP_PLANNER_URL=url() if address is None else address),
            patch.object(sys, "argv", command),
            redirect_stderr(output),
            redirect_stdout(output),
        ):
            code = transfer.main()
        self.assertIn(output.getvalue(), ("", "Planner transfer failed\n"))
        return code

    def reject(self, *args, **kwargs):
        self.assertEqual(self.run_transfer(*args, **kwargs), 1)
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_get_once_and_publish_exact_files(self):
        address = url()
        self.assertEqual(self.run_transfer(address=address), 0)
        self.assertEqual(self.http.call_args.args[0], HOST)
        self.connection.request.assert_called_once_with("GET", address.split(HOST)[1])
        self.connection.close.assert_called_once()
        self.assertEqual(list(self.parent.iterdir()), [self.dest])
        for name, content in FILES.items():
            self.assertEqual((self.dest / name).read_bytes(), content)
        self.assertTrue((self.dest / "planner-manifest.json").is_file())
        self.assertEqual(self.dest.stat().st_mode & 0o077, 0)

    def test_reject_unsafe_or_expired_addresses_without_request(self):
        address = url()
        for bad in [
            "",
            " " + address,
            address.replace("https:", "http:"),
            address.replace(HOST, HOST + ".example.org"),
            address.replace(HOST, "fake@" + HOST),
            address.replace(HOST, HOST + ":8000"),
            address.replace(HOST, "127.0.0.1"),
            address.replace(KEY, "/one/../bad.zip"),
            address.replace(KEY, "/one/%2e%2e/bad.zip"),
            address.replace(KEY, "/one/snap.zip\r\n"),
            address.replace(KEY, "/one/snap.html"),
            address + "#ignored",
            address.split("?")[0],
            address.replace("X-Amz-Signature", "other"),
            address.replace("X-Amz-Expires=3600", "X-Amz-Expires=3601"),
            address.replace("X-Amz-Expires=3600", "X-Amz-Expires=+3600"),
            address.replace("X-Amz-SignedHeaders=host", "X-Amz-SignedHeaders=ignored"),
            address + "&X-Amz-Expires=3",
            url(-4000),
            url(1000),
        ]:
            self.reject(address=bad)
        self.http.assert_not_called()

    def test_errors_and_redirects_never_disclose_address_or_follow(self):
        self.reject(status=307)
        self.assertEqual(self.connection.request.call_count, 1)
        self.connection.request.side_effect = OSError(url())
        self.reject()
        self.assertEqual(self.connection.request.call_count, 2)

    def test_download_limits(self):
        self.reject(length=0)
        self.reject(length=200 * 1024 * 1024)
        self.reject(length=10000)
        self.reject(length=30)
        self.reject((b"not a zip", "a" * 64))

    def test_manifest_pin_checked_before_any_payload_read(self):
        data, _ = archive()
        opened = []
        original = ZipFile.open

        def record(z, name, *args, **kwargs):
            opened.append(name.filename if isinstance(name, ZipInfo) else name)
            return original(z, name, *args, **kwargs)

        with patch.object(ZipFile, "open", record):
            self.reject((data, "0" * 64))
        self.assertEqual(opened, ["payload/planner-manifest.json"])

    def test_reject_damaged_missing_duplicate_extra_and_special_members(self):
        for edit in [
            lambda m: m.pop(),
            lambda m: m.pop(2),
            lambda m: m.append(m[-1]),
            lambda m: m.append(m[2]),
            lambda m: m.append(("payload/untracked/", b"", stat.S_IFDIR)),
            lambda m: m.append(("payload/other", b"", stat.S_IFREG)),
            lambda m: m.append(("other/", b"", stat.S_IFDIR)),
            lambda m: m.append(("payload/../../bad", b"", stat.S_IFREG)),
            lambda m: m.__setitem__(-1, (m[-1][0], b"tampered", stat.S_IFREG)),
            lambda m: m.__setitem__(-1, (*m[-1][:2], stat.S_IFLNK)),
            lambda m: m.__setitem__(0, (*m[0][:2], stat.S_IFLNK)),
            lambda m: m.__setitem__(2, (*m[2][:2], stat.S_IFLNK)),
        ]:
            self.reject(archive(edit=edit))

    def test_invalid_paths_even_if_pinned(self):
        for name in ["../bad", "a//b", "/bad", "a\\b", "a/./b", "C:/bad", "A", "A/b"]:
            self.reject(archive(FILES | {"public-offline/a": b"a", "public-offline/" + name: b"x"}))

    def test_reject_wrong_top_level_and_colliding_components_even_if_pinned(self):
        for name in [
            "extra",
            "public-proof/Info.plist",
            "public-offline/__g1/build.json",
            "public-offline/GLYPHS/other.pbf",
            "public-offline/glyphs",
        ]:
            with self.subTest(name=name):
                self.reject(archive(FILES | {name: b"other"}))

    def test_unpacked_limits(self):
        with patch.object(transfer, "MAX_FILE", 2):
            self.reject()
        with patch.object(transfer, "MAX_ENTRIES", 2):
            self.reject()
        with patch.object(transfer, "MAX_MANIFEST", 2):
            self.reject()

    def test_preserve_existing_target(self):
        self.dest.mkdir()
        self.assertEqual(self.run_transfer(), 1)
        self.assertEqual(list(self.dest.iterdir()), [])
        self.http.assert_not_called()

    def test_do_not_replace_destination_created_during_transfer(self):
        self.connection.request.side_effect = lambda *args: self.dest.mkdir()
        self.assertEqual(self.run_transfer(), 1)
        self.assertEqual(list(self.dest.iterdir()), [])
        self.assertEqual(list(self.parent.iterdir()), [self.dest])


if __name__ == "__main__":
    unittest.main()
