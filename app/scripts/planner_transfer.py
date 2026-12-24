"""Receive a privately staged planner ZIP before planner_payload restore and verify."""

import argparse
import json
import os
import re
import stat
import sys
import tempfile
from contextlib import closing
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from http.client import HTTPSConnection
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from app.tiles.stage import _publish  # noqa: E402

MAX_BYTES = 128 * 1024 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_MANIFEST = 64 * 1024
MAX_ENTRIES = 256
MANIFEST = "payload/planner-manifest.json"
SHA = re.compile("[0-9a-f]{64}")


def require(valid):
    if not valid:
        raise ValueError("invalid planner transfer")


def download(url: str, archive: Path) -> None:
    require(url.isascii() and url.isprintable() and not set(" #\\") & set(url))
    parts = urlsplit(url)
    require(parts.scheme == "https")
    require(re.fullmatch(r"[a-f0-9]{32}\.r2\.cloudflarestorage\.com", parts.netloc))
    require(re.fullmatch(r"/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]/[a-zA-Z0-9_./-]+\.zip", parts.path))
    require(not {"", ".", ".."}.intersection(parts.path[1:].split("/")))
    args = parse_qs(parts.query, keep_blank_values=True, strict_parsing=True, max_num_fields=16)
    require(all(len(values) == 1 and values[0] for values in args.values()))
    require(args["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"])
    require(args["X-Amz-SignedHeaders"] == ["host"] and args["X-Amz-Credential"])
    require(SHA.fullmatch(args["X-Amz-Signature"][0]))
    issued = datetime.strptime(args["X-Amz-Date"][0], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
    require(re.fullmatch("[1-9][0-9]{0,3}", args["X-Amz-Expires"][0]))
    lifetime = int(args["X-Amz-Expires"][0])
    require(lifetime <= 3600)
    require(issued <= datetime.now(UTC) < issued + timedelta(seconds=lifetime))

    with closing(HTTPSConnection(parts.netloc, timeout=60)) as connection:
        connection.request("GET", parts.path + "?" + parts.query)
        response = connection.getresponse()
        require(response.status == 200 and response.getheader("Transfer-Encoding") is None)
        length = int(response.getheader("Content-Length"))
        require(0 < length <= MAX_BYTES)
        with archive.open("xb") as output:
            while block := response.read(1024 * 1024):
                require(output.tell() + len(block) <= length)
                output.write(block)
            require(output.tell() == length)


def unpack(archive: Path, directory: Path, pin: str) -> None:
    with ZipFile(archive) as bundle:
        entries = bundle.infolist()
        require(len(entries) <= MAX_ENTRIES and sum(e.file_size for e in entries) <= MAX_BYTES)
        seen = set()
        files = {}
        folders = set()
        for entry in entries:
            path = entry.orig_filename
            require(path == entry.filename and path.startswith("payload/"))
            require(entry.compress_type in (ZIP_STORED, ZIP_DEFLATED) and not entry.flag_bits & 1)
            name = path.removesuffix("/")
            require(len(name) <= 512 and name.lower() not in seen)
            seen.add(name.lower())
            for part in name.split("/"):
                require(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9 _.-]*", part))
                require(part.lower() != "__g1" and not part.endswith((" ", ".")))
            mode = entry.external_attr >> 16
            if entry.is_dir():
                require(stat.S_ISDIR(mode) and entry.file_size == 0)
                folders.add(name)
            else:
                require(stat.S_ISREG(mode) and entry.file_size <= MAX_FILE)
                files[path] = entry

        require(files[MANIFEST].file_size <= MAX_MANIFEST)
        raw = bundle.read(MANIFEST)
        require(sha256(raw).hexdigest() == pin)
        manifest = json.loads(raw)
        require(raw == (json.dumps(manifest, sort_keys=True) + "\n").encode())
        inventory = manifest["files"]
        configs = {"config.xml", "capacitor.config.json"}
        require(configs <= inventory.keys())
        require(all(name.startswith("public-offline/") for name in inventory.keys() - configs))
        require(len(inventory) > len(configs))
        expected = {"payload/" + name: digest for name, digest in inventory.items()}
        require(MANIFEST not in expected and files.keys() == expected.keys() | {MANIFEST})
        parents = {str(p) for name in files for p in Path(name).parents}
        require(folders <= parents and not parents.intersection(files))
        paths = parents | files.keys()
        require(len({name.lower() for name in paths}) == len(paths))
        directory.mkdir(mode=0o700)
        for name, entry in files.items():
            data = raw if name == MANIFEST else bundle.read(entry)
            require(sha256(data).hexdigest() == (pin if name == MANIFEST else expected[name]))
            target = directory / name.removeprefix("payload/")
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as out:
                out.write(data)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--destination", type=Path, required=True)
    parser.add_argument("--manifest-sha256", required=True)
    args = parser.parse_args()
    try:
        require(SHA.fullmatch(args.manifest_sha256))
        dest = args.destination
        require(dest.is_absolute() and not dest.resolve().is_relative_to(ROOT))
        require(not dest.exists() and not dest.is_symlink())
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            archive = Path(tmp) / "transfer.zip"
            ready = Path(tmp) / "verified"
            download(os.environ["SNAP_PLANNER_URL"], archive)
            unpack(archive, ready, args.manifest_sha256)
            _publish(ready, dest)
    except Exception:
        # Transport and ZIP exceptions may contain the signed query or attacker-controlled text.
        print("Planner transfer failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
