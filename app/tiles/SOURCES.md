# Imagery and data sources

This inventory does not grant a licence. It records the sources, credit lines, and retrieval dates required by W-40, W-41, and W-43.

App context: SNAP is a free App Store app with no ads and no purchases. The owner directed that non-commercial use rights apply (3 December 2026, 2:13 PM CT).

Code basis: `origin/main` at `ba6c71f9e302ac06abe7b1690deff4e51bf66103`, read only. Rights analysis and official term quotes live in `rights-2026-12-03.md` in the same prep folder. Use that record when a clause must be cited.

`frontend/src/host/tile-layers.json` is the machine-readable catalogue. Architecture requires each tile layer to have an id, an upstream URL template, attribution text, a deepest zoom, and a storage policy. The draft catalogue also stores `license`, `terms_url`, `retrieved`, `bundling_allowed`, and `enabled_on_ios`.

Do not enable a source that has no row here. If terms are unclear, leave the source out of the pack and write it in `FOLLOWUPS.md` (W-40 trap).

## Baseline pack (W-40)

Storage policy `baseline`. Bundled at zoom 0 to 5. Built from NASA full-resolution source images, not a bulk GIBS tile harvest. Natural Earth is a separate GeoJSON asset.

### NASA Blue Marble Next Generation

- Role: day-side Earth raster.
- Current website template: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg`
- Pack method: tile NASA's full-resolution source images on the build machine. The [July 2004 base](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-map/) was retrieved on 2026-12-16. See [grid inputs](grid.pins.json) for all eight source URLs and hashes.
- Licence: NASA ESDIS Data Use Guidance. Unmarked NASA-led mission data are CC0. NASA material that is not copyrighted may be reproduced and distributed without further permission. Do not imply NASA endorsement.
- Terms: https://www.earthdata.nasa.gov/engage/open-data-services-software-policies/data-use-guidance
- Also: https://www.earthdata.nasa.gov/engage/open-data-services-software/earthdata-developer-portal/gibs-api
- Retrieved: 2026-12-03
- Attribution (show offline): "We acknowledge the use of imagery provided by services from NASA's Global Imagery Browse Services (GIBS), part of NASA's Earth Science Data and Information System (ESDIS). Blue Marble Next Generation courtesy of NASA."
- Bundling: allowed.
- Verdict: OK.

### NASA VIIRS Black Marble 2016

- Role: night lights raster. Static 2016 composite only.
- Current website template: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png`
- Pack method: same full-resolution build rule as Blue Marble. Source caps at zoom 8. The [2016 mosaic](https://science.nasa.gov/earth/earth-observatory/earth-at-night/maps/) was retrieved on 2026-12-16. The [grid inputs](grid.pins.json) pin its eight source files.
- Licence and terms: same NASA ESDIS and GIBS pages, retrieved 2026-12-03.
- Attribution (show offline): "Night lights: NASA GIBS VIIRS Black Marble (static 2016)", plus the GIBS acknowledgement.
- Bundling: allowed.
- Verdict: OK.

### Natural Earth lines and labels

The [5.1.2 data](https://github.com/nvkelso/natural-earth-vector/releases/tag/v5.1.2) was prepared on 2026-12-16. The [input pins](pack.pins.json) cover the prepared GeoJSON and both raster inputs.

- Role: coastlines and labels for offline drawing.
- Current website asset: `/ne_110m_coastline.geojson`. W-40 also bundles the resources needed to render labels offline.
- Licence: public domain.
- Terms: https://www.naturalearthdata.com/about/terms-of-use/
- Retrieved: 2026-12-03
- Attribution (optional under the licence, required by W-40 and W-42): "Coastlines: Natural Earth." Or "Made with Natural Earth."
- Bundling: allowed.
- Verdict: OK.

No Esri tile goes in this pack.

## Earth pack (W-43)

Storage policy `earth-pack`. Downloaded once after install, kept across updates, zoom 6 to 8, same two NASA rasters. Build from NASA full-resolution source images in resumable chunks. Pin SHA-256 values in `app/tiles/pack.lock.json`.

Licence, terms, retrieval date, and attribution are the same as the baseline rasters above. Record the exact source image URLs when the pack is first built.

Do not bulk-request GIBS tiles to build the pack.

## Detail packs (W-45)

Storage policy `detail`. Zoom 9 to 12, 20 GB budget by default, verified public targets only.

### NASA HLS (first candidate, not enabled)

- Role: higher-zoom imagery at public targets.
- URL template: not present in `origin/main`. Do not request tiles until the exact GIBS or CMR layer id and the L30 versus S30 mix are written here.
- Licence: HLSL30 is a NASA/USGS Landsat product. Treat unmarked NASA-led data as CC0 under the ESDIS Data Use Guidance. HLSS30 also includes Copernicus Sentinel-2 data. The Copernicus Sentinel Legal Notice allows reproduction, distribution, communication to the public, and adaptation, and requires "Contains modified Copernicus Sentinel data [Year]" when the data are adapted.
- Terms: https://www.earthdata.nasa.gov/engage/open-data-services-software-policies/data-use-guidance
- Also: https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice
- Product DOIs: https://doi.org/10.5067/HLS/HLSL30.002 and https://doi.org/10.5067/HLS/HLSS30.002
- Retrieved: 2026-12-03
- Attribution: "NASA HLS. Landsat data courtesy of NASA/USGS." Add "Contains modified Copernicus Sentinel data [Year]" when S30 is used. Add the GIBS acknowledgement if the tiles come from GIBS.
- Bundling: allowed once the layer is recorded.
- Verdict: OK after the exact layer is recorded. Leave disabled until then.
- The standalone HLS product-description page returned almost no licence body. Rely on the ESDIS guidance and the Copernicus notice until a product-page licence paragraph is pasted here.

## Durable live layers

### NASA GIBS VIIRS NOAA-21 true colour

- Template: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA21_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`
- Policy: `durable`, latest two days only, inside the 512 MiB tile-store cap.
- Licence and terms: NASA ESDIS Data Use Guidance and the GIBS acknowledgement page, retrieved 2026-12-03.
- Attribution: "Imagery from NASA GIBS", plus the full GIBS acknowledgement.
- Bundling: not for this daily layer.
- Verdict: OK, with a short durable cache.

### SNAP forecast cloud frames

- Role: display frames of the Open-Meteo GFS cloud field, stored under the `durable` policy at `/clouds-fcst/{run}/{frame}/{z}/{x}/{y}.png`, zoom cap 3.
- Source: Open-Meteo GFS. The raster is a display transformation of that field. It is not a NASA MODIS product.
- Licence: CC BY 4.0. https://open-meteo.com/en/licence
- Attribution: "Weather data by Open-Meteo.com", with the licence link. Each frame samples the nearest GFS grid cell, warps that sample into Web Mercator, and converts cloud fraction to opacity with a thresholded ramp. That is a raster transformation, not a rounded percentage label.
- Bundling: not allowed.

### At-pass cloud samplers

- These samplers feed the generator score. They are not the forecast raster.
- GIBS MODIS cloud fraction, NICT Himawari tiles, and EUMETSAT WMS `msg_fes:ir108` can still be sampled at a pass.
- NICT Himawari and near-real-time EUMETSAT Level 1 data are not cleared for the iOS score. W-12 owns replacing those samples. The iOS app withholds their scores, fractions, and classifications before a card, pin, or log can read them.

## Session layers

### NASA GIBS GOES-East and GOES-West Clean IR

- Templates:
  - `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/{time}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`
  - `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-West_ABI_Band13_Clean_Infrared/default/{time}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`
- Policy: `session`.
- Licence: NASA GIBS plus ESDIS guidance. GOES is NOAA data. The NWS disclaimer treats NWS web information as public domain unless noted otherwise, with no copyright claim, no endorsement, and no modified content presented as official. A NESDIS-specific GOES page was not retrieved.
- Terms: GIBS API page and https://www.weather.gov/disclaimer/ , retrieved 2026-12-03.
- Attribution: "Live IR: NASA GIBS (GOES) and NOAA", plus the GIBS acknowledgement.
- Bundling: not allowed.
- Verdict: OK as a session layer.

### NASA GIBS Himawari AHI Clean IR

- Template: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/Himawari_AHI_Band13_Clean_Infrared/default/{time}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`
- Status: present in origin/main Live IR. **Disabled on iOS in the draft catalogue.**
- Reason: Himawari data is a Japan Meteorological Agency product. ESDIS says non-NASA data follows the sponsoring organization's licence. JMA's researcher-program common notes prohibit commercial use of the data and of processed products in principle. GIBS hosting is not a recorded JMA grant.
- Terms: https://www.data.jma.go.jp/mscweb/ja/info/resercher.html , retrieved 2026-12-03.
- Verdict: NOT OK for the App Store candidate until written permission is recorded.
- Action: drop from the iOS Live IR set, or obtain written JMA permission.

### SSEC RealEarth Meteosat enhanced IR

- Product: `Met11-SEVIRI-FD-BAND09-enh`
- Template: `https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh&x={x}&y={y}&z={z}&_v={time}`
- Status: **disabled on iOS**, as already required by ARCHITECTURE.md and W-41. The website still uses it.
- RealEarth terms (https://www.ssec.wisc.edu/realearth/terms-of-use/ , 2026-12-03): public use of visualizations through websites, devices, and API is freely available. Required credit: "Source: SSEC RealEarth, UW-Madison". Cache and offline packing are not stated.
- EUMETSAT Data Policy (https://www-cdn.eumetsat.int/files/2026-01/45173%20-%20Data_Policy.pdf , amended 25 November 2025): Art. 6(3) requires "[Contains modified] EUMETSAT [Meteosat/Metop] [data/product] [Year]". The official Core versus Recommended category of this exact enhanced product was not verified. Recommended Level 1 data with latency under 1 hour may require a paid licence and bars operational use under the Personal Use path.
- Verdict: UNVERIFIED, keep disabled. Bundling is not allowed.
- If later enabled, show both credits whenever the imagery is visible, including from any permitted session cache, and record the retention window here.

## Online-only layers (Esri)

Storage policy `online`. Prefetch and disk retention stay off on iOS (D-7, W-41). These layers are for on-demand rendering only, and only while the app remains free, with no ads and no purchases.

### Esri World Dark Gray Base

- Template: `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`
- Terms: https://www.esri.com/en-us/legal/terms/web-site-service Art. 2.2 (noncommercial grant, required Esri attribution) and Art. 2.3(e) (no systematic harvest). The ArcGIS Online terms summary (21 April 2025) forbids harvesting, redistributing, or self-hosting basemap tiles. Offline use is limited to Esri Content Packages used with Esri software.
- Retrieved: 2026-12-03
- Attribution: "Tiles © Esri. Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community."
- Bundling: not allowed.
- Verdict: OK only live.

### Esri World Imagery

- Template: `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`
- Same Esri terms. The official item licence (retrieved 2026-12-03) is the Esri Master License Agreement, and it states that the layer "is not intended to be used to export tiles for offline."
- Attribution (official `accessInformation` on 2026-12-03): "Imagery © Esri. Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community." This replaces the stale origin/main string that still names Maxar and GeoEye.
- Bundling: not allowed.
- Verdict: OK only live. A separate Vantor licence text was not retrieved.

### Esri World Boundaries and Places

- Template: `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`
- Same Esri terms, retrieved 2026-12-03.
- Attribution (official MapServer `copyrightText`): "Labels © Esri. Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community."
- Bundling: not allowed.
- Verdict: OK only live.

## Other data sources that can reach users

These are not tile layers. They still need credits when their data is shown.

### Open-Meteo observed weather

- Endpoint: `https://api.open-meteo.com/v1/forecast`
- Terms: https://open-meteo.com/en/terms and https://open-meteo.com/en/licence , retrieved 2026-12-03.
- The free API is for non-commercial use. The listed examples include private or non-profit apps with no subscriptions or advertising. Data is CC BY 4.0.
- Rate limits: 10,000 calls per day, 5,000 per hour, 600 per minute.
- Attribution (required, including offline cached views): "Weather data by Open-Meteo.com" linking to https://open-meteo.com/, plus a CC BY 4.0 licence link, plus a disclosure of any changes.
- Verdict: OK. This is the W-71 line-392 check. This row is the observed forecast-API weather, not the GFS model endpoint.

### Open-Meteo GFS

- Endpoint: `https://api.open-meteo.com/v1/gfs`
- Same terms, licence, rate limits, and required attribution as the observed Open-Meteo row.
- This is the model forecast used for forward cloud fields. It is not an observation.
- Verdict: OK under the same non-commercial terms. Show the same credit, licence link, and change disclosure wherever a GFS field is visible, including offline.

### NASA FIRMS

- Endpoint: `https://firms.modaps.eosdis.nasa.gov/data/active_fire/modis-c6.1/csv/MODIS_C6_1_Global_24h.csv` (CSV, not WMS)
- Terms: NASA ESDIS Data Use Guidance, retrieved 2026-12-03.
- Attribution: "Fire detections: NASA FIRMS, via LANCE."
- Verdict: OK to show a detection count and distance. Do not bundle the feed.

### NOAA GLM

- Buckets: `noaa-goes19` and `noaa-goes18` on `s3.amazonaws.com`, prefix `GLM-L2-LCFA/{year}/{doy}/{hour}/`.
- Terms: https://www.weather.gov/disclaimer/ , retrieved 2026-12-03.
- Attribution: "Lightning: NOAA GOES Geostationary Lightning Mapper."
- Verdict: OK as an observed lightning source. Blitzortung stays off on iOS.

### NOAA NHC

- Endpoint: `https://www.nhc.noaa.gov/CurrentStorms.json`
- Terms: https://www.weather.gov/disclaimer/ , retrieved 2026-12-03.
- Attribution: "Hurricanes: NOAA National Hurricane Center."
- Verdict: OK to show a nearby storm name and classification.

### NOAA AWC

- App route: `/api/wx`. Upstream: `https://aviationweather.gov/api/data/metar` and `https://aviationweather.gov/api/data/taf`.
- Terms: https://www.weather.gov/disclaimer/ , retrieved 2026-12-03.
- Attribution: "Aviation weather: NOAA Aviation Weather Center."
- Verdict: OK to show METAR and TAF beside a pass.

### NOAA SWPC aurora and Kp

- Endpoints: `https://services.swpc.noaa.gov/json/planetary_k_index_1m.json` and `https://services.swpc.noaa.gov/json/ovation_aurora_latest.json`
- Terms: https://www.weather.gov/disclaimer/ , retrieved 2026-12-03.
- Attribution: "Space weather and aurora: NOAA / NWS Space Weather Prediction Center."
- Verdict: OK, with no endorsement claim.

### NASA SDO sun image

- Endpoint: `https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_HMIIC.jpg`
- Terms: https://sdo.gsfc.nasa.gov/data/rules.php , retrieved 2026-12-03.
- Attribution: "Courtesy of NASA/SDO and the AIA, EVE, and HMI science teams."
- Verdict: OK for live non-commercial display. Do not bundle a stale "latest" frame.

### CelesTrak

- The installed app makes no CelesTrak request. The baseline snapshot uses a pinned, verified ISS element set supplied by the existing publisher.
- CelesTrak usage policy (https://celestrak.org/usage-policy.php , retrieved 2026-12-03) governs how often documented queries may be made. It does not grant a redistribution licence.
- Verdict: live documented fetches by the publisher or generator are OK if the rate rules are followed. Bundling TLE or GP data in the app binary is UNVERIFIED.

### Nominatim

- Omitted on iOS. Do not add it.

## Sources that must not ship in the App Store candidate

Until a later rights record says otherwise:

- NICT Himawari tiles (`https://himawari8-dl.nict.go.jp/himawari8/img/D531106`) and any user-facing derivative of those tiles.
- EUMETSAT WMS `msg_fes:ir108` on `https://view.eumetsat.int/geoserver/wms`, unless it is recorded as Core data or a licence is obtained.
- RealEarth Meteosat on iOS.
- GIBS Himawari IR on iOS.
- Public Nominatim on iOS.
- Live CelesTrak, ARISS, or Where The ISS At requests from the installed app.
- Blitzortung, and The Space Devs Launch Library 2 display, until official terms are quoted.

## Required on-map credits (offline included)

W-42 requires these to be visible with the network off, from pack metadata:

1. NASA Blue Marble, with the GIBS acknowledgement.
2. NASA Black Marble 2016, with the GIBS acknowledgement.
3. Natural Earth.

When a live or cached layer is shown, also show its own credit: Esri and data providers, NASA GIBS daily true colour, GOES IR and NOAA, Open-Meteo (with licence link and change disclosure), and any later-enabled source listed above.
