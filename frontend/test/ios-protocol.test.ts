import { installAdapterTransport, dispatchAdapterTransport } from './adapter-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';

const registered: unknown[][] = vi.hoisted(() => []);
const constructed: {
  style?: { sources?: Record<string, { data?: string }> };
  transformRequest?: (url: string, kind?: string) => Promise<{ url: string; cache?: RequestCache }>;
}[] = vi.hoisted(() => []);

vi.mock('maplibre-gl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('maplibre-gl')>();
  return {
    ...actual,
    addProtocol: (name: string, loader: unknown) => { registered.push([name, loader]); },
    Map: class {
      sources?: Record<string, { data?: string }>;
      getSource(id: string) { return this.sources?.[id]; }
      constructor(options: {
        style?: { sources?: Record<string, { data?: string }> };
        transformRequest?: (url: string, kind?: string) => Promise<{ url: string; cache?: RequestCache }>;
      }) {
        this.sources = options.style?.sources;
        constructed.push(options);
      }
      addControl(): void {}
      on(): void {}
      once(): void {}
      dragRotate = { disable() {} };
      touchZoomRotate = { disableRotation() {} };
      resize(): void {}
      isStyleLoaded(): boolean { return false; }
      getCanvas(): HTMLCanvasElement { return document.createElement('canvas'); }
      getContainer(): HTMLElement { return document.createElement('div'); }
    },
  };
});

import { buildStyle } from '../src/map';
import { createVendorMap, sessionTileProtocol } from '../src/map/adapters/maplibre';
import { createTrackInset, INSET_GLYPH_RANGE } from '../src/map/adapters/maplibre/track-inset';
import {
  GEO_IR_SOURCES,
  fillTileUrl,
  geoIROwnedTileUrl,
  geoIRSourcesCovering,
  geoIRSourcesForCoveringTiles,
  geoIRTileOwner,
  geoIRTileUrl,
  gibsGeoIRProbeTile,
  gibsIRProbeTimes,
  resolveGibsGeoIRFrame,
  resolveRealEarthGeoIRFrame,
} from '../src/tile-precache';
import { fetchGeoIR } from '../src/host/geo-ir';
import { layerById, loadIosTile, retainPrecacheUrl, tileMayPersist } from '../src/host/catalogue';

const NOW = Date.parse('2024-10-17T12:00:00Z');

