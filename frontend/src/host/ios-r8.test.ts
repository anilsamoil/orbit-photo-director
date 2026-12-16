import { installAdapterTransport } from '../../test/adapter-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderCard } from '../card';
import { buildTargetPopupContent } from '../map/features/targets/popup';
import { resolveAccountProfile } from '../profile-session';
import { applicableIosPool, clearSnapshot, readIosPool, readSnapshot, saveIosPool } from '../snapshot';
import { buildPrecacheUrls, publicPrefetchPasses } from '../tile-precache';
import type { Manifest, PassEntry } from '../types';
import {
  fetchIosPasses,
} from '../manifest';
import {
  iosMapRequest,
  layerById,
  pointCredit,
  presentPass,
  readSessionTile,
} from './catalogue';

const NOW = Date.parse('2024-10-17T12:00:00Z');

function pass(overrides: Partial<PassEntry> = {}): PassEntry {
  return {
    target_id: 'tokyo-night',
    target_name: 'Tokyo',
    target_lat: 35.68,
    target_lon: 139.69,
    closest_approach: '2024-10-17T12:23:00Z',
    score: 80,
    cloud_fraction: 12,
    cloud_source: 'gibs',
    ...overrides,
  } as PassEntry;
}

function ios(): void {
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('presented scores and sampler credits', () => {
  it('keeps a withheld score off the pin and names the sampler that produced the percent', () => {
    ios();
    const hidden = presentPass(pass({ cloud_source: 'meteosat-ir108', score: 91, cloud_fraction: 40 }), 'ios');
    expect(hidden.scoreState.kind).toBe('withheld');
    expect(hidden.score).toBeUndefined();
    expect(hidden.cloud_fraction).toBeUndefined();
    const shown = presentPass(pass({ score: 64, cloud_source: 'gibs' }), 'ios');
    expect(shown.scoreState).toEqual({ kind: 'available', score: 64, components: undefined });
    const gibs = buildTargetPopupContent({
      target_name: 'Tokyo',
      has_pass: true,
      cloud_fraction: 12,
      cloud_source: 'gibs',
      scoreState: shown.scoreState,
    }, NOW);
    expect(gibs.textContent).toContain('NASA GIBS MODIS cloud fraction');
    expect(gibs.textContent).toContain('Observed MODIS cloud fraction for this pass.');
    expect(gibs.textContent).not.toContain('VIIRS');
    expect(gibs.textContent).not.toContain('<a');
    const forecast = renderCard(presentPass(pass({ cloud_source: 'gfs-forecast', score: 64 }), 'ios'), NOW, false, () => undefined);
    expect(forecast.textContent).toContain('Hour sample on a 0.25 degree grid, rounded to the nearest percent.');
    expect(forecast.textContent).not.toContain('<a');
    const west = buildTargetPopupContent({
      target_name: 'Honolulu',
      has_pass: true,
      cloud_fraction: 20,
      cloud_source: 'geo-ir-goes-w',
      scoreState: { kind: 'available', score: 70 },
    }, NOW);
    expect(west.textContent).toContain('NASA GIBS');
    expect(west.textContent).toContain('NOAA');
    expect(west.textContent).toContain('Observed GOES-West infrared sample for this pass.');
    expect(west.textContent).not.toContain('Hour sample');
    expect(west.textContent).not.toContain('GOES-East');
    const none = buildTargetPopupContent({
      target_name: 'Gap',
      has_pass: true,
      cloud_fraction: 50,
      cloud_source: 'geo-ir-nodata',
      scoreState: { kind: 'available', score: 40 },
    }, NOW);
    expect(none.textContent).not.toContain('GOES-East');
    expect(none.textContent).not.toContain('Hour sample');
    expect(pointCredit('gfs-forecast')?.disclosure).toContain('0.25 degree grid');
    expect(pointCredit('geo-ir-goes-e')?.label).toContain('NASA GIBS');
    expect(pointCredit('geo-ir-goes-e')?.label).toContain('NOAA');
    expect(pointCredit('geo-ir-goes-e')?.disclosure).toContain('GOES-East');
    expect(pointCredit('gibs-no-obs')).toBeNull();
  });
});

describe('public prefetch', () => {
  it('admits only a canonical public catalog id before the cap', () => {
    const catalog = ['alpha', 'beta', 'gamma', 'delta'].map((id) => ({ id, geom: { lat: 1, lon: 2 } }));
    const rows = ['unclassified', 'alpha', 'beta', 'gamma', 'delta'].map((id) => pass({
      target_id: id, target_lat: 1, target_lon: 2,
      ...(id === 'unclassified' ? {} : { provenance: 'public-catalog' as const }),
    }));
    const admitted = publicPrefetchPasses(rows, catalog, 4);
    expect(admitted.map((row) => row.target_id)).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    const urls = buildPrecacheUrls(admitted, 'https://example.test/{z}/{x}/{y}.jpg');
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.join(' ')).not.toContain('NaN');
  });
});

