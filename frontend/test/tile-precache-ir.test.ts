/**
 * Tests for the geo-IR tile helpers (Feature C) in tile-precache.ts:
 * satellite picking (incl. the no-coverage gaps + poles + dateline), the
 * 10-minute time flooring, and the GIBS URL shape.
 */
import { Router, RegExpRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, NetworkOnly } from 'workbox-strategies';

import { describe, it, expect } from 'vitest';
import { runtimeCaching } from '../src/sw-runtime-caching';
import {
  GEO_IR_SOURCES,
  floorTo10MinIso,
  geoIROwner,
  geoIRSourcesCovering,
  geoIRSourcesForTiles,
  geoIRTileCenterLon,
  geoIRVisibleOwnedTiles,
  geoIRTileOwner,
  geoIRTimeForNow,
  geoIRTileUrl,
  geoIRWinBounds,
  gibsGeoIRUrl,
  GIBS_GEO_IR_MAX_ZOOM,
  gibsIRProbeTimes,
  gibsGeoIRProbeTile,
  realEarthLatestProbeUrl,
  resolveGibsGeoIRFrame,
  resolveRealEarthGeoIRFrame,
  type GeoIRLastGood,
} from '../src/tile-precache';

const source = (id: (typeof GEO_IR_SOURCES)[number]['id']) => GEO_IR_SOURCES.find((item) => item.id === id)!;

describe('geoIROwner', () => {
  it('gives each overlap to the nearer sub-satellite point', () => {
    expect(geoIROwner(0, -90)?.label).toBe('GOES-East');
    expect(geoIROwner(0, -120)?.label).toBe('GOES-West');
    expect(geoIROwner(0, 10)?.label).toBe('Meteosat-11');
    expect(geoIROwner(0, 30)?.label).toBe('Meteosat IODC');
    expect(geoIROwner(0, 170)?.label).toBe('Himawari');
    expect(geoIROwner(0, -170)?.label).toBe('GOES-West');
  });
  it('has no owner poleward of 70° or for a non-finite point', () => {
    expect(geoIROwner(85, -95)).toBeNull();
    expect(geoIROwner(-80, 130)).toBeNull();
    expect(geoIROwner(NaN, 0)).toBeNull();
  });
});

describe('geoIRWinBounds', () => {
  it('clips each source to the longitudes where its view angle is lowest', () => {
    expect(geoIRWinBounds(source('goes-west'))).toEqual([-180, -70, -106, 70]);
    expect(geoIRWinBounds(source('goes-east'))).toEqual([-106, -70, -37.5, 70]);
    expect(geoIRWinBounds(source('meteosat-0'))).toEqual([-37.5, -70, 22.75, 70]);
    expect(geoIRWinBounds(source('meteosat-iodc'))).toEqual([22.75, -70, 92.75, 70]);
    expect(geoIRWinBounds(source('himawari'))).toEqual([92.75, -70, 180, 70]);
  });
  it('returns every source whose band meets a view across a seam', () => {
    expect(geoIRSourcesCovering({ west: -130, south: -10, east: -80, north: 10 }).map((item) => item.id)).toEqual([
      'goes-west',
      'goes-east',
    ]);
    expect(geoIRSourcesCovering({ west: -10, south: 80, east: 10, north: 85 })).toEqual([]);
  });
  it('splits an unwrapped view that crosses the dateline before choosing sources', () => {
    expect(geoIRSourcesCovering({ west: 170, south: -10, east: 190, north: 10 }).map((item) => item.id)).toEqual([
      'goes-west',
      'himawari',
    ]);
    expect(geoIRSourcesCovering({ west: 185, south: -10, east: 200, north: 10 }).map((item) => item.id)).toEqual([
      'goes-west',
    ]);
  });
});

