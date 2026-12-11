import { afterEach, describe, expect, it, vi } from 'vitest';

const registered: unknown[][] = vi.hoisted(() => []);
const constructed: { transformRequest?: (url: string, kind?: string) => Promise<{ url: string; cache?: RequestCache }> }[] = vi.hoisted(() => []);

vi.mock('maplibre-gl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('maplibre-gl')>();
  return {
    ...actual,
    addProtocol: (name: string, loader: unknown) => { registered.push([name, loader]); },
    Map: class {
      constructor(options: { transformRequest?: (url: string, kind?: string) => Promise<{ url: string; cache?: RequestCache }> }) {
        constructed.push(options);
      }
      addControl(): void { throw new Error('halt after registration'); }
      on(): void {}
      once(): void {}
    },
  };
});

import { createVendorMap, sessionTileProtocol } from '../src/map/adapters/maplibre';
import { INSET_GLYPH_RANGE } from '../src/map/adapters/maplibre/track-inset';
import { catalogueTileTemplate, iosMapRequest, layerById, loadIosTile } from '../src/host/catalogue';

const NOW = Date.parse('2024-10-17T12:00:00Z');

function ios(): void {
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.unstubAllGlobals();
});

describe('registered session protocol', () => {
  it('requests the inset glyph and coastline paths unchanged', async () => {
    ios();
    expect(await iosMapRequest(INSET_GLYPH_RANGE, 'Glyphs', 'ios')).toEqual({ url: INSET_GLYPH_RANGE });
    expect(await iosMapRequest(catalogueTileTemplate('natural-earth-lines-labels'), 'Source', 'ios')).toEqual({
      url: '/ne_110m_coastline.geojson',
    });
  });

  it('serves GOES bytes through the map protocol and refetches Esri', async () => {
    ios();
    const container = document.createElement('div');
    expect(() => createVendorMap({
      container,
      style: { version: 8, sources: {}, layers: [] } as never,
      camera: { center: [0, 0], zoom: 2 },
    })).toThrow(/halt after registration/);
    expect(registered).toContainEqual(['opdtile', sessionTileProtocol]);
    const goes = layerById('gibs-goes-east-ir')!.url!
      .replace('{z}', '3').replace('{x}', '0').replace('{y}', '0').replace('{time}', '2024-10-17T00_00');
    const esri = layerById('esri-world-imagery')!.url!.replace('{z}', '3').replace('{y}', '2').replace('{x}', '1');
    const transform = constructed[0]?.transformRequest;
    expect(transform).toBeTypeOf('function');
    expect((await transform!(goes, 'Tile')).url).toBe(`opdtile://${encodeURIComponent(goes)}`);
    expect((await transform!(esri, 'Tile')).cache).toBe('no-store');
    const fetches: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      fetches.push(String(url));
      return { ok: true, blob: async () => new Blob([String(url)]) };
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const first = await sessionTileProtocol({ url: `opdtile://${encodeURIComponent(goes)}` }, new AbortController());
    const second = await sessionTileProtocol({ url: `opdtile://${encodeURIComponent(goes)}` }, new AbortController());
    expect(new TextDecoder().decode(first.data)).toBe(goes);
    expect(second.data.byteLength).toBe(first.data.byteLength);
    expect(fetches.filter((url) => url === goes)).toEqual([goes]);
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 31 * 60 * 1000);
    await sessionTileProtocol({ url: `opdtile://${encodeURIComponent(goes)}` }, new AbortController());
    expect(fetches.filter((url) => url === goes)).toEqual([goes, goes]);
    await loadIosTile(esri, 'ios', fetchImpl, NOW);
    await loadIosTile(esri, 'ios', fetchImpl, NOW + 1);
    expect(fetches.filter((url) => url === esri)).toEqual([esri, esri]);
    const controller = new AbortController();
    controller.abort();
    await expect(sessionTileProtocol({ url: `opdtile://${encodeURIComponent(goes)}` }, controller)).rejects.toThrow(/aborted/i);
  });
});