describe('session tile protocol', () => {
  it('returns bytes, reuses them, and fetches Esri again', async () => {
    ios();
    const created: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(String(blob));
      return 'blob:leaked';
    });
    const goes = layerById('gibs-goes-east-ir')!.url!
      .replace('{z}', '3').replace('{x}', '0').replace('{y}', '0').replace('{time}', '2024-10-17T00_00');
    const esri = layerById('esri-world-imagery')!.url!
      .replace('{z}', '3').replace('{y}', '2').replace('{x}', '1');
    const fetches: string[] = [];
    const fetchImpl = (async (url: string) => {
      fetches.push(url);
      return { ok: true, blob: async () => new Blob([url]) };
    }) as unknown as typeof fetch;
    expect(await iosMapRequest(goes, 'Tile', 'ios')).toEqual({ url: `opdtile://${encodeURIComponent(goes)}` });
    expect(await iosMapRequest(esri, 'Tile', 'ios')).toMatchObject({ url: esri, cache: 'no-store' });
    const first = await readSessionTile(`opdtile://${encodeURIComponent(goes)}`, undefined, fetchImpl, NOW);
    const second = await readSessionTile(`opdtile://${encodeURIComponent(goes)}`, undefined, fetchImpl, NOW + 1_000);
    expect(new TextDecoder().decode(first)).toBe(goes);
    expect(second.byteLength).toBe(first.byteLength);
    expect(fetches.filter((url) => url === goes)).toEqual([goes]);
    await readSessionTile(`opdtile://${encodeURIComponent(goes)}`, undefined, fetchImpl, NOW + 31 * 60 * 1000);
    expect(fetches.filter((url) => url === goes)).toEqual([goes, goes]);
    for (let index = 1; index <= 8; index += 1) {
      const tile = goes.replace('/0/0.png', index < 8 ? `/${index}/0.png` : '/0/1.png');
      await readSessionTile(`opdtile://${encodeURIComponent(tile)}`, undefined, fetchImpl, NOW + 31 * 60 * 1000);
    }
    await readSessionTile(`opdtile://${encodeURIComponent(goes)}`, undefined, fetchImpl, NOW + 31 * 60 * 1000);
    expect(fetches.filter((url) => url === goes).length).toBe(3);
    await loadEsriTwice(esri, fetchImpl);
    expect(fetches.filter((url) => url === esri)).toEqual([esri, esri]);
    expect(created).toEqual([]);
    const aborted = new AbortController();
    aborted.abort();
    await expect(readSessionTile(`opdtile://${encodeURIComponent(goes)}`, aborted.signal, fetchImpl, NOW)).rejects.toThrow(/aborted/i);
  });
});

async function loadEsriTwice(url: string, fetchImpl: typeof fetch): Promise<void> {
  const { loadIosTile } = await import('./catalogue');
  await loadIosTile(url, 'ios', fetchImpl, NOW);
  await loadIosTile(url, 'ios', fetchImpl, NOW + 1);
}

