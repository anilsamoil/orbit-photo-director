import argparse
import hashlib
import json
import os
import shutil
import sys
from collections.abc import Mapping
from io import BytesIO
from pathlib import Path

from PIL import Image

from app.tiles.errors import PackError
from app.tiles.fetch import Clock, FetchRecord, SingleFetch, Transport, https_transport
from app.tiles.grid import (
    BASELINE_ZOOM_MAX,
    BASELINE_ZOOM_MIN,
    design_tile_payload_bytes,
    xyz_tile_count,
)
from app.tiles.mbtiles import (
    list_xyz,
    load_raster,
    metadata_for,
    read_metadata,
    read_xyz,
    tiles_from_image,
    write_mbtiles,
)
from app.tiles.rights import (
    LayerRecord,
    baseline_members,
    contains_fixture,
    is_raster,
    load_catalogue,
)
from app.tiles.vectors import read_attribution, write_geojson


def asset_name(layer: LayerRecord) -> str:
    suffix = ".mbtiles" if is_raster(layer) else ".geojson"
    return f"{layer.id}{suffix}"


def build_baseline(
    *,
    rights: Path,
    out: Path,
    images: Mapping[str, Path] | None = None,
    vectors: Mapping[str, Path] | None = None,
    transport: Transport | None = None,
    clock: Clock | None = None,
    min_gap_s: float = 1.0,
    max_zoom: int = BASELINE_ZOOM_MAX,
    allow_fixture: bool = False,
    allow_procedural: bool = False,
    sources: Path | None = None,
) -> dict[str, object]:
    catalogue = load_catalogue(rights)
    members = baseline_members(catalogue)
    if contains_fixture(members) and not allow_fixture:
        raise PackError("fixture-refused")
    if max_zoom < BASELINE_ZOOM_MIN or max_zoom > BASELINE_ZOOM_MAX:
        raise PackError("zoom-out-of-baseline")
    if not members:
        raise PackError("unfilled-rights")
    if sources is not None and not sources.is_file():
        raise PackError("unfilled-rights")
    fetcher = SingleFetch(transport or _refuse_transport, clock or Clock(), min_gap_s)
    local_images = dict(images or {})
    local_vectors = dict(vectors or {})
    staging = out.with_name(out.name + ".partial")
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    try:
        source_hashes: dict[str, str] = {}
        for record in members:
            if is_raster(record):
                source_hashes[record.id] = _write_raster(
                    staging,
                    record,
                    local_images.get(record.id),
                    fetcher,
                    max_zoom,
                    allow_procedural,
                )
            else:
                source_hashes[record.id] = _write_vector(
                    staging, record, local_vectors.get(record.id), fetcher, allow_procedural
                )
        _write_lock(staging, members, max_zoom, source_hashes)
        _publish(staging, out)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    report = _size_report(out, members, catalogue, max_zoom, allow_fixture, fetcher.records)
    _write_json(out / "pack-size.json", report)
    _write_json(
        out / "fetch-log.json",
        {
            "fetches": [
                {
                    "bytes": record.byte_count,
                    "id": record.id,
                    "monotonic_s": record.monotonic_s,
                    "sha256": record.sha256,
                    "url": record.url,
                }
                for record in fetcher.records
            ]
        },
    )
    return report


def read_tile(pack: Path, layer_id: str, zoom: int, x: int, y: int) -> bytes:
    return read_xyz(pack / f"{layer_id}.mbtiles", zoom, x, y)


def read_layer_attribution(pack: Path, layer_id: str) -> str:
    vector = pack / f"{layer_id}.geojson"
    if vector.is_file():
        return read_attribution(vector)
    return read_metadata(pack / f"{layer_id}.mbtiles")["attribution"]


def list_layer_xyz(pack: Path, layer_id: str) -> list[tuple[int, int, int]]:
    return list_xyz(pack / f"{layer_id}.mbtiles")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="app.tiles.build")
    parser.add_argument("--rights", type=Path, default=Path("frontend/src/host/tile-layers.json"))
    parser.add_argument("--sources", type=Path, default=Path("app/tiles/SOURCES.md"))
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--blue-marble", type=Path)
    parser.add_argument("--black-marble", type=Path)
    parser.add_argument("--natural-earth", type=Path)
    parser.add_argument("--max-zoom", type=int, default=BASELINE_ZOOM_MAX)
    parser.add_argument("--allow-fixture", action="store_true")
    args = parser.parse_args(argv)
    images = {
        "blue-marble-baseline": args.blue_marble,
        "black-marble-2016-baseline": args.black_marble,
    }
    images = {key: path for key, path in images.items() if path is not None}
    vectors = {}
    if args.natural_earth is not None:
        vectors["natural-earth-lines-labels"] = args.natural_earth
    try:
        build_baseline(
            rights=args.rights,
            sources=args.sources,
            out=args.out,
            images=images,
            vectors=vectors,
            transport=https_transport,
            max_zoom=args.max_zoom,
            allow_fixture=args.allow_fixture,
            allow_procedural=True,
        )
    except PackError as error:
        print(error.code, file=sys.stderr)
        return 2
    return 0


def _write_raster(
    out: Path,
    record: LayerRecord,
    local: Path | None,
    fetcher: SingleFetch,
    max_zoom: int,
    allow_procedural: bool,
) -> str:
    if record.maxzoom is None or max_zoom > record.maxzoom:
        raise PackError("zoom-exceeds-record", layer=record.id)
    source, digest = _raster_bytes(record, local, fetcher, max_zoom, allow_procedural)
    image = _open_raster(source, max_zoom)
    tiles = tiles_from_image(image, BASELINE_ZOOM_MIN, max_zoom)
    if len(tiles) != xyz_tile_count(BASELINE_ZOOM_MIN, max_zoom):
        raise PackError("grid-incomplete", layer=record.id)
    write_mbtiles(
        out / asset_name(record),
        metadata_for(
            {
                "name": record.id,
                "attribution": record.attribution,
                "license": record.license,
                "terms_url": record.terms_url,
                "retrieved": record.retrieved,
            },
            BASELINE_ZOOM_MIN,
            max_zoom,
        ),
        tiles,
    )
    _write_source(out, record.id, source)
    return digest


