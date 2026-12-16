import { expect, it, vi } from 'vitest';

import { TILE_LAYERS, tileTemplate } from '../src/host/tiles';
import { createVendorMap, maplibreStyle } from '../src/map/adapters/maplibre';
import { GEO_IR_SOURCES, geoIRTileUrl } from '../src/tile-precache';
import { resetMaplibreDouble } from './maplibre-double';

vi.mock('maplibre-gl', async () => (await import('./maplibre-double')).maplibreModuleMock());

const raster = (tile: string) => ({ type: 'raster' as const, tiles: [tile], tileSize: 256 });

it('requires the ownership protocol for satellite rasters even under a different source name', () => {
  resetMaplibreDouble();
  const normal = tileTemplate('esri-dark');
  const vendor = createVendorMap({
    container: document.createElement('div'),
    style: { sources: { 'carto-dark': raster(normal) }, layers: [] },
    camera: { center: [0, 0], zoom: 1 },
  });
  for (const source of GEO_IR_SOURCES) {
    const raw = geoIRTileUrl(source, '2026-05-04T11:40:00Z');
    const filled = raw.replace('{z}', '3').replace('{x}', '1').replace('{y}', '4');
    const suffix = raw.includes('?') ? '&v=1' : '?v=1';
    for (const tile of [raw, filled, 'cache://' + raw, 'cache://' + filled, raw + suffix, filled + suffix]) {
      expect(() => maplibreStyle({ sources: { 'carto-dark': raster(tile) }, layers: [] })).toThrow(/geo-ir/);
      expect(() => vendor.addSource('esri-imagery', raster(tile))).toThrow(/geo-ir/);
      expect(() => vendor.setRasterTiles('carto-dark', [normal, tile])).toThrow(/geo-ir/);
    }
  }
  expect(() => vendor.setRasterTiles('carto-dark', [normal])).not.toThrow();
});

it('rejects equivalent satellite requests after URL normalization or reordering parameters', () => {
  for (const source of GEO_IR_SOURCES) {
    const filled = geoIRTileUrl(source, '2026-05-04T11:40:00Z').replace('{z}', '3').replace('{x}', '1').replace('{y}', '4');
    const url = new URL(filled);
    const aliases = [filled.replace(url.host, url.host + ':443'), filled.replace(url.host, url.host.toUpperCase())];
    if (url.search) {
      url.search = new URLSearchParams([...url.searchParams].reverse()).toString();
      aliases.push(url.href);
    }
    for (const tile of aliases) {
      expect(() => maplibreStyle({ sources: { 'carto-dark': raster(tile) }, layers: [] })).toThrow(/geo-ir/);
    }
  }
});

it('keeps ordinary raster templates, filled tiles and cache-wrapped layers available', () => {
  for (const { id, upstream } of TILE_LAYERS) {
    if (id.endsWith('geo-ir')) continue;
    const template = upstream.replace('{date}', '2026-05-04').replace('{year}', '2016-01-01')
      .replace('{run}', '2026050400').replace('{frame}', '012');
    const filled = template.replace('{z}', '3').replace('{x}', '1').replace('{y}', '4');
    for (const tile of [upstream, template, filled, 'cache://' + template, template + '?v=1']) {
      expect(() => maplibreStyle({ sources: { 'carto-dark': raster(tile) }, layers: [] })).not.toThrow();
    }
  }
});
