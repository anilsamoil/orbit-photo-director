# Build a baseline map pack offline

Run the builder from the repository root in the project Python environment. Supply a directory of three source files, an independently reviewed JSON pin file and a **new** output directory whose parent exists. The builder does not acquire imagery. Keep large source files and generated assets outside git.

```sh
python -m app.tiles.build --inputs "$INPUTS" --pins "$PINS" --output "$NEW_PACK"
python -m app.tiles.lockcheck --lock "$NEW_PACK/pack.lock.json" --pins "$PINS"
```

## Input contract

The pin file contains two objects, `toolchain` and `sources`. Review the encoder and database versions before pinning them. Inspect the local versions with this command.

```sh
python -c 'import json, app.tiles.build as b; print(json.dumps(b.toolchain(), sort_keys=True))'
```

Each key in `sources` below maps to an object containing `path` (a distinct flat filename), `sha256` (lowercase hex), `projection`, `url` (the reviewed source product URL) and `retrieved` (the source acquisition date in YYYY-MM-DD). The product URL must use HTTPS without a query, credentials or fragment. No WMTS template or Esri product is eligible. Record the exact approved sources and dates in [SOURCES.md](SOURCES.md) when obtained. Its rights review dates are separate from acquisition dates.

| Source key | Projection | Required contents |
| --- | --- | --- |
| `blue-marble-baseline` | `equirectangular` | NASA Blue Marble Next Generation |
| `black-marble-2016-baseline` | `equirectangular` | NASA VIIRS Black Marble, static 2016 |
| `natural-earth-lines-labels` | `geojson` | Reviewed Natural Earth lines and labeled points with local image resources |

Both rasters must be single-frame, north-up, global 2:1 RGB or grayscale JPEG, PNG or TIFF files. The reader uses Pillow's normal size safeguards. Verify support for the approved full-resolution products before a release build.

Use a GeoJSON FeatureCollection with WGS84 longitude and latitude pairs. Include LineString or MultiLineString features and Point features with a nonempty `properties.name`. Include a top-level `label_images` object mapping each distinct label name to the base64 encoding of its RGBA PNG. The pin must cover this complete input, including the reviewed images. A renderer can register the decoded images under those names and draw them as icons without fetching font glyphs. Offline display still requires a host test.

## Prepare a local 4×2 GeoTIFF grid

When a product arrives in eight 500 m cells, prepare both layers together before reviewing the builder pins. Use a new directory outside the pack.

```sh
python -m app.tiles.prepare_grid --inputs "$CELLS" --pins "$GRID_PINS" --output "$PREPARED"
```

The independent grid pin file contains the same `toolchain` object and a `sources` object. Its two keys are `blue-marble-baseline` and `black-marble-2016-baseline`. Each holds eight records in any order. Each record needs these fields.

| Fields | Meaning |
| --- | --- |
| `column`, `row` | Integer columns 0–3 from west to east and rows 0–1 from north to south. The northwest corner is 180°W, 90°N. Each cell spans 90° on both axes. |
| `product` | A single `blue-marble-next-generation-YYYY-MM` plain monthly base for day or `black-marble-2016` for night. Review product identity against the source before pinning it. |
| `path`, `sha256` | A unique flat `.tif` or `.tiff` filename and the lowercase SHA-256 of its original bytes. |
| `url`, `retrieved` | Reviewed NASA HTTPS source URL and acquisition date in YYYY-MM-DD. The command only reads local files. |

Each cell must be a single north-up 21,600×21,600 classic GeoTIFF with WGS 84 geographic keys, PixelIsArea registration, degree units, positive pixel scales and an upper-left tie point matching its slot. Use interleaved 8-bit RGB or grayscale consistently within each layer. Raw, LZW, DEFLATE and PackBits blocks are supported. The reader caps directory reads at 8 MiB and both encoded and decoded compressed blocks at 16 MiB. It splits large raw strips into smaller reads. Untagged, rotated, differently registered and oversized compressed inputs require a separate source review.

Use a GeoTIFF 1.0 or 1.1 key directory with a geographic model and EPSG 4326. Optional codes must agree with the WGS 84 datum and ellipsoid, Greenwich prime meridian, metres and degrees. Explicit axis lengths, inverse flattening, unit sizes and prime meridian longitude must reference matching double values. General and geographic citations are descriptive only. The reader rejects missing required keys, duplicates, conflicting or malformed references, projected coordinates and other unsupported keys, even if the cell hash matches.

The command checks each staged cell against its pin before decoding. It averages source pixel centres into aligned 2,048×2,048 cells and assembles an 8,192×4,096 PNG per layer. The original cells stay in `$CELLS`. Keep them with `grid.pins.json`, the exact copy of the reviewed inventory. `prepared.json` records its digest and the two derived PNG hashes. Review those PNGs, source URLs, retrieval dates and hashes separately with the vector input before creating the three-record builder pins. Only the baseline uses these reduced images. Retain the full-resolution sources for higher zooms.

## Verification and size

Each MBTiles database covers zoom 0 through 5. The writer checks every 256-pixel tile against its pre-insertion XYZ digest after reopening SQLite. The builder compares SHA-256 digests of the decoded RGB tiles in coordinate order and rejects identical day and night images even when the source encodings differ. A sibling staging directory becomes the requested output only after the lock passes. Existing generations stay in place.

Keep the three source copies beside the lock for independent verification. Only the two MBTiles files and the label-bearing GeoJSON count toward `asset_bytes`. The reproducible ZIP estimate covers these same files. A signed app download needs a separate measurement.

Run `python -m pytest -q tests/test_baseline_grid.py tests/test_baseline_build.py tests/test_baseline_pack.py tests/test_tile_catalogue.py` for the offline synthetic tests. Synthetic locks are test artifacts only.

## Verify the retained baseline

The [reviewed lock](pack.lock.json) identifies the three outputs. They total 90,690,802 bytes, or 87,952,192 bytes in the local ZIP. TestFlight and App Store download sizes remain unmeasured. The [source inventory](SOURCES.md) identifies the input products.

Use an empty directory outside the source checkout for the six files. Supply the three inputs named in [the pins](pack.pins.json) and the three outputs named in the lock. Copy the reviewed lock beside the files and keep the pins separate.

```sh
cp app/tiles/pack.lock.json "$STAGE/pack.lock.json"
python -m app.tiles.lockcheck --lock "$STAGE/pack.lock.json" --pins app/tiles/pack.pins.json
```

The ordinary repository test checks the pinned metadata and requires rejection of an empty stage. Only verification with all six retained files establishes that the assets match. No imagery or rendered labels are stored in Git.

## Stage the reviewed assets for an app build

From the repository root, point `ARCHIVE` at the retained six-file
`snap-zoom0-5-verify.zip` and `OUTPUT` at a new directory under an existing
build directory outside the checkout. Use Python 3.11 or later. Staging requires
an atomic rename that preserves existing destinations, including empty directories.
On Linux this uses `renameat2` and on macOS it uses `renamex_np`.

```sh
python -m app.tiles.stage --archive "$ARCHIVE" --output "$OUTPUT"
python -m app.tiles.stage --verify --output "$OUTPUT"
```

The first command checks the reviewed ZIP, lock and input digests. It runs
`app.tiles.lockcheck` on all six files against the separate pins and tile
catalogue before publishing the two MBTiles files and the label GeoJSON
together. The second command checks the exact filenames, sizes and SHA-256
digests after staging or copying. Keep the ZIP and generated assets out of Git.

Run `python -m pytest -q tests/test_baseline_stage.py` for the synthetic
archive tests. They run offline without the retained ZIP.