describe('account plan bytes', () => {
  it('verifies the installed descriptor for the signed-in account and not another', async () => {
    const body = JSON.stringify([
      pass({ target_id: 'g1-synthetic' }),
      pass({ target_id: 'g1-later', closest_approach: '2024-10-17T14:00:00Z' }),
    ]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const entry = { path: 'v/g1/ios_passes.json', sha256, bytes: body.length };
    const manifest = {
      version: 'g1-fixture',
      artifacts: { profiles: { 'g1-fixture': { ios_passes: entry } } },
    } as unknown as Manifest;
    const fetches: string[] = [];
    const transport = vi.fn(async (url: string, _init?: RequestInit) => {
      fetches.push(url);
      return new Response(body, { status: 200 });
    });
    installAdapterTransport(transport);
    const rows = await fetchIosPasses(manifest, '', 'g1-fixture');
    expect(rows?.map((row) => row.target_id)).toEqual(['g1-synthetic', 'g1-later']);
    expect(fetches).toEqual(['/v/g1/ios_passes.json']);
    await expect(fetchIosPasses(manifest, '', 'other-account')).resolves.toBeNull();
    expect(fetches).toEqual(['/v/g1/ios_passes.json']);
    expect(transport.mock.calls[0]?.[1]?.cache).toBe('force-cache');
    ios();
    await expect(fetchIosPasses(manifest, '', 'g1-fixture')).resolves.toHaveLength(2);
    expect(transport.mock.calls[1]?.[1]?.cache).toBe('no-store');
    entry.sha256 = '0'.repeat(64);
    await expect(fetchIosPasses(manifest, '', 'g1-fixture')).rejects.toThrow(/sha256 mismatch/);
    await expect(fetchIosPasses(manifest, '', 'other-account')).resolves.toBeNull();
    expect(transport).toHaveBeenCalledTimes(3);
  });
});

describe('snapshot account migration', () => {
  it('moves a verified account off the legacy key and drops the source when the rewrite fails', async () => {
    ios();
    installAdapterTransport(vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      profile: { name: 'anil', displayName: 'Anil' },
      profiles: [{ name: 'anil', displayName: 'Anil' }],
    }))));
    await resolveAccountProfile();
    const dirty = JSON.stringify({
      manifest: { version: '20241017T120000Z', generated_at: '2024-10-17T12:00:00Z', freshness: { ok: true } },
      top5: [pass({ target_id: 'launch:site', launch: { name: 'Demo' } as PassEntry['launch'] })],
      top_24h: [],
      track: { tle_age_hours: 1 },
      status: { launches_last_successful_fetch: '2024-10-17T10:00:00Z' },
      savedAt: NOW,
    });
    localStorage.setItem('opd-snapshot', dirty);
    const restored = readSnapshot();
    expect(restored?.top5).toEqual([]);
    expect(restored?.status?.launches_last_successful_fetch).toBeUndefined();
    expect(localStorage.getItem('opd-snapshot')).toBeNull();
    const account = localStorage.getItem('opd-snapshot:anil');
    expect(account).toBeTruthy();
    expect(account).not.toContain('launch:site');
    expect(account).not.toContain('launches_last_successful_fetch');
    const memoryStore = new Map<string, string>([['opd-snapshot', dirty]]);
    const writes: string[] = [];
    let failSource = true;
    let failDestination = false;
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => memoryStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes.push(key);
        if (failSource && key === 'opd-snapshot') throw new Error('source write failed');
        if (failDestination && key === 'opd-snapshot:anil') throw new Error('destination write failed');
        memoryStore.set(key, value);
      },
      removeItem: (key: string) => { memoryStore.delete(key); },
      clear: () => { memoryStore.clear(); },
      key: (index: number) => [...memoryStore.keys()][index] ?? null,
      get length() { return memoryStore.size; },
    });
    const kept = readSnapshot();
    expect(kept?.top5).toEqual([]);
    expect(memoryStore.has('opd-snapshot')).toBe(false);
    failSource = false;
    failDestination = true;
    memoryStore.set('opd-snapshot', dirty);
    writes.length = 0;
    const memory = readSnapshot();
    expect(memory?.top5).toEqual([]);
    expect(memoryStore.has('opd-snapshot:anil')).toBe(false);
    expect(memoryStore.get('opd-snapshot')).not.toContain('launch:site');
    failDestination = false;
    const clean = memoryStore.get('opd-snapshot') ?? '';
    memoryStore.set('opd-snapshot:anil', clean);
    memoryStore.delete('opd-snapshot');
    writes.length = 0;
    readSnapshot();
    expect(writes).toEqual([]);
    memoryStore.set('opd-snapshot', dirty);
    const pool = { version: '20241017T120000Z', account: 'anil', profile: 'fixture', state: 'empty' as const };
    expect(saveIosPool(pool)).toBe(true);
    expect(applicableIosPool(pool.version, pool.account, pool.profile)).toEqual(pool);
    expect(applicableIosPool(pool.version, pool.account, 'other')).toBeNull();
    expect(applicableIosPool(pool.version, 'other', pool.profile)).toBeNull();
    expect(applicableIosPool('20241017T130000Z', pool.account, pool.profile)).toBeNull();
    clearSnapshot();
    expect(readIosPool()).toBeNull();
    expect(readSnapshot()).toBeNull();
  });
});

describe('bundled map resources', () => {
  it('keeps coastline and glyph requests on their bundled urls', async () => {
    ios();
    expect(await iosMapRequest('/ne_110m_coastline.geojson', 'Source', 'ios')).toEqual({ url: '/ne_110m_coastline.geojson' });
    const glyph = await iosMapRequest('/fonts/Open Sans Regular/0-255.pbf', 'Glyphs', 'ios');
    expect(glyph.url).toBe('/fonts/Open Sans Regular/0-255.pbf');
  });
});
