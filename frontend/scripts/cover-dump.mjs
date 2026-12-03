import { LngLat } from '../node_modules/maplibre-gl/src/geo/lng_lat.ts';
import { MercatorTransform } from '../node_modules/maplibre-gl/src/geo/projection/mercator_transform.ts';
import { coveringTiles } from '../node_modules/maplibre-gl/src/geo/projection/covering_tiles.ts';

const [width, height, lng, lat, zoom] = process.argv.slice(2).map(Number);
const transform = new MercatorTransform();
transform.resize(width, height);
transform.setZoom(zoom);
transform.setCenter(new LngLat(lng, lat));
const tiles = coveringTiles(transform, { tileSize: 256, maxzoom: 6, roundZoom: true });
process.stdout.write(JSON.stringify(tiles.map((id) => ({
  z: id.canonical.z, x: id.canonical.x, y: id.canonical.y, wrap: id.wrap,
}))));
