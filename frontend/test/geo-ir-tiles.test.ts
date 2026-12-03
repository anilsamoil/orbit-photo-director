import { describe, expect, it, vi } from 'vitest';

import { AJAXError } from 'maplibre-gl';

import { createGeoIRTileHandler } from '../src/map/adapters/maplibre/geo-ir-tiles';
import { beginGeoIRAttempt, completeGeoIRAttempt, geoIROwnedTileUrl, geoIRTerminalsFor, geoIRTileDecoded, geoIRTileFailed, noteGeoIRDecoded, GEO_IR_SOURCES, resetGeoIRAttempts } from '../src/tile-precache';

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
    const foreign = handler({ url: eastUrl }, new AbortController());
    expect(urls).toEqual([
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-West_ABI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/3/4/1.png',
    ]);
    expect(new Uint8Array(owned.data)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(foreign).rejects.toBeInstanceOf(AJAXError);
    await expect(foreign).rejects.toMatchObject({ status: 404 });
    expect(geoIRTerminalsFor(goesEast.sourceId, '2026-05-04T11:40:00Z', [{ z: 3, x: 1, y: 4 }])).toEqual([]);
    resetGeoIRAttempts();
  });

  it('passes a 404 status through and keeps the cache headers of a hit', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/3/4/2.png')) {
        return new Response(null, { status: 404, statusText: 'Not Found' });
      }
      return new Response(new Uint8Array([9]), {
        status: 200,
        headers: { 'Cache-Control': 'max-age=120', Expires: 'Wed, 21 Oct 2026 07:28:00 GMT' },
      });
    }) as typeof fetch;
    const handler = createGeoIRTileHandler(fetchImpl);
    const hit = await handler(
      { url: `geo-ir://goes-west/3/1/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    expect(hit.cacheControl).toBe('max-age=120');
    expect(hit.expires).toBe('Wed, 21 Oct 2026 07:28:00 GMT');
    const missing = handler(
      { url: `geo-ir://goes-east/3/2/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    await expect(missing).rejects.toBeInstanceOf(AJAXError);
    await expect(missing).rejects.toMatchObject({ status: 404 });
    const facts = geoIRTerminalsFor(goesEast.sourceId, '2026-05-04T11:40:00Z', [{ z: 3, x: 2, y: 4 }]);
    expect(facts.map((fact) => fact.kind)).toEqual(['missing']);
    resetGeoIRAttempts();
  });

  it('records an empty 200 as missing pixels and ignores a stale attempt', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const handler = createGeoIRTileHandler(async () => new Response(new ArrayBuffer(0), { status: 200 }));
    const result = await handler(
      { url: `geo-ir://goes-west/3/1/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    expect(result.data.byteLength).toBe(0);
    expect(geoIRTerminalsFor(goesWest.sourceId, '2026-05-04T11:40:00Z', [{ z: 3, x: 1, y: 4 }]).map((fact) => fact.kind)).toEqual(['empty']);
    const filled = upstream.replace('{z}', '3').replace('{y}', '4').replace('{x}', '1');
    const first = beginGeoIRAttempt(goesWest.sourceId, 3, 1, 4, null, filled);
    const second = beginGeoIRAttempt(goesWest.sourceId, 3, 1, 4, null, filled);
    completeGeoIRAttempt(first, 'missing');
    expect(geoIRTerminalsFor(goesWest.sourceId, '2026-05-04T11:40:00Z', [{ z: 3, x: 1, y: 4 }])).toEqual([]);
    completeGeoIRAttempt(second, 'missing');
    expect(geoIRTerminalsFor(goesWest.sourceId, '2026-05-04T11:40:00Z', [{ z: 3, x: 1, y: 4 }])).toHaveLength(1);
    resetGeoIRAttempts();
  });

  it('returns a 200 body for MapLibre to decode and does not throw on a bad image', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const fetchImpl = vi.fn(async () => new Response('not-a-png', { status: 200 })) as typeof fetch;
    const handler = createGeoIRTileHandler(fetchImpl);
    const result = await handler(
      { url: `geo-ir://goes-west/3/1/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    expect(new TextDecoder().decode(result.data)).toBe('not-a-png');
  });

  it('keeps one world copy decoded when the other copy fails', () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/3/4/1.png`;
    beginGeoIRAttempt(goesWest.sourceId, 3, 1, 4, 0, upstream);
    noteGeoIRDecoded(goesWest.sourceId, 3, 1, 4, 0);
    const other = beginGeoIRAttempt(goesWest.sourceId, 3, 1, 4, 1, upstream);
    completeGeoIRAttempt(other, 'failed');
    expect(geoIRTileDecoded(goesWest.sourceId, '2026-05-04T11:40:00Z', 3, 1, 4, 0)).toBe(true);
    expect(geoIRTileFailed(goesWest.sourceId, '2026-05-04T11:40:00Z', 3, 1, 4, 0)).toBe(false);
    expect(geoIRTileFailed(goesWest.sourceId, '2026-05-04T11:40:00Z', 3, 1, 4, 1)).toBe(true);
    resetGeoIRAttempts();
  });

  it('builds the painted template around the upstream frame', () => {
    const url = geoIROwnedTileUrl(goesEast, '2026-05-04T11:40:00Z');
    expect(url.startsWith('geo-ir://goes-east/{z}/{x}/{y}?u=')).toBe(true);
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('GOES-East_ABI_Band13_Clean_Infrared');
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('2026-05-04T11:40:00Z');
  });
});
