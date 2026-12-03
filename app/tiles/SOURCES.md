# Baseline pack sources

This file is the human half of the rights record for the baseline map pack. It has no source, licence, credit, retrieval date, or attribution yet. The builder reads those fields from here and from the machine half. It does not invent them.

The machine half is a JSON document, default path `frontend/src/host/tile-layers.json`, with a `layers` array. The baseline builder uses entries whose `policy` is `baseline` and whose `id` is one of:

- `blue-marble` (`kind` `raster`)
- `black-marble-2016` (`kind` `raster`)
- `natural-earth` (`kind` `vector`)

Each of those entries has `attribution`, `source`, `licence`, `credit`, `retrieved` (`YYYY-MM-DD`), and `maxzoom` on the rasters. Optional `upstream` is a WMTS template kept for the catalogue. The builder does not expand it into one request per tile. Optional `bulk_url` is fetched once per layer, with a gap between layers. A local image or GeoJSON passed to the build is used instead of `bulk_url`.

Fill one section here for each id. The labeled values must match the JSON entry for that id:

```
## <id>
- Source: <dataset name>
- Licence: <licence or terms name>
- Credit: <credit line>
- Retrieved: <YYYY-MM-DD>
- Attribution: <line stored with the asset>
```

`blue-marble.mbtiles` and `black-marble-2016.mbtiles` store 256-pixel tiles for XYZ zoom 0 to 5, with TMS row numbers, and copy those fields into the database metadata. `natural-earth.geojson` is a FeatureCollection of lines and point features with a `name`, plus the same fields. Glyphs already shipped with the app draw the labels. A feature that points at a remote URL is rejected.

`pack.lock.json` pins SHA-256 and byte size for those three files after a build. Until the rights record is filled, the pins in git are null and the binaries stay out of git. A fixture value containing `FIXTURE-NOT-A-LICENCE` is for tests and is refused unless the build is explicitly marked as a fixture. That fixture size is not the app download.