function ios(): void {
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('registered session protocol', () => {
  it('fetches the inset glyph and asks the map for the coastline', async () => {
    ios();
    registered.length = 0;
    constructed.length = 0;
    const fetches: string[] = [];
    installAdapterTransport((async (url: string) => {
      fetches.push(String(url));
      return new Response(new Uint8Array(10001));
    }) as unknown as typeof fetch);
    createTrackInset(document.createElement('div'), document.createElement('div'));
    expect(fetches).toContain(INSET_GLYPH_RANGE);
    const style = buildStyle('2024-10-16');
    createVendorMap({
      container: document.createElement('div'),
      style,
      camera: { center: [0, 0], zoom: 2 },
    });
    const coastline = constructed.at(-1)?.style?.sources?.['ne-coastline']?.data;
    expect(coastline).toBe('/ne_110m_coastline.geojson');
    const transform = constructed.at(-1)?.transformRequest;
    expect(transform).toBeTypeOf('function');
    const request = await transform!(coastline!, 'Source');
    expect(request.url).toBe('/ne_110m_coastline.geojson');
    await dispatchAdapterTransport(request.url, request);
    expect(fetches).toContain('/ne_110m_coastline.geojson');
  });

  it('serves GOES and Esri through the registered map protocol', async () => {
    ios();
    constructed.length = 0;
    createVendorMap({
      container: document.createElement('div'),
      style: buildStyle('2024-10-16'),
      camera: { center: [0, 0], zoom: 2 },
    });
    expect(registered).toContainEqual(['opdtile', sessionTileProtocol]);
    const handler = registered.find((row) => row[0] === 'opdtile')?.[1] as typeof sessionTileProtocol;
    const transform = constructed.at(-1)?.transformRequest;
    const tile = (template: string, x: string) => template.replace('{z}', '4').replace('{x}', x).replace('{y}', '0').replace('{time}', '2024-10-17T00_00');
    const goes = tile(layerById('gibs-goes-east-ir')!.url!, '0');
    const esri = layerById('esri-world-imagery')!.url!.replace('{z}', '3').replace('{y}', '2').replace('{x}', '1');
    expect((await transform!(goes, 'Tile')).url).toBe(`opdtile://${encodeURIComponent(goes)}`);
    expect((await transform!(esri, 'Tile')).cache).toBe('no-store');
    const fetches: string[] = [];
    let fetchSignal: AbortSignal | null | undefined;
    let releaseFetch: (() => void) | null = null;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      fetches.push(String(url));
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      const pending = releaseFetch;
      if (pending) {
        fetchSignal = init?.signal;
        releaseFetch = null;
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        });
      }
      return { ok: true, blob: async () => new Blob([String(url)]) };
    }) as unknown as typeof fetch;
    installAdapterTransport(fetchImpl);
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const request = async (url: string, controller = new AbortController()) => {
      const transformed = await transform!(url, 'Tile');
      if (transformed.url.startsWith('opdtile://')) return handler(transformed, controller);
      const response = await fetch(transformed.url, { ...transformed, signal: controller.signal });
      return { data: new Uint8Array(await (await response.blob()).arrayBuffer()) };
    };
    const first = await request(goes);
    const second = await request(goes);
    expect(new TextDecoder().decode(first.data)).toBe(goes);
    expect(second.data.byteLength).toBe(first.data.byteLength);
    expect(fetches.filter((url) => url === goes)).toEqual([goes]);
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 31 * 60 * 1000);
    await request(goes);
    expect(fetches.filter((url) => url === goes)).toEqual([goes, goes]);
    for (let index = 1; index <= 8; index += 1) {
      const url = tile(layerById('gibs-goes-east-ir')!.url!, String(index));
      await request(url);
    }
    const before = fetches.filter((url) => url === goes).length;
    await request(goes);
    expect(fetches.filter((url) => url === goes).length).toBe(before + 1);
    await handler({ url: (await transform!(esri, 'Tile')).url }, new AbortController());
    await handler({ url: (await transform!(esri, 'Tile')).url }, new AbortController());
    expect(fetches.filter((url) => url === esri)).toEqual([esri, esri]);
    fetches.length = 0;
    await request(esri);
    await request(esri);
    expect(fetches).toEqual([esri, esri]);
    releaseFetch = () => {};
    const controller = new AbortController();
    const inFlight = tile(layerById('gibs-goes-east-ir')!.url!, '9');
    const pending = request(inFlight, controller);
    await vi.waitFor(() => expect(fetches).toContain(inFlight));
    expect(fetchSignal).toBe(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
  });
});

