"""Stage the three reviewed baseline assets from the offline verification ZIP."""

import argparse
import ctypes
import errno
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import zipfile
from pathlib import Path

from app.tiles.errors import PackError
from app.tiles.lockcheck import check_lock

ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / "app/tiles/pack.lock.json"
PINS = ROOT / "app/tiles/pack.pins.json"
CATALOGUE = ROOT / "frontend/src/host/tile-layers.json"

ARCHIVE_SHA256 = "6872683aa41834505110bd96a84ef5843a60fd10763de839fb56bfb6f8b67bdf"
LOCK_SHA256 = "97db122ff933282233f76d35545f7772335635420175ff25be60ed6712b4361d"
PINS_SHA256 = "1f895efb7379710ea42bf8da59f0dd94d5ee7b103f953056455fb052786eef59"


def _reviewed(path: Path, expected: str) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise PackError("missing-metadata")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise PackError("metadata-digest")
    return data


def _unpack(archive: Path, directory: Path, names: set[str]) -> None:
    if archive.is_symlink() or not archive.is_file():
        raise PackError("missing-archive")
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVE_SHA256:
            raise PackError("archive-digest")
        stream.seek(0)
        with zipfile.ZipFile(stream) as bundle:
            entries = bundle.infolist()
            if sorted(entry.orig_filename for entry in entries) != sorted(names) or any(
                not stat.S_ISREG(entry.external_attr >> 16) for entry in entries
            ):
                raise PackError("archive-members")
            for name in names:
                with bundle.open(name) as source, (directory / name).open("xb") as target:
                    shutil.copyfileobj(source, target)


def verify(output: Path) -> None:
    """Read back the shipped assets without requiring the original ZIP or source files."""
    assets = json.loads(_reviewed(LOCK, LOCK_SHA256))["assets"]
    if (
        output.is_symlink()
        or not output.is_dir()
        or {p.name for p in output.iterdir()} != {a["path"] for a in assets}
    ):
        raise PackError("unexpected-output")
    for asset in assets:
        path = output / asset["path"]
        if path.is_symlink() or not path.is_file() or path.stat().st_size != asset["bytes"]:
            raise PackError("unexpected-output")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != asset["sha256"]:
                raise PackError("hash-mismatch")


def _publish(ready: Path, output: Path) -> None:
    """Publish atomically without replacing even an empty destination directory."""
    if os.name == "nt":
        try:
            ready.rename(output)
        except FileExistsError as error:
            raise PackError("output-exists") from error
        return
    libc = ctypes.CDLL(None, use_errno=True)
    source, target = os.fsencode(ready), os.fsencode(output)
    if b"\0" in source or b"\0" in target:
        raise ValueError("invalid path")
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        result = libc.renamex_np(source, target, 4)  # RENAME_EXCL
    elif sys.platform == "linux" and hasattr(libc, "renameat2"):
        result = libc.renameat2(-100, source, -100, target, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        raise PackError("exclusive-rename-unavailable")
    if result != 0:
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            raise PackError("output-exists")
        raise OSError(code, os.strerror(code))


def stage(archive: Path, output: Path) -> None:
    """Validate all six files before publishing a new output directory by rename."""
    if output.exists() or output.is_symlink():
        raise PackError("output-exists")
    lock = _reviewed(LOCK, LOCK_SHA256)
    pins = _reviewed(PINS, PINS_SHA256)
    assets = json.loads(lock)["assets"]
    names = {a[field] for a in assets for field in ("path", "source_path")}
    if (
        len(assets) != 3
        or len(names) != 6
        or any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) for name in names)
    ):
        raise PackError("archive-members")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".baseline-") as tmp:
        work = Path(tmp).resolve()
        pack = work / "pack"
        pack.mkdir()
        _unpack(archive, pack, names)
        (pack / LOCK.name).write_bytes(lock)
        (work / PINS.name).write_bytes(pins)
        errors = check_lock(pack / LOCK.name, CATALOGUE, work / PINS.name)
        if errors:
            raise PackError(errors[0])
        ready = work / "ready"
        ready.mkdir()
        for asset in assets:
            name = asset["path"]
            (pack / name).rename(ready / name)
        verify(ready)
        if output.exists() or output.is_symlink():
            raise PackError("output-exists")
        _publish(ready, output)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--archive", type=Path)
    mode.add_argument("--verify", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.verify:
            verify(args.output)
        else:
            stage(args.archive, args.output)
    except PackError as error:
        print(error.code, file=sys.stderr)
        return 1
    except (OSError, ValueError, zipfile.BadZipFile):
        print("stage-failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