describe('geoIRVisibleOwnedTiles', () => {
  it('activates the source that owns the tile, including a view the win band gives to the neighbor', () => {
    const view = { west: -106.8, south: -1, east: -106.2, north: 1 };
    expect(geoIRSourcesCovering(view).map((item) => item.id)).toEqual(['goes-west']);
    const tiles = geoIRVisibleOwnedTiles(view, 6);
    expect(geoIRSourcesForTiles(tiles).map((item) => item.id)).toEqual(['goes-east']);
    expect(tiles.every((tile) => tile.sourceId === 'goes-east')).toBe(true);
  });

  it('splits an unwrapped dateline view into the owned world copies', () => {
    const across = geoIRSourcesForTiles(geoIRVisibleOwnedTiles({ west: 170, south: -10, east: 190, north: 10 }, 3));
    expect(across.map((item) => item.id)).toEqual(['goes-west', 'himawari']);
    const past = geoIRSourcesForTiles(geoIRVisibleOwnedTiles({ west: 185, south: -10, east: 200, north: 10 }, 3));
    expect(past.map((item) => item.id)).toEqual(['goes-west']);
  });

  it('leaves a polar view with no owner when every tile center is past the disk', () => {
    expect(geoIRVisibleOwnedTiles({ west: -10, south: 80, east: 10, north: 85 }, 3)).toEqual([]);
  });
});

describe('geoIRTileOwner', () => {
  const seams = [-106, -37.5, 22.75, 92.75];

  function tileX(z: number, lon: number): number {
    const n = 2 ** z;
    const shifted = ((lon + 180) % 360 + 360) % 360;
    return Math.min(n - 1, Math.floor(shifted / 360 * n));
  }

  it('gives each overview tile to the source that owns its center, on both sides of every seam', () => {
    for (const z of [1, 2, 3, 4]) {
      const n = 2 ** z;
      for (let x = 0; x < n; x += 1) {
        expect(geoIRTileOwner(z, x)?.id).toBe(geoIROwner(0, geoIRTileCenterLon(z, x))?.id);
      }
      for (const seam of seams) {
        const westTile = tileX(z, seam - 0.05);
        const eastTile = tileX(z, seam + 0.05);
        const westOwner = geoIRTileOwner(z, westTile)?.id;
        const eastOwner = geoIRTileOwner(z, eastTile)?.id;
        expect(westOwner).toBe(geoIROwner(0, geoIRTileCenterLon(z, westTile))?.id);
        expect(eastOwner).toBe(geoIROwner(0, geoIRTileCenterLon(z, eastTile))?.id);
        if (westTile === eastTile) {
          expect(westOwner).toBe(eastOwner);
        } else {
          expect(westOwner).not.toBe(eastOwner);
        }
      }
    }
    expect(geoIRTileCenterLon(3, 1)).toBeCloseTo(-112.5, 6);
    expect(geoIRTileOwner(3, 1)?.id).toBe('goes-west');
    expect(geoIRTileOwner(3, 2)?.id).toBe('goes-east');
  });
});

describe('geoIRTileUrl (source-aware)', () => {
  it('GIBS satellites → GIBS WMTS template with the frame time', () => {
    const url = geoIRTileUrl(source('goes-east'), '2026-06-22T12:00:00Z');
    expect(url).toContain('gibs.earthdata.nasa.gov');
    expect(url).toContain('/2026-06-22T12:00:00Z/');
    expect(url).toContain('{z}/{y}/{x}.png');
  });
  it('Meteosat pins the resolved frame in the RealEarth product id', () => {
    const url = geoIRTileUrl(source('meteosat-0'), '2026-06-22T12:00:00Z');
    expect(url).toBe('https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh_20260622_120000&x={x}&y={y}&z={z}');
  });
  it('IODC pins the same way on the live Met8 product id', () => {
    const url = geoIRTileUrl(source('meteosat-iodc'), '2026-06-22T12:00:00Z');
    expect(url).toContain('products=Met8-SEVIRI-FD-BAND09-enh_20260622_120000');
  });
});

describe('floorTo10MinIso', () => {
  it('floors to the previous 10-minute mark as a full ISO instant', () => {
    expect(floorTo10MinIso(Date.parse('2026-06-21T17:34:23Z'))).toBe('2026-06-21T17:30:00Z');
    expect(floorTo10MinIso(Date.parse('2026-06-21T17:30:00Z'))).toBe('2026-06-21T17:30:00Z');
    expect(floorTo10MinIso(Date.parse('2026-06-21T00:09:59Z'))).toBe('2026-06-21T00:00:00Z');
  });
});

describe('geoIRTimeForNow', () => {
  it('backs off 30 min for publish latency, floored to 10 min', () => {
    expect(geoIRTimeForNow(Date.parse('2026-06-21T18:05:00Z'))).toBe('2026-06-21T17:30:00Z');
  });
});

