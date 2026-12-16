import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';

import * as browserModule from '../src/host/browser';
import { createBrowserHost } from '../src/host/browser';
import { dispatchAdapterTransport, installAdapterTransport } from './adapter-transport';
import { drainHostViolations } from './host-runtime-guard';
import { hostRequest, installHost, installedHost } from '../src/host/facade';
import { classifyRequest } from '../src/host/routes';
import { parseBrowserTemplates, TILE_LAYERS, tileTemplate } from '../src/host/tiles';
import type { Host } from '../src/host/types';
import type { StyleSpec } from '../src/map/map-core/layer-spec';
import { createVendorMap, maplibreStyle } from '../src/map/adapters/maplibre';
import { readSnapshot } from '../src/snapshot';
import { GEO_IR_SOURCES, geoIROwnedTileUrl, geoIRTileUrl, realEarthStampToIso } from '../src/tile-precache';
import { currentMaplibreDouble, resetMaplibreDouble } from './maplibre-double';

vi.mock('maplibre-gl', async () => (await import('./maplibre-double')).maplibreModuleMock());

const SRC = resolve(__dirname, '../src');

const FETCH_SITES = new Set([
  'profile-geocode.ts#geocode',
  'satellites.ts#ask',
  'tile-precache.ts#fireAndForgetPrecache',
  'map/features/basemap/index.ts#resolveGibsFrame',
  'map/adapters/maplibre/iss-g1-page.ts#decodePair',
  'map/adapters/maplibre/iss-g1.ts#fetchRgba',
  'map/adapters/maplibre/iss-view.ts#fetchNasa',
  'map/adapters/maplibre/viirs-alpha.ts#createViirsAlphaHandler',
  'sw-navigation.ts#createAppShellHandler',
]);

const DESTINATIONS = [
  'nominatim.openstreetmap.org',
  'celestrak.org',
  'gibs.earthdata.nasa.gov',
  'server.arcgisonline.com',
  'realearth.ssec.wisc.edu',
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    if (path.endsWith('.d.ts') || path.endsWith('.test.ts')) return [];
    return path.endsWith('.ts') ? [relative(SRC, path)] : [];
  });
}

function scopeName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    current = current.parent;
  }
  return '(top)';
}

function inTypePosition(node: ts.Node): boolean {
  return ts.isTypeNode(node.parent) || ts.isTypeQueryNode(node.parent);
}

