import { describe, expect, it, vi } from 'vitest';

import { AJAXError } from 'maplibre-gl';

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
    const foreign = handler({ url: eastUrl }, new AbortController());
    expect(urls).toEqual([
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-West_ABI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/3/4/1.png',
    ]);
    expect(new Uint8Array(owned.data)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(foreign).rejects.toBeInstanceOf(AJAXError);
    await expect(foreign).rejects.toMatchObject({ status: 404 });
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
      { url: `geo-ir://goes-east/3/2/4?u=${encodeURIComponent(upstream.replace(goesWest.layer, goesEast.layer))}` },
      new AbortController(),
    );
    await expect(missing).rejects.toBeInstanceOf(AJAXError);
    await expect(missing).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a different product inside a correctly owned request before transport', async () => {
    const transport = vi.fn(async () => new Response(new Uint8Array([1])));
    const handler = createGeoIRTileHandler(transport);
    const url = geoIROwnedTileUrl(goesWest, '2026-05-04T11:40:00Z')
      .replace('{z}/{x}/{y}', '3/1/4')
      .replace(goesWest.layer, goesEast.layer);
    await expect(handler({ url }, new AbortController())).rejects.toThrow(/geo-ir/);
    expect(transport).not.toHaveBeenCalled();
  });

  it('returns an empty 200 body for MapLibre to cache', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const handler = createGeoIRTileHandler(async () => new Response(new ArrayBuffer(0), { status: 200 }));
    const result = await handler(
      { url: `geo-ir://goes-west/3/1/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    expect(result.data.byteLength).toBe(0);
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

  it('errors when the tile is outside the disk, the source is unknown, or the url is malformed', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const handler = createGeoIRTileHandler(async () => new Response(new Uint8Array([1]), { status: 200 }));
    const outside = handler(
      { url: `geo-ir://goes-west/6/32/0?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    await expect(outside).rejects.toThrow('outside the disk');
    await expect(outside).rejects.not.toBeInstanceOf(AJAXError);
    const unknown = handler(
      { url: `geo-ir://not-a-satellite/3/1/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    await expect(unknown).rejects.toThrow('unknown geo-ir source');
    await expect(unknown).rejects.not.toBeInstanceOf(AJAXError);
    const malformed = handler({ url: 'geo-ir://goes-west/nope/1/4' }, new AbortController());
    await expect(malformed).rejects.toThrow('missing its source or upstream');
    await expect(malformed).rejects.not.toBeInstanceOf(AJAXError);
  });

  it('errors on an extra path segment, a u that is not a url, or a non-http u', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    let fetched = false;
    const handler = createGeoIRTileHandler(async () => {
      fetched = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    const cases = [
      `geo-ir://goes-east/3/1/4/extra?u=${encodeURIComponent(upstream)}`,
      'geo-ir://goes-east/3/1/4?u=not-a-url',
      `geo-ir://goes-east/3/1/4?u=${encodeURIComponent('ftp://files.example/tile.png')}`,
    ];
    for (const url of cases) {
      const pending = handler({ url }, new AbortController());
      await expect(pending).rejects.toThrow('missing its source or upstream');
      await expect(pending).rejects.not.toBeInstanceOf(AJAXError);
    }
    expect(fetched).toBe(false);
  });

  it.each([
    ['a y past the z3 row', 'geo-ir://goes-east/3/1/12'],
    ['a negative y', 'geo-ir://goes-east/3/1/-1'],
    ['a zoom above 6', 'geo-ir://goes-east/7/1/4'],
    ['an unsafe integer x', 'geo-ir://goes-east/3/9007199254740993/4'],
    ['a doubled slash', 'geo-ir://goes-east/3//1/4'],
    ['a dot segment', 'geo-ir://goes-east/3/./1/4'],
  ])('rejects %s before ownership', async (_label, path) => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    let fetched = false;
    const handler = createGeoIRTileHandler(async () => {
      fetched = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    const pending = handler(
      { url: `${path}?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    await expect(pending).rejects.toThrow('missing its source or upstream');
    await expect(pending).rejects.not.toBeInstanceOf(AJAXError);
    expect(fetched).toBe(false);
  });

  it('wraps a negative x onto the tile the source owns', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    const urls: string[] = [];
    const handler = createGeoIRTileHandler(async (input: unknown) => {
      urls.push(String(input));
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    await handler(
      { url: `geo-ir://goes-west/3/-7/4?u=${encodeURIComponent(upstream)}` },
      new AbortController(),
    );
    expect(urls).toEqual([
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-West_ABI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/3/4/1.png',
    ]);
  });

  it('rejects a pre-aborted request as an abort', async () => {
    const upstream = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${goesWest.layer}/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
    let fetched = false;
    const handler = createGeoIRTileHandler(async () => {
      fetched = true;
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    const controller = new AbortController();
    controller.abort();
    const pending = handler(
      { url: `geo-ir://goes-east/3/1/4?u=${encodeURIComponent(upstream)}` },
      controller,
    );
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pending).rejects.not.toBeInstanceOf(AJAXError);
    expect(fetched).toBe(false);
  });

  it('builds the painted template around the upstream frame', () => {
    const url = geoIROwnedTileUrl(goesEast, '2026-05-04T11:40:00Z');
    expect(url.startsWith('geo-ir://goes-east/{z}/{x}/{y}?u=')).toBe(true);
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('GOES-East_ABI_Band13_Clean_Infrared');
    expect(decodeURIComponent(url.split('u=')[1] ?? '')).toContain('2026-05-04T11:40:00Z');
  });
});