describe('gibsGeoIRUrl', () => {
  it('builds the GIBS web-mercator WMTS template at Level6', () => {
    const url = gibsGeoIRUrl('GOES-East_ABI_Band13_Clean_Infrared', '2026-06-21T17:30:00Z');
    expect(url).toContain('/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/2026-06-21T17:30:00Z/');
    expect(url).toContain('GoogleMapsCompatible_Level6/{z}/{y}/{x}.png');
    expect(GIBS_GEO_IR_MAX_ZOOM).toBe(6);
  });
});

const GOES_WEST = 'GOES-West_ABI_Band13_Clean_Infrared';
const NOW = Date.parse('2026-12-03T21:00:00Z');
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;

function probeFetch(statusFor: (timeIso: string) => number | 'throw'): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const time = /\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\//.exec(url)?.[1];
    if (!time) throw new Error(`probe url has no frame time: ${url}`);
    const status = statusFor(time);
    if (status === 'throw') throw new Error('network down');
    return { status, body: null };
  }) as typeof fetch;
  return { fetch: fetchImpl, urls };
}

describe('gibsIRProbeTimes', () => {
  it('steps from 20 minutes ago back to 90 minutes ago on the 10-minute grid', () => {
    expect(gibsIRProbeTimes(NOW)).toEqual([
      '2026-12-03T20:40:00Z',
      '2026-12-03T20:30:00Z',
      '2026-12-03T20:20:00Z',
      '2026-12-03T20:10:00Z',
      '2026-12-03T20:00:00Z',
      '2026-12-03T19:50:00Z',
      '2026-12-03T19:40:00Z',
      '2026-12-03T19:30:00Z',
    ]);
  });
});

describe('gibsGeoIRProbeTile', () => {
  it('probes one Level6 tile at each satellite nadir', () => {
    expect(gibsGeoIRProbeTile(-75)).toEqual({ z: 6, x: 18, y: 32 });
    expect(gibsGeoIRProbeTile(-137)).toEqual({ z: 6, x: 7, y: 32 });
    expect(gibsGeoIRProbeTile(140)).toEqual({ z: 6, x: 56, y: 32 });
  });
});

describe('resolveGibsGeoIRFrame', () => {
  it('takes the newest frame that returns 200 when newer frames and a later hole are missing', async () => {
    const missing = new Set([
      '2026-12-03T20:40:00Z',
      '2026-12-03T20:30:00Z',
      '2026-12-03T20:20:00Z',
      '2026-12-03T19:30:00Z',
    ]);
    const { fetch: fetchImpl, urls } = probeFetch((time) => {
      if (time === '2026-12-03T20:40:00Z') return 'throw';
      return missing.has(time) ? 404 : 200;
    });
    const resolution = await resolveGibsGeoIRFrame(GOES_WEST, NOW, null, fetchImpl);
    expect(resolution).toEqual({
      status: 'live',
      timeIso: '2026-12-03T20:10:00Z',
      lastGood: { timeIso: '2026-12-03T20:10:00Z', resolvedAtMs: NOW },
    });
    expect(urls.some((url) => url.includes('/GOES-West_ABI_Band13_Clean_Infrared/default/2026-12-03T20:10:00Z/GoogleMapsCompatible_Level6/6/32/7.png'))).toBe(true);
    expect(urls.some((url) => url.includes('/default/default/'))).toBe(false);
  });

  it('holds the last good frame when every probe misses and the hold is still within 3 hours', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T19:20:00Z',
      resolvedAtMs: NOW - THREE_HOURS_MS,
    };
    const { fetch: fetchImpl } = probeFetch(() => 404);
    const resolution = await resolveGibsGeoIRFrame(GOES_WEST, NOW, lastGood, fetchImpl);
    expect(resolution).toEqual({ status: 'held', timeIso: lastGood.timeIso, lastGood });
  });

  it('reports unavailable when every probe misses and the last good frame is past 3 hours', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T18:00:00Z',
      resolvedAtMs: NOW - THREE_HOURS_MS - 1,
    };
    const { fetch: fetchImpl } = probeFetch(() => 404);
    await expect(resolveGibsGeoIRFrame(GOES_WEST, NOW, lastGood, fetchImpl)).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('reports unavailable when every probe misses and there is no last good frame', async () => {
    const { fetch: fetchImpl } = probeFetch(() => 'throw');
    await expect(resolveGibsGeoIRFrame(GOES_WEST, NOW, null, fetchImpl)).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('does not extend the hold when only the cacheable tile URL returns 200', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T19:20:00Z',
      resolvedAtMs: NOW - 60 * 60_000,
    };
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      return { status: url.includes('opdProbe=1') ? 404 : 200, body: null };
    }) as typeof fetch;
    const resolution = await resolveGibsGeoIRFrame(GOES_WEST, NOW, lastGood, fetchImpl);
    expect(resolution).toEqual({ status: 'held', timeIso: lastGood.timeIso, lastGood });
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.includes('opdProbe=1'))).toBe(true);
    const painted = geoIRTileUrl(
      { layer: GOES_WEST, feed: 'gibs' },
      lastGood.timeIso,
    );
    expect(painted).not.toContain('opdProbe=1');
    const strategies = { CacheFirst, NetworkFirst, NetworkOnly };
    const router = new Router();
    for (const route of runtimeCaching) {
      if (route.handler !== 'CacheFirst' && route.handler !== 'NetworkFirst' && route.handler !== 'NetworkOnly') continue;
      if (!(route.urlPattern instanceof RegExp)) continue;
      const handler = new strategies[route.handler]();
      router.registerRoute(new RegExpRoute(route.urlPattern, handler, route.method ?? 'GET'));
    }
    const matched = (url: string) => {
      const request = new Request(url);
      const found = router.findMatchingRoute({ url: new URL(url), request, sameOrigin: false, event: new Event('fetch') });
      return found.route?.handler?.constructor?.name ?? 'none';
    };
    const probeUrl = urls[0] ?? '';
    expect(matched(probeUrl)).toBe('NetworkOnly');
    expect(matched(painted)).toBe('CacheFirst');
    const latestProbe = realEarthLatestProbeUrl('Met11-SEVIRI-FD-BAND09-enh');
    expect(matched(latestProbe)).toBe('NetworkOnly');
    const pinned = geoIRTileUrl({ layer: 'Met11-SEVIRI-FD-BAND09-enh', feed: 'realearth' }, lastGood.timeIso);
    expect(pinned).not.toContain('opdProbe=1');
    expect(matched(pinned)).toBe('CacheFirst');
  });
});

