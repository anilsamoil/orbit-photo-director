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
    RASTER_IDS,
    VECTOR_ID,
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
from app.tiles.rights import Rights, contains_fixture, parse_rights
from app.tiles.vectors import read_attribution, write_geojson

ASSET_NAMES = {
    "blue-marble": "blue-marble.mbtiles",
    "black-marble-2016": "black-marble-2016.mbtiles",
    "natural-earth": "natural-earth.geojson",
}


def build_baseline(
    *,
    rights: Path,
    sources: Path,
    out: Path,
    images: Mapping[str, Path] | None = None,
    natural_earth: Path | None = None,
    transport: Transport | None = None,
    clock: Clock | None = None,
    min_gap_s: float = 1.0,
    max_zoom: int = BASELINE_ZOOM_MAX,
    allow_fixture: bool = False,
) -> dict[str, object]:
    parsed = parse_rights(rights, sources)
    if contains_fixture(parsed) and not allow_fixture:
        raise PackError("fixture-refused")
    if max_zoom < BASELINE_ZOOM_MIN or max_zoom > BASELINE_ZOOM_MAX:
        raise PackError("zoom-out-of-baseline")
    out.mkdir(parents=True, exist_ok=True)
    fetcher = SingleFetch(transport or _refuse_transport, clock or Clock(), min_gap_s)
    local_images = images or {}
    for layer_id in RASTER_IDS:
        record = parsed.layers[layer_id]
        if record.maxzoom is None or max_zoom > record.maxzoom:
            raise PackError("zoom-exceeds-record", layer=layer_id)
        image = load_raster(_raster_bytes(record, local_images.get(layer_id), fetcher), max_zoom)
        tiles = tiles_from_image(image, BASELINE_ZOOM_MIN, max_zoom)
        expected = xyz_tile_count(BASELINE_ZOOM_MIN, max_zoom)
        if len(tiles) != expected:
            raise PackError("grid-incomplete", layer=layer_id)
        write_mbtiles(
            out / ASSET_NAMES[layer_id],
            metadata_for(
                {
                    "name": layer_id,
                    "attribution": record.attribution,
                    "source": record.source,
                    "licence": record.licence,
                    "credit": record.credit,
                    "retrieved": record.retrieved,
                },
                BASELINE_ZOOM_MIN,
                max_zoom,
            ),
            tiles,
        )
    vector = parsed.layers[VECTOR_ID]
    vector_bytes = _vector_bytes(vector, natural_earth, fetcher)
    write_geojson(out / ASSET_NAMES[VECTOR_ID], vector, vector_bytes)
    _write_lock(out, max_zoom)
    report = _size_report(out, parsed, max_zoom, allow_fixture, fetcher.records)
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
    return read_xyz(pack / ASSET_NAMES[layer_id], zoom, x, y)


def read_layer_attribution(pack: Path, layer_id: str) -> str:
    if layer_id == VECTOR_ID:
        return read_attribution(pack / ASSET_NAMES[layer_id])
    return read_metadata(pack / ASSET_NAMES[layer_id])["attribution"]


def list_layer_xyz(pack: Path, layer_id: str) -> list[tuple[int, int, int]]:
    return list_xyz(pack / ASSET_NAMES[layer_id])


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
    images: dict[str, Path] = {}
    if args.blue_marble is not None:
        images["blue-marble"] = args.blue_marble
    if args.black_marble is not None:
        images["black-marble-2016"] = args.black_marble
    try:
        build_baseline(
            rights=args.rights,
            sources=args.sources,
            out=args.out,
            images=images,
            natural_earth=args.natural_earth,
            transport=https_transport,
            max_zoom=args.max_zoom,
            allow_fixture=args.allow_fixture,
        )
    except PackError as error:
        print(error.code, file=sys.stderr)
        return 2
    return 0


def _raster_bytes(record, local: Path | None, fetcher: SingleFetch):
    if local is not None:
        return local
    if record.bulk_url:
        return fetcher.fetch(record.id, record.bulk_url)
    if record.upstream:
        raise PackError("per-tile-fetch-refused", layer=record.id)
    raise PackError("missing-source", layer=record.id)


def _vector_bytes(record, local: Path | None, fetcher: SingleFetch) -> Path | bytes:
    if local is not None:
        return local
    if record.bulk_url:
        return fetcher.fetch(record.id, record.bulk_url)
    raise PackError("missing-source", layer=record.id)


def _refuse_transport(_url: str) -> bytes:
    raise PackError("missing-transport")


def _write_lock(out: Path, max_zoom: int) -> None:
    assets = []
    for layer_id in (*RASTER_IDS, VECTOR_ID):
        path = out / ASSET_NAMES[layer_id]
        blob = path.read_bytes()
        assets.append(
            {
                "bytes": len(blob),
                "id": layer_id,
                "path": ASSET_NAMES[layer_id],
                "role": "vector" if layer_id == VECTOR_ID else "raster",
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
    parsed: Rights,
    max_zoom: int,
    allow_fixture: bool,
    fetches: list[FetchRecord],
) -> dict[str, object]:
    names = [ASSET_NAMES[layer_id] for layer_id in (*RASTER_IDS, VECTOR_ID)]
    measured = sum((out / name).stat().st_size for name in names)
    counts = max_zoom == BASELINE_ZOOM_MAX and not allow_fixture and not contains_fixture(parsed)
    return {
        "counts_as_app_download": counts,
        "design_estimate": {
            "assumed_payload_bytes_per_tile": 25_000,
            "rasters": 2,
            "tile_payload_bytes": design_tile_payload_bytes(),
            "tiles_per_raster": xyz_tile_count(BASELINE_ZOOM_MIN, BASELINE_ZOOM_MAX),
        },
        "fetch_count": len(fetches),
        "left_out": list(parsed.left_out),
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
