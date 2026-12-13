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
  pickGeoIRSat,
  floorTo10MinIso,
  geoIRTimeForNow,
  gibsGeoIRUrl,
  geoIRTileUrl,
  GIBS_GEO_IR_MAX_ZOOM,
  gibsIRProbeTimes,
  gibsGeoIRProbeTile,
  resolveGibsGeoIRFrame,
  type GeoIRLastGood,
} from '../src/tile-precache';

describe('pickGeoIRSat', () => {
  it('Americas → GOES-East', () => {
    expect(pickGeoIRSat(29, -95)?.label).toBe('GOES-East'); // Houston
    expect(pickGeoIRSat(-10, -60)?.label).toBe('GOES-East'); // Amazon
  });
  it('east Pacific → GOES-West', () => {
    expect(pickGeoIRSat(0, -150)?.label).toBe('GOES-West');
  });
  it('Asia / west Pacific → Himawari', () => {
    expect(pickGeoIRSat(35, 130)?.label).toBe('Himawari'); // Japan
    expect(pickGeoIRSat(0, 179)?.label).toBe('Himawari'); // just west of dateline
  });
  it('Europe / Africa → Meteosat-11 (RealEarth fills the old GIBS gap)', () => {
    expect(pickGeoIRSat(50, 15)?.label).toBe('Meteosat-11'); // central Europe
    expect(pickGeoIRSat(-18, 25)?.label).toBe('Meteosat-11'); // Victoria Falls area
  });
  it('tags each satellite with its tile source', () => {
    expect(pickGeoIRSat(29, -95)?.source).toBe('gibs'); // GOES-East
    expect(pickGeoIRSat(50, 15)?.source).toBe('realearth'); // Meteosat
  });
  it('poleward of 70° is still null (geostationary limb unusable)', () => {
    expect(pickGeoIRSat(85, -95)).toBeNull();
    expect(pickGeoIRSat(-80, 130)).toBeNull();
  });
  it('rejects non-finite input', () => {
    expect(pickGeoIRSat(NaN, 0)).toBeNull();
  });
});

describe('geoIRTileUrl (source-aware)', () => {
  it('GIBS satellites → GIBS WMTS template with the frame time', () => {
    const sat = pickGeoIRSat(29, -95)!; // GOES-East, gibs
    const url = geoIRTileUrl(sat, '2026-06-22T12:00:00Z');
    expect(url).toContain('gibs.earthdata.nasa.gov');
    expect(url).toContain('/2026-06-22T12:00:00Z/');
    expect(url).toContain('{z}/{y}/{x}.png');
  });
  it('Meteosat → RealEarth template, latest frame + cache-bust (no pinned time)', () => {
    const sat = pickGeoIRSat(50, 15)!; // Meteosat, realearth
    const url = geoIRTileUrl(sat, '2026-06-22T12:00:00Z');
    expect(url).toContain('realearth.ssec.wisc.edu/api/image');
    expect(url).toContain('products=Met11-SEVIRI-FD-BAND09');
    expect(url).toContain('x={x}&y={y}&z={z}');
    expect(url).toContain('_v='); // rolling cache-bust → refresh
    expect(url).not.toContain('/default/'); // not the GIBS time-path scheme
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
      { layer: GOES_WEST, label: 'GOES-West', source: 'gibs' },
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
  });
});

describe('infrared product identity', () => {
  it('never rewrites a different product into a known GIBS layer', () => {
    for (const name of ['GOES-East', 'GOES-West', 'Himawari']) {
      const layer = name + '_other_product';
      expect(gibsGeoIRUrl(layer, '2026-06-21T17:30:00Z')).toContain('/best/' + layer + '/default/');
    }
  });
});