describe('resolveRealEarthGeoIRFrame', () => {
  const product = 'Met11-SEVIRI-FD-BAND09-enh';

  it('pins the stamp from /api/latest and ignores a cached tile', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (!url.includes('opdProbe=1')) return { status: 200, json: async () => ({ [product]: '19990101.000000' }) };
      return { status: 200, json: async () => ({ [product]: '20261203.180000' }) };
    }) as typeof fetch;
    const resolution = await resolveRealEarthGeoIRFrame(product, NOW, null, fetchImpl);
    expect(resolution).toEqual({
      status: 'live',
      timeIso: '2026-12-03T18:00:00Z',
      lastGood: { timeIso: '2026-12-03T18:00:00Z', resolvedAtMs: NOW },
    });
    expect(urls).toEqual([realEarthLatestProbeUrl(product)]);
  });

  it('keeps an unexpired hold when the latest stamp is older than 3 hours', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T18:00:00Z',
      resolvedAtMs: NOW - 60 * 60_000,
    };
    const fetchImpl = (async () => ({
      status: 200,
      json: async () => ({ [product]: '20261203.100000' }),
    })) as unknown as typeof fetch;
    await expect(resolveRealEarthGeoIRFrame(product, NOW, lastGood, fetchImpl)).resolves.toEqual({
      status: 'held',
      timeIso: lastGood.timeIso,
      lastGood,
    });
    await expect(resolveRealEarthGeoIRFrame(product, NOW, null, fetchImpl)).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('holds the last good frame for 3 hours when latest fails', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T17:00:00Z',
      resolvedAtMs: NOW - 60 * 60_000,
    };
    const fetchImpl = (async () => { throw new Error('down'); }) as typeof fetch;
    await expect(resolveRealEarthGeoIRFrame(product, NOW, lastGood, fetchImpl)).resolves.toEqual({
      status: 'held',
      timeIso: lastGood.timeIso,
      lastGood,
    });
  });

  it('reports unavailable when latest fails and the hold is past 3 hours', async () => {
    const lastGood: GeoIRLastGood = {
      timeIso: '2026-12-03T14:00:00Z',
      resolvedAtMs: NOW - 3 * 60 * 60 * 1000 - 1,
    };
    const fetchImpl = (async () => ({ status: 404, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(resolveRealEarthGeoIRFrame(product, NOW, lastGood, fetchImpl)).resolves.toEqual({
      status: 'unavailable',
    });
  });
});