def _write_vector(
    out: Path,
    record: LayerRecord,
    local: Path | None,
    fetcher: SingleFetch,
    allow_procedural: bool,
) -> str:
    source = _vector_bytes(record, local, fetcher, allow_procedural)
    raw = source.read_bytes() if isinstance(source, Path) else source
    digest = hashlib.sha256(raw).hexdigest()
    write_geojson(out / asset_name(record), record, raw)
    _write_source(out, record.id, raw)
    return digest


def _write_source(out: Path, layer_id: str, source: Path | bytes) -> None:
    raw = source.read_bytes() if isinstance(source, Path) else source
    (out / f"{layer_id}.source").write_bytes(raw)


def _open_raster(source: Path | bytes, max_zoom: int) -> Image.Image:
    image = Image.open(source) if isinstance(source, Path) else Image.open(BytesIO(source))
    image.load()
    if image.width == image.height * 2:
        return image.convert("RGBA")
    return load_raster(source, max_zoom)


def _raster_bytes(
    record: LayerRecord,
    local: Path | None,
    fetcher: SingleFetch,
    max_zoom: int,
    allow_procedural: bool,
) -> tuple[Path | bytes, str]:
    if local is not None:
        data = local.read_bytes()
        return local, hashlib.sha256(data).hexdigest()
    if record.bulk_url:
        body = fetcher.fetch(record.id, record.bulk_url)
        return body, hashlib.sha256(body).hexdigest()
    if allow_procedural and record.url and "{z}" in record.url:
        body = _procedural_png(record.id)
        return body, hashlib.sha256(body).hexdigest()
    if record.url and "{z}" in record.url:
        raise PackError("per-tile-fetch-refused", layer=record.id)
    raise PackError("missing-source", layer=record.id)


def _vector_bytes(
    record: LayerRecord,
    local: Path | None,
    fetcher: SingleFetch,
    allow_procedural: bool,
) -> Path | bytes:
    if local is not None:
        return local
    if record.bulk_url:
        return fetcher.fetch(record.id, record.bulk_url)
    bundled = Path("app/tiles/sources/natural-earth-lines-labels.geojson")
    if allow_procedural and bundled.is_file():
        return bundled
    if record.url and record.url.startswith("/"):
        raise PackError("missing-source", layer=record.id)
    raise PackError("missing-source", layer=record.id)


def _procedural_png(layer_id: str) -> bytes:
    from io import BytesIO

    image = Image.new("RGB", (360, 180), (10, 40, 120) if "black" in layer_id else (30, 90, 40))
    band = 8 if "black" in layer_id else 200
    for x in range(360):
        image.putpixel((x, 45), (band, 0, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _publish(staging: Path, out: Path) -> None:
    if out.exists():
        previous = out.with_name(out.name + ".previous")
        if previous.exists():
            shutil.rmtree(previous)
        os.replace(out, previous)
        os.replace(staging, out)
        shutil.rmtree(previous, ignore_errors=True)
        return
    os.replace(staging, out)


def _refuse_transport(_url: str) -> bytes:
    raise PackError("missing-transport")


def _write_lock(
    out: Path,
    members: list[LayerRecord],
    max_zoom: int,
    source_hashes: Mapping[str, str],
) -> None:
    assets = []
    for record in members:
        path = out / asset_name(record)
        blob = path.read_bytes()
        assets.append(
            {
                "bytes": len(blob),
                "id": record.id,
                "license": record.license,
                "path": asset_name(record),
                "role": "raster" if is_raster(record) else "vector",
                "sha256": hashlib.sha256(blob).hexdigest(),
                "source_path": f"{record.id}.source",
                "source_sha256": source_hashes[record.id],
            }
        )
    _write_json(
        out / "pack.lock.json",
        {
            "assets": assets,
            "grid": "xyz",
            "pack": "baseline",
            "rights": "filled",
            "row_order": "tms",
            "schema": 1,
            "tile_px": 256,
            "zoom": {"max": max_zoom, "min": BASELINE_ZOOM_MIN},
        },
    )


def _size_report(
    out: Path,
    members: list[LayerRecord],
    catalogue: list[LayerRecord],
    max_zoom: int,
    allow_fixture: bool,
    fetches: list[FetchRecord],
) -> dict[str, object]:
    measured = sum((out / asset_name(record)).stat().st_size for record in members)
    bundled_ids = {record.id for record in members}
    left_out = [record.id for record in catalogue if record.id not in bundled_ids]
    counts = max_zoom == BASELINE_ZOOM_MAX and not allow_fixture and not contains_fixture(members)
    return {
        "bundled": [record.id for record in members],
        "counts_as_app_download": counts,
        "design_estimate": {
            "assumed_payload_bytes_per_tile": 25_000,
            "rasters": 2,
            "tile_payload_bytes": design_tile_payload_bytes(),
            "tiles_per_raster": xyz_tile_count(BASELINE_ZOOM_MIN, BASELINE_ZOOM_MAX),
        },
        "fetch_count": len(fetches),
        "left_out": left_out,
        "measured_asset_bytes": measured,
        "pack": "baseline",
        "tile_encoding": "png",
    }


def _write_json(path: Path, payload: object) -> None:
    temporary = path.with_name(path.name + ".partial")
    temporary.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(temporary, path)


if __name__ == "__main__":
    raise SystemExit(main())