export function transportLint(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if ((spec.endsWith('/host/browser') || spec.endsWith('/host/install-browser')) && path !== 'main.ts') {
        found.push(`${path} imports the browser adapter`);
      }
    }
    if (ts.isIdentifier(node) && !inTypePosition(node) && (node.text === 'fetch' || node.text === 'XMLHttpRequest')) {
      const site = `${path}#${scopeName(node)}`;
      const literal = ts.isCallExpression(node.parent) && node.parent.expression === node
        ? node.parent.arguments[0]
        : undefined;
      const destination = literal && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal))
        ? literal.text
        : '';
      const approved = FETCH_SITES.has(site) && (destination === '' || DESTINATIONS.some((host) => destination.includes(host)));
      if (!approved) found.push(`${path} names ${node.text} in ${scopeName(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

const browserHost = createBrowserHost(dispatchAdapterTransport);

describe('host boundary', () => {
  it('classifies the website paths and rejects an unknown one', () => {
    expect(classifyRequest('/manifest.json', 'GET')?.class).toBe('plan');
    expect(classifyRequest('/v/test/top5.json', 'GET')?.class).toBe('plan');
    expect(classifyRequest('/launch/latest.json', 'GET')?.class).toBe('published');
    expect(classifyRequest('/hazards/v2/launches.json', 'GET')?.class).toBe('published');
    expect(classifyRequest('/api/log', 'POST')?.class).toBe('outbox');
    expect(classifyRequest('/api/log?limit=100', 'GET')?.class).toBe('api');
    expect(classifyRequest('/sw.js', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/registerSW.js', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/sw-shell.js', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/sw.js?map-retry=1', 'GET')).toBeNull();
    expect(classifyRequest('/anil', 'GET')?.id).toBe('profile-shell');
    expect(classifyRequest('/anil?map-retry=11', 'GET')?.id).toBe('profile-shell');
    expect(classifyRequest('/anil?map-chunk=1', 'GET')?.id).toBe('profile-shell');
    expect(classifyRequest('/app.css?map-retry=1', 'GET')).toBeNull();
    expect(classifyRequest('/assets/map.css?map-retry=1', 'GET')).toBeNull();
    expect(classifyRequest('/assets/map.js?map-retry=11', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('/orbit/assets/map.js?map-retry=11', 'GET', '/orbit/')?.class).toBe('bundled');
    expect(classifyRequest('/orbit/assets/map.js?map-retry=11', 'GET', '/')).toBeNull();
    expect(classifyRequest('/assets/map.js?map-retry=11&_probe=1', 'GET')).toBeNull();
    expect(classifyRequest('/__opd_probe?_probe=4', 'GET')?.class).toBe('probe');
    expect(classifyRequest('http://127.0.0.1:9/label-catalog.json', 'GET')).toBeNull();
    expect(classifyRequest(`${location.origin}?map-retry=11`, 'GET')?.id).toBe('shell');
    expect(classifyRequest(`${location.origin}?map-retry=no`, 'GET')).toBeNull();
    expect(classifyRequest('HTTP://evil.example/manifest.json', 'GET')).toBeNull();
    expect(classifyRequest('/assets/%2e%2e/secret.js', 'GET')).toBeNull();
    expect(classifyRequest('/app.css', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('//evil.example/manifest.json', 'GET')).toBeNull();
    expect(classifyRequest('/assets/../secret.js', 'GET')).toBeNull();
    expect(classifyRequest('/assets/./map.js', 'GET')).toBeNull();
    expect(classifyRequest('/api/%ZZ', 'GET')).toBeNull();
    expect(classifyRequest('/api/log?limit=%', 'GET')).toBeNull();
    expect(classifyRequest('https://evil.example/manifest.json', 'GET')).toBeNull();
    expect(classifyRequest('/assets/map-chunk.js?map-probe=1&map-probe=2', 'GET')).toBeNull();
    expect(installedHost().tileUrl('esri-dark', tileTemplate('esri-dark'))).toBe(tileTemplate('esri-dark'));
  });

  it('keeps fetch and the browser adapter out of the page', () => {
    const problems = files(SRC).flatMap((path) => transportLint(path, readFileSync(join(SRC, path), 'utf8')));
    expect(problems).toEqual([]);
  });

  it('fails a fetch outside an approved provider call', () => {
    expect(transportLint('log.ts', "export async function read(){ return fetch('/api/log'); }")).toEqual([
      'log.ts names fetch in read',
    ]);
  });

  it('fails an adapter import outside the shell bootstrap', () => {
    expect(transportLint('log.ts', "import { browserHost } from './host/browser';")).toEqual([
      'log.ts imports the browser adapter',
    ]);
  });

  it('sends shared calls through the installed adapter', async () => {
    const calls: string[] = [];
    const snapshot = { manifest: { version: 'facade' }, top5: [], top_24h: [], track: {}, status: null, savedAt: 1 };
    installHost({
      ...browserHost,
      request: async (path) => {
        calls.push(path);
        return new Response('{}', { status: 200 });
      },
      snapshot: { ...browserHost.snapshot, read: () => snapshot as never, write: () => true, clear() {} },
    });
    try {
      await hostRequest('/manifest.json');
      expect(calls).toEqual(['/manifest.json']);
      expect(readSnapshot()?.manifest).toMatchObject({ version: 'facade' });
    } finally {
      installHost(browserHost);
    }
  });

  it('refuses an unclassified path sent through the adapter request', async () => {
    const seen: string[] = [];
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('no');
    });
    await expect((async () => installedHost().request('/api/not-listed'))()).rejects.toThrow(/unclassified path/);
    expect(seen).toEqual([]);
  });

  function mapForTiles() {
    resetMaplibreDouble();
    return createVendorMap({
      container: document.createElement('div'),
      style: { sources: {}, layers: [] },
      camera: { center: [0, 0], zoom: 1 },
    });
  }

  it('refuses a raw tile template passed to addSource', () => {
    const vendor = mapForTiles();
    const foreign = ['https://tiles.example/{z}/{x}/{y}.png'];
    expect(() => vendor.addSource('carto-dark', { type: 'raster', tiles: foreign, tileSize: 256 })).toThrow(/outside the catalogue/);
    expect(() => vendor.addSource('carto-dark', { type: 'raster', tiles: [tileTemplate('esri-dark')], tileSize: 256 })).not.toThrow();
  });

  it('refuses a raw tile template passed to setRasterTiles', () => {
    const vendor = mapForTiles();
    expect(() => vendor.setRasterTiles('carto-dark', ['https://tiles.example/{z}/{x}/{y}.png'])).toThrow(/outside the catalogue/);
    expect(() => vendor.setRasterTiles('carto-dark', [tileTemplate('esri-dark')])).not.toThrow();
  });

  it('refuses a raw tile template passed in the map style', () => {
    const foreign = ['https://tiles.example/{z}/{x}/{y}.png'];
    expect(() => maplibreStyle({
      sources: { 'carto-dark': { type: 'raster', tiles: foreign, tileSize: 256 } },
      layers: [],
    })).toThrow(/outside the catalogue/);
    expect(() => maplibreStyle({
      sources: { 'carto-dark': { type: 'raster', tiles: [tileTemplate('esri-dark')], tileSize: 256 } },
      layers: [],
    })).not.toThrow();
  });

  it('refuses an out-of-catalogue quadkey template', () => {
    const vendor = mapForTiles();
    const quadkey = ['https://tiles.example/{quadkey}.png'];
    expect(() => vendor.addSource('carto-dark', { type: 'raster', tiles: quadkey, tileSize: 256 })).toThrow(/outside the catalogue/);
  });

  it('refuses an out-of-catalogue bbox template', () => {
    const bbox = ['https://tiles.example/wms?bbox={bbox-epsg-3857}'];
    expect(() => maplibreStyle({
      sources: { 'carto-dark': { type: 'raster', tiles: bbox, tileSize: 256 } },
      layers: [],
    })).toThrow(/outside the catalogue/);
    const vendor = mapForTiles();
    expect(() => vendor.setRasterTiles('carto-dark', bbox)).toThrow(/outside the catalogue/);
  });

  it('keeps the native fetch inside the adapter closure', async () => {
    expect('currentAdapterTransport' in browserModule).toBe(false);
    const slots = globalThis as { __opdNativeFetch?: unknown; __opdAdapterTransport?: unknown };
    expect(slots.__opdNativeFetch).toBeUndefined();
    expect(slots.__opdAdapterTransport).toBeUndefined();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('opd.adapterState')]).toBeUndefined();
    expect((globalThis as { __opdPendingSlot?: unknown }).__opdPendingSlot).toBeUndefined();
    expect('__opdUnderlying' in globalThis.fetch).toBe(false);
    expect(Object.keys(browserModule)).not.toContain('transportSlot');
    expect(Object.keys(browserModule)).not.toContain('adoptTransportSlot');
    const adapterSource = readFileSync(resolve(__dirname, '../src/host/browser.ts'), 'utf8');
    expect(adapterSource.includes('__opdPendingSlot')).toBe(false);
    expect(adapterSource.includes('__opdUnderlying')).toBe(false);
    expect(adapterSource.includes('transportSlot')).toBe(false);
    expect(adapterSource.includes('adoptTransportSlot')).toBe(false);
    for (const symbol of Object.getOwnPropertySymbols(globalThis)) {
      const value = (globalThis as Record<symbol, { native?: unknown; current?: unknown; call?: unknown; replace?: unknown; bind?: unknown }>)[symbol];
      const transport = typeof value?.call === 'function' && typeof value?.replace === 'function' && typeof value?.bind === 'function';
      expect(transport).toBe(false);
    }
    const port = installedHost() as unknown as Record<symbol, unknown>;
    expect(port[Symbol.for('opd.setAdapterTransport')]).toBeUndefined();
    expect(port[Symbol.for('opd.useAdapterTransport')]).toBeUndefined();
    expect(port[Symbol.for('opd.readNativeFetch')]).toBeUndefined();
    const barrel = await import('../src/host');
    expect('dispatchAdapterTransport' in barrel).toBe(false);
    expect('installAdapterTransport' in barrel).toBe(false);
    expect('adoptTransportSlot' in barrel).toBe(false);
    expect('transportSlot' in barrel).toBe(false);
    const require = (globalThis as { process: { getBuiltinModule(name: string): { createRequire(url: string): (id: string) => unknown } } }).process.getBuiltinModule('module').createRequire(import.meta.url);
    expect(() => require('../src/host/adapter-slot.cjs')).toThrow();
  });

  it('exposes the adapter capabilities through the installed host', () => {
    const capabilities = installedHost().capabilities;
    expect(capabilities?.has('plans.v1') ?? false).toBe(true);
    expect(capabilities.has('tiles.v1')).toBe(true);
    expect(capabilities.has('kind')).toBe(false);
  });

  it('delivers a request to the recorder after the host is reinstalled', async () => {
    const seen: string[] = [];
    const before = installedHost().request;
    const guarded = globalThis.fetch;
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('ok');
    });
    vi.resetModules();
    delete (globalThis as { __opdHostFactory?: unknown }).__opdHostFactory;
    expect((globalThis as { __opdPendingSlot?: unknown }).__opdPendingSlot).toBeUndefined();
    const browser = await vi.importActual<typeof import('../src/host/browser')>('../src/host/browser');
    expect(browser.createBrowserHost).not.toBe(createBrowserHost);
    expect('browserHost' in browser).toBe(false);
    expect('adoptTransportSlot' in browser).toBe(false);
    expect('transportSlot' in browser).toBe(false);
    expect('installAdapterTransport' in browser).toBe(false);
    expect('dispatchAdapterTransport' in browser).toBe(false);
    expect('resetAdapterTransport' in browser).toBe(false);
    const make = vi.spyOn(browser, 'createBrowserHost');
    await import('../src/host/install-browser');
    const raw = (globalThis as { __opdHostFactory?: () => Host }).__opdHostFactory?.();
    expect(make).toHaveBeenCalledTimes(1);
    expect(raw).toBe(make.mock.results[0]?.value);
    make.mockRestore();
    expect(globalThis.fetch).toBe(guarded);
    for (const name of ['opd.setAdapterTransport', 'opd.useAdapterTransport', 'opd.readNativeFetch']) {
      expect(Symbol.for(name) in raw!).toBe(false);
    }
    const facade = await import('../src/host/facade');
    const port = facade.installedHost() as unknown as Record<symbol, unknown> & { request: unknown };
    expect(port.request).toBe(raw?.request);
    expect(port.request).not.toBe(before);
    await facade.hostRequest('/manifest.json');
    expect(seen).toEqual(['/manifest.json']);
    expect(port[Symbol.for('opd.useAdapterTransport')]).toBeUndefined();
  });

  it('records a direct fetch when a planted underlying fetch is present', async () => {
    const planted = vi.fn(async () => new Response('skipped'));
    Object.defineProperty(globalThis.fetch, '__opdUnderlying', { value: planted, configurable: true });
    expect(() => { globalThis.fetch('/api/browser/session'); }).toThrow(/blocked fetch outside the host adapter/);
    expect(planted).not.toHaveBeenCalled();
    drainHostViolations();
  });

  it('refuses a kind read through a Host reference outside the seam', () => {
    const host = installedHost() as Host;
    expect(() => host.kind).toThrow(/outside the seam/);
  });

  it('does not install a host when the barrel is imported', async () => {
    vi.resetModules();
    const globalHost = globalThis as { __opdHostFactory?: unknown };
    delete globalHost.__opdHostFactory;
    const facade = await import('../src/host/facade');
    await import('../src/host');
    expect(() => facade.installedHost()).toThrow(/not installed/);
    await import('../src/host/install-browser');
  });
});

describe('browser tile templates', () => {
  it('requires one template for each browser id', () => {
    const [first, ...rest] = TILE_LAYERS;
    expect(parseBrowserTemplates({ layers: TILE_LAYERS })).toEqual(TILE_LAYERS);
    expect(() => parseBrowserTemplates({ layers: [first, ...rest, first] })).toThrow(/id esri-dark/);
    expect(() => parseBrowserTemplates({ layers: rest })).toThrow(/missing esri-dark/);
  });

  it('rejects product ids and rights on a grouped browser template', () => {
    const layers = (fields: Record<string, unknown>) => TILE_LAYERS.map((row) =>
      row.id === 'gibs-geo-ir' ? { ...row, ...fields } : row);
    expect(() => parseBrowserTemplates({ layers: layers({ id: 'gibs-goes-east-ir' }) })).toThrow(/id gibs-goes-east-ir/);
    for (const key of ['enabled_on_ios', 'bundling_allowed', 'storage_policy']) {
      expect(() => parseBrowserTemplates({ layers: layers({ [key]: true }) })).toThrow(/product rights/);
    }
  });

  it('keeps browser products available under their original templates', () => {
    for (const layer of ['GOES-East_ABI_Band13_Clean_Infrared', 'Himawari_AHI_Band13_Clean_Infrared']) {
      const url = tileTemplate('gibs-geo-ir').replace('{layer}', layer).replace('{time}', '2026-12-01T12:00:00Z');
      expect(browserHost.tileUrl('gibs-geo-ir', url)).toBe(url);
      expect(() => browserHost.tileUrl('gibs-true-color', url)).toThrow(/outside the catalogue/);
    }
    expect(tileTemplate('natural-earth-coastline')).toBe('/ne_110m_coastline.geojson');
  });
});

describe('GEO IR catalogue and active source', () => {
  const [west, east, met11, met8] = GEO_IR_SOURCES;
  const frame = '2026-05-04T11:40:00Z';
  const next = '2026-05-04T11:50:00Z';
  const owned = geoIROwnedTileUrl(west, frame);
  const raster = (tiles: string[]) => ({ type: 'raster' as const, tiles, tileSize: 256 });

  function createMap() {
    resetMaplibreDouble();
    return createVendorMap({
      container: document.createElement('div'),
      style: { sources: { [west.sourceId]: raster([owned]) }, layers: [] },
      camera: { center: [0, 0], zoom: 1 },
    });
  }

  it('admits all five owned products through style, add and replacement', async () => {
    const vendor = createMap();
    vendor.removeSource(west.sourceId);
    const registry = currentMaplibreDouble().maplibregl.addProtocol.mock.calls;
    const handler = registry.find(([scheme]) => scheme === 'geo-ir')?.[1];
    const transport = vi.fn(async (_input: string, _init?: RequestInit) => new Response(new Uint8Array([3])));
    installAdapterTransport(transport);
    for (const source of GEO_IR_SOURCES) {
      const spec = raster([geoIROwnedTileUrl(source, frame)]);
      const style: StyleSpec = { sources: {}, layers: [] };
      style.sources[source.sourceId] = spec;
      maplibreStyle(style);
      vendor.addSource(source.sourceId, spec);
      const replacement = geoIROwnedTileUrl(source, next);
      vendor.setRasterTiles(source.sourceId, [replacement]);
      const x = Math.floor((source.subLon + 180) * 64 / 360);
      const url = replacement.replace('{z}/{x}/{y}', '6/' + x + '/32');
      const controller = new AbortController();
      await handler({ url }, controller);
      const expected = geoIRTileUrl(source, next).replace('{z}', '6').replace('{x}', String(x)).replace('{y}', '32');
      expect(transport).toHaveBeenLastCalledWith(expected, { signal: controller.signal });
    }
    expect(geoIRTileUrl(met11, frame)).toContain('products=Met11-SEVIRI-FD-BAND09-enh_20260504_114000&x={x}&y={y}&z={z}');
    expect(geoIRTileUrl(met8, frame)).toContain('products=Met8-SEVIRI-FD-BAND09-enh_20260504_114000&x={x}&y={y}&z={z}');
    expect(realEarthStampToIso('20260230.120000')).toBeNull();
  });

  it('refuses raw, duplicate, misbound or malformed templates at all three vendor boundaries', () => {
    const vendor = createMap();
    for (const tiles of [
      [geoIRTileUrl(west, frame)],
      [geoIROwnedTileUrl(east, frame)],
      [owned.replace(west.layer, east.layer)],
      [owned.replace('2026-05-04', '2026-02-30')],
      [owned.replace('gibs.earthdata.nasa.gov', 'tiles.example')],
      [owned + '&u=other'],
      [owned, owned],
      [owned.replace('{z}/{x}/{y}', '3/1/4')],
    ]) {
      expect(() => maplibreStyle({ sources: { [west.sourceId]: raster(tiles) }, layers: [] })).toThrow(/geo-ir/);
      expect(() => vendor.addSource(west.sourceId, raster(tiles))).toThrow(/geo-ir/);
      expect(() => vendor.setRasterTiles(west.sourceId, tiles)).toThrow(/geo-ir/);
    }
    expect(() => vendor.setRasterTiles('carto-dark', [owned.replace('{z}/{x}/{y}', '3/1/4')])).toThrow(/geo-ir/);
    const met = geoIROwnedTileUrl(met11, frame);
    expect(() => vendor.addSource(met11.sourceId, raster([met.replace(met11.layer, met8.layer)]))).toThrow(/geo-ir/);
    expect(() => vendor.addSource(met11.sourceId, raster([met.replace('_20260504_114000', '')]))).toThrow(/geo-ir/);
  });

  it('dispatches only the active frame through the registered protocol and forgets removed sources', async () => {
    const vendor = createMap();
    const registry = currentMaplibreDouble().maplibregl.addProtocol.mock.calls;
    const handler = registry.find(([scheme]) => scheme === 'geo-ir')?.[1];
    const transport = vi.fn(async (_input: string, _init?: RequestInit) => new Response(new Uint8Array([3])));
    installAdapterTransport(transport);
    const controller = new AbortController();
    const read = (tile: string) => handler({ url: tile.replace('{z}/{x}/{y}', '3/1/4') }, controller);
    await read(owned);
    const replacement = geoIROwnedTileUrl(west, next);
    vendor.setRasterTiles(west.sourceId, [replacement]);
    await expect(read(owned)).rejects.toThrow(/geo-ir/);
    await expect(read(replacement + '&u=duplicate')).rejects.toThrow(/geo-ir/);
    await expect(read(replacement.replace(west.layer, east.layer))).rejects.toThrow(/geo-ir/);
    await expect(read(geoIROwnedTileUrl(east, next))).rejects.toMatchObject({ status: 404 });
    await read(replacement);
    vendor.removeSource(west.sourceId);
    await expect(read(replacement)).rejects.toThrow(/geo-ir/);
    expect(transport.mock.calls).toEqual([frame, next].map((time) => [
      geoIRTileUrl(west, time).replace('{z}/{y}/{x}', '3/4/1'), { signal: controller.signal },
    ]));
  });
});
