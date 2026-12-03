import { describe, expect, it, vi } from 'vitest';

import { createGeoIRTileHandler } from '../src/map/adapters/maplibre/geo-ir-tiles';
import { geoIROwnedTileUrl, GEO_IR_SOURCES } from '../src/tile-precache';

const goesEast = GEO_IR_SOURCES.find((item) => item.id === 'goes-east')!;
const goesWest = GEO_IR_SOURCES.find((item) => item.id === 'goes-west')!;

describe('geo-ir tile protocol', () => {
  it('fetches the upstream only for the source that owns the tile center', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: unknown) => {
      urls.push(String(input));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as typeof fetch;
    const handler = createGeoIRTileHandler(fetchImpl);
    const westUrl = `geo-ir://goes-west/3/1/4?u=${encodeURIComponent(upstream)}`;
    const eastUrl = `geo-ir://goes-east/3/1/4?u=${encodeURIComponent(upstream)}`;
    const owned = await handler({ url: westUrl }, new AbortController());
    const blank = await handler({ url: eastUrl }, new AbortController());
    expect(urls).toEqual([
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-West_ABI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/3/4/1.png',
    ]);
    expect(new Uint8Array(owned.data)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array(blank.data)[0]).toBe(137);
    expect(blank.data.byteLength).toBeGreaterThan(8);
  });

  it('builds the painted template around the upstream frame', () => {
    const url = geoIROwnedTileUrl(goesEast, '2026-05-04T11:40:00Z');
    expect(url.startsWith('geo-ir://goes-east/{z}/{x}/{y}?u=')).toBe(true);
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('GOES-East_ABI_Band13_Clean_Infrared');
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('2026-05-04T11:40:00Z');
  });
});
