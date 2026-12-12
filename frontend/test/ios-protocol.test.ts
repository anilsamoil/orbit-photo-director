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
      constructor(options: {
        style?: { sources?: Record<string, { data?: string }> };
        transformRequest?: (url: string, kind?: string) => Promise<{ url: string; cache?: RequestCache }>;
      }) {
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
import { layerById } from '../src/host/catalogue';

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
    vi.stubGlobal('fetch', (async (url: string) => {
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
    await fetch(request.url, request);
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
    vi.stubGlobal('fetch', fetchImpl);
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