describe('iOS GEO IR ownership and transport', () => {
  const [west, east, met11, met8, himawari] = GEO_IR_SOURCES;

  it('leaves disabled disks empty and rejects probes and held frames for those products', async () => {
    ios();
    const style = buildStyle('2024-10-16');
    expect(Object.keys(style.sources).filter((id) => id.startsWith('geo-ir-'))).toEqual([west.sourceId, east.sourceId]);
    expect(style.layers.filter((layer) => layer.id.startsWith('geo-ir-')).map((layer) => layer.id)).toEqual([west.layerId, east.layerId]);
    expect(style.sources[west.sourceId]?.attribution).toContain('NOAA');
    expect(geoIRSourcesCovering({ west: -179, east: 179, south: -20, north: 20 })).toEqual([west, east]);
    const request = vi.fn(async () => new Response(null, { status: 404 }));
    const held = { resolvedAtMs: NOW, timeIso: '2024-10-17T11:00:00Z' };
    for (const source of [met11, met8, himawari]) {
      const tile = gibsGeoIRProbeTile(source.subLon);
      expect(geoIRTileOwner(tile.z, tile.x)).toEqual(source);
      expect(geoIRSourcesForCoveringTiles([tile])).toEqual([]);
      expect(geoIROwnedTileUrl(source, held.timeIso)).toBe('');
      const resolve = source.feed === 'gibs' ? resolveGibsGeoIRFrame : resolveRealEarthGeoIRFrame;
      expect(await resolve(source.layer, NOW, held, request)).toEqual({ status: 'unavailable' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('accepts only exact GOES probe tiles with no-store and the caller signal', async () => {
    ios();
    const transport = vi.fn(async (_input: string, _init?: RequestInit) => new Response(null, { status: 200 }));
    installAdapterTransport(transport);
    const frame = gibsIRProbeTimes(NOW)[0]!;
    const signal = new AbortController().signal;
    for (const source of [west, east]) {
      const { z, x, y } = gibsGeoIRProbeTile(source.subLon);
      const template = geoIRTileUrl(source, frame);
      const probe = fillTileUrl(template, z, x, y) + '?opdProbe=1';
      const result = await resolveGibsGeoIRFrame(source.layer, NOW, null, fetchGeoIR, signal);
      expect(result.status).toBe('live');
      expect(transport).toHaveBeenLastCalledWith(probe, { cache: 'no-store', signal });
      for (const bad of [probe + '&opdProbe=1', probe.replace(source.layer, himawari.layer),
        fillTileUrl(template, z, x + 1, y) + '?opdProbe=1', probe.replace(frame, 'invalid')]) {
        await expect(async () => fetchGeoIR(bad, { cache: 'no-store', signal })).rejects.toThrow();
      }
      await expect(async () => fetchGeoIR(probe, { signal })).rejects.toThrow();
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('loads owned GOES tiles through the installed protocol and bounded iOS session only', async () => {
    ios();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const style = buildStyle('2024-10-16');
    createVendorMap({ container: document.createElement('div'), style, camera: { center: [0, 0], zoom: 4 } });
    const transform = constructed.at(-1)!.transformRequest!;
    const handler = registered.filter(([name]) => name === 'geo-ir').at(-1)?.[1] as typeof sessionTileProtocol;
    const controller = new AbortController();
    const transport = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith('/33/7.png') ? new Response(null, { status: 404 }) : new Response(new Uint8Array([7, 9])));
    installAdapterTransport(transport);
    const tile = style.sources[west.sourceId]!.tiles[0]!;
    const request = async (template: string, y = 32) => {
      const url = fillTileUrl(template, 6, 7, y);
      const transformed = await transform(url, 'Tile');
      return handler(transformed, controller);
    };
    const first = await request(tile);
    expect(Array.from(new Uint8Array(first.data))).toEqual([7, 9]);
    const upstream = transport.mock.calls[0]![0];
    expect(upstream).toContain(west.layer);
    expect(upstream).toMatch(/\/6\/32\/7\.png$/);
    expect(transport.mock.calls[0]![1]).toEqual({ cache: 'no-store', headers: { 'Cache-Control': 'no-store' }, signal: controller.signal });
    expect(tileMayPersist(upstream)).toBe(false);
    expect(retainPrecacheUrl(upstream, 'ios')).toBe(false);
    await request(tile);
    await expect(request(tile.replace(west.layer, east.layer))).rejects.toThrow(/geo-ir/);
    await expect(request(style.sources[east.sourceId]!.tiles[0]!)).rejects.toMatchObject({ status: 404 });
    expect(transport).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(NOW + 30 * 60_000);
    await request(tile);
    expect(transport).toHaveBeenCalledTimes(2);
    for (let y = 20; y < 28; y++) await request(tile, y);
    await request(tile);
    expect(transport).toHaveBeenCalledTimes(11);
    await expect(request(tile, 33)).rejects.toMatchObject({ status: 404 });
    controller.abort();
    await expect(request(tile)).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledTimes(12);
  });

  it('never caches a tile cancelled during response body consumption', async () => {
    ios();
    const url = fillTileUrl(geoIRTileUrl(east, '2024-10-16T10:30:00Z'), 6, 18, 32);
    const controller = new AbortController();
    const transport = vi.fn(async () => {
      const response = new Response('tile');
      vi.spyOn(response, 'blob').mockImplementation(async () => {
        controller.abort();
        return new Blob(['discard']);
      });
      return response;
    });
    await expect(loadIosTile(url, 'ios', transport, NOW, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const retry = vi.fn(async () => new Response('ok'));
    await loadIosTile(url, 'ios', retry, NOW + 1);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
