import argparse
import hashlib
import json
import os
import sys
from collections.abc import Mapping
from pathlib import Path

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
    out.mkdir(parents=True, exist_ok=True)
    fetcher = SingleFetch(transport or _refuse_transport, clock or Clock(), min_gap_s)
    local_images = images or {}
    local_vectors = vectors or {}
    for record in members:
        if is_raster(record):
            _write_raster(out, record, local_images.get(record.id), fetcher, max_zoom)
        else:
            _write_vector(out, record, local_vectors.get(record.id), fetcher)
    _write_lock(out, members, max_zoom)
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
    if sources is not None and not sources.is_file():
        raise PackError("unfilled-rights")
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
) -> None:
    if record.maxzoom is None or max_zoom > record.maxzoom:
        raise PackError("zoom-exceeds-record", layer=record.id)
    image = load_raster(_raster_bytes(record, local, fetcher), max_zoom)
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


def _write_vector(out: Path, record: LayerRecord, local: Path | None, fetcher: SingleFetch) -> None:
    write_geojson(out / asset_name(record), record, _vector_bytes(record, local, fetcher))


def _raster_bytes(record: LayerRecord, local: Path | None, fetcher: SingleFetch) -> Path | bytes:
    if local is not None:
        return local
    if record.bulk_url:
        return fetcher.fetch(record.id, record.bulk_url)
    if record.url and "{z}" in record.url:
        raise PackError("per-tile-fetch-refused", layer=record.id)
    raise PackError("missing-source", layer=record.id)


def _vector_bytes(record: LayerRecord, local: Path | None, fetcher: SingleFetch) -> Path | bytes:
    if local is not None:
        return local
    if record.bulk_url:
        return fetcher.fetch(record.id, record.bulk_url)
    if record.url and record.url.startswith("/"):
        raise PackError("missing-source", layer=record.id)
    raise PackError("missing-source", layer=record.id)


def _refuse_transport(_url: str) -> bytes:
    raise PackError("missing-transport")


def _write_lock(out: Path, members: list[LayerRecord], max_zoom: int) -> None:
    assets = []
    for record in members:
        path = out / asset_name(record)
        blob = path.read_bytes()
        assets.append(
            {
                "bytes": len(blob),
                "id": record.id,
                "path": asset_name(record),
                "role": "raster" if is_raster(record) else "vector",
                "sha256": hashlib.sha256(blob).hexdigest(),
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
