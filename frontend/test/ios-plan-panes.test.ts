import { installAdapterTransport } from './adapter-transport';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as manifestModule from '../src/manifest';
import type { Manifest, PassEntry, Track } from '../src/types';
import { SNAPSHOT_KEY, readIosPool, readSnapshot, saveIosPool, saveSnapshot } from '../src/snapshot';
import * as tiles from '../src/tile-precache';

vi.mock('../src/manifest', () => ({
  fetchManifest: vi.fn(),
  fetchTop5: vi.fn(),
  fetchTop24h: vi.fn(),
  fetchTrack: vi.fn(),
  fetchStatus: vi.fn(async () => null),
  fetchIosPasses: vi.fn(),
  fetchCuratedTargets: vi.fn(async () => []),
  fetchArtifact: vi.fn(),
  fetchPasses: vi.fn(async () => []),
  artifactUrl: vi.fn(),
}));

vi.mock('../src/tile-precache', async () => {
  const actual = await vi.importActual<typeof import('../src/tile-precache')>('../src/tile-precache');
  return { ...actual, precacheTilesForTargets: vi.fn(actual.precacheTilesForTargets), precacheWorldBaseTiles: vi.fn() };
});

vi.mock('maplibre-gl', async () => (await import('./maplibre-double')).maplibreModuleMock());

vi.mock('../src/map', () => ({
  renderMap: vi.fn(async (_manifest: Manifest, pool?: PassEntry[] | null) => {
    const map = document.getElementById('map');
    if (!map) return;
    const rows = pool ?? [];
    map.dataset.passPool = pool == null ? 'unavailable' : rows.length === 0 ? 'empty' : 'ready';
    map.dataset.pins = rows.map((row) => row.target_id).join(',');
  }),
  refreshMapForManifest: vi.fn(async (_manifest: Manifest, pool?: PassEntry[] | null) => {
    const map = document.getElementById('map');
    if (!map) return;
    const rows = pool ?? [];
    map.dataset.passPool = pool == null ? 'unavailable' : rows.length === 0 ? 'empty' : 'ready';
    map.dataset.pins = rows.map((row) => row.target_id).join(',');
  }),
  resizeMap: vi.fn(),
  focusLaunchOnMap: vi.fn(),
  clearLaunchOnMap: vi.fn(() => false),
  isLaunchShownOnMap: vi.fn(() => false),
  applyDistanceThreshold: vi.fn(),
  dropLookupPin: vi.fn(),
  getSatelliteTopbarReadouts: vi.fn(() => []),
  applyFollowISS: vi.fn(),
}));

vi.mock('../src/aurora', async () => {
  const actual = await vi.importActual<typeof import('../src/aurora')>('../src/aurora');
  return { ...actual, fetchKpData: vi.fn(async () => null), renderKpWidget: vi.fn(), initKpWidget: vi.fn() };
});

const DOM = `<div id="status-banner"></div><div id="view" class="view-map"><div id="empty" hidden></div><div id="cards"></div><div id="upcoming-empty" hidden></div><div id="upcoming-cards"></div><div id="map"></div></div>`;

function manifest(version: string): Manifest {
  return {
    version,
    generated_at: new Date().toISOString(),
    tle_epoch: '2026-12-11T00:00:00Z',
    cloud_composite_hour: '2026-12-11T00:00:00Z',
    target_data_version: 'v1',
    build_version: 'test',
    freshness: { tle_hours: 1, cloud_hours: 0, ok: true },
    artifacts: {},
  } as Manifest;
}

function pass(id: string, minutes: number): PassEntry {
  return {
    target_id: id,
    target_name: id,
    target_lat: 1,
    target_lon: 2,
    closest_approach: new Date(Date.now() + minutes * 60_000).toISOString(),
    score: 80,
    cloud_fraction: 10,
    cloud_source: 'gibs',
    obstruction_class: 'clear',
    pass_regime: 'day',
    p_unobstructed: 0.9,
    score_components: { p_unobstructed: 0.9, regime_fit: 1, nadir_proximity: 1, priority_weight: 1, tle_freshness: 1 },
    iss_at_closest: { lat: 1, lon: 2, alt_km: 420 },
  } as PassEntry;
}

const track = { tle_age_hours: 1, iss_polynomial: { start: new Date().toISOString(), duration_seconds: 3600, lat_coeffs: [0], lon_coeffs: [0], polynomial_order: 0 }, track_points: [], tle: { line1: '1', line2: '2' } } as unknown as Track;

const transport = vi.fn(async (_url: string) => new Response(null, { status: 204 }));

beforeEach(() => {
  document.body.innerHTML = DOM;
  localStorage.clear();
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.mocked(manifestModule.fetchTrack).mockResolvedValue(track);
  vi.mocked(manifestModule.fetchStatus).mockResolvedValue(undefined as never);
  installAdapterTransport(transport.mockClear());
});

describe('one iOS pool across the panes', () => {
  it('keeps a good pool when ranked artifacts fail, and does not keep an old pool under a new version', async () => {
    vi.resetModules();
    const near = pass('pool-near', 30);
    const later = pass('pool-later', 120);
    const loaded = await import('../src/manifest');
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T010000Z'));
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([near, later]);
    vi.mocked(loaded.fetchTop5).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchTop24h).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchTrack).mockResolvedValue(track);
    vi.mocked(loaded.fetchStatus).mockResolvedValue(undefined as never);
    saveSnapshot({
      manifest: manifest('20261211T000000Z'),
      top5: [],
      top_24h: [],
      track,
      status: null,
      savedAt: Date.now(),
    });
    const { doRefresh, mountMapForTest } = await import('../src/main');
    mountMapForTest(await import('../src/map'));
    await doRefresh();
    expect(document.querySelector('#cards [data-target-id="pool-near"]')).not.toBeNull();
    expect(document.querySelector('#upcoming-cards [data-target-id="pool-later"]')).not.toBeNull();
    expect(document.getElementById('map')?.dataset.pins).toContain('pool-near');
    expect(readIosPool()).toMatchObject({ version: '20261211T010000Z', state: 'ready' });
    expect(readSnapshot()?.manifest.version).toBe('20261211T000000Z');
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T020000Z'));
    vi.mocked(loaded.fetchIosPasses).mockRejectedValue(new Error('pool down'));
    vi.mocked(loaded.fetchTop5).mockResolvedValue([pass('ranked-only', 20)]);
    vi.mocked(loaded.fetchTop24h).mockResolvedValue([]);
    await doRefresh();
    expect(readSnapshot()?.ios_plan).toMatchObject({ version: '20261211T020000Z', state: 'unavailable' });
    expect(readIosPool()).toMatchObject({ version: '20261211T020000Z', state: 'unavailable' });
    expect(readSnapshot()?.ios_passes).toBeUndefined();
    expect(document.getElementById('empty')?.textContent).toBe('The complete pass list is unavailable.');
    expect(document.getElementById('upcoming-empty')?.textContent).toBe('The complete pass list is unavailable.');
    expect(document.getElementById('map')?.dataset.passPool).toBe('unavailable');
    expect(document.getElementById('map')?.dataset.pins).toBe('');
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([]);
    await doRefresh();
    expect(readSnapshot()?.ios_plan?.state).toBe('empty');
    expect(readIosPool()?.state).toBe('empty');
    expect(document.getElementById('empty')?.textContent).not.toBe('The complete pass list is unavailable.');
    expect(document.getElementById('map')?.dataset.passPool).toBe('empty');
    expect(localStorage.getItem(SNAPSHOT_KEY)).toContain('20261211T020000Z');
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([pass('recovered', 25)]);
    await doRefresh();
    expect(document.querySelector('#cards [data-target-id="recovered"]')).not.toBeNull();
    expect(document.getElementById('map')?.dataset.pins).toContain('recovered');
    expect(readIosPool()?.state).toBe('ready');
  });

  it('saves a cold-start pool without a track and restores only the matching account', async () => {
    vi.resetModules();
    const loaded = await import('../src/manifest');
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T040000Z'));
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([pass('cold', 15)]);
    vi.mocked(loaded.fetchTop5).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchTop24h).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchTrack).mockRejectedValue(new Error('no track'));
    const { doRefresh, mountMapForTest, bootFromSnapshot } = await import('../src/main');
    mountMapForTest(await import('../src/map'));
    await doRefresh();
    expect(readSnapshot()).toBeNull();
    expect(readIosPool()).toMatchObject({ version: '20261211T040000Z', state: 'ready', account: '' });
    expect(document.querySelector('#cards [data-target-id="cold"]')).not.toBeNull();
    expect(document.getElementById('map')?.dataset.pins).toContain('cold');
    saveSnapshot({
      manifest: manifest('20261211T040000Z'), top5: [], top_24h: [], track, status: null, savedAt: Date.now(),
    });
    saveIosPool({ version: '20261211T040000Z', account: 'other', state: 'ready', passes: [pass('other-account', 10)] });
    expect(bootFromSnapshot()).toBe(true);
    expect(document.querySelector('#cards [data-target-id="other-account"]')).toBeNull();
    expect(document.getElementById('empty')?.textContent).toBe('The complete pass list is unavailable.');
    saveIosPool({ version: '20261211T040000Z', account: '', state: 'ready', passes: [pass('cold', 15)] });
    bootFromSnapshot();
    expect(document.querySelector('#cards [data-target-id="cold"]')).not.toBeNull();
  });

  it('updates actual mounted pins, both panes and storage while track is blocked and across same-version recovery', async () => {
    vi.resetModules();
    const loaded = await import('../src/manifest');
    const main = await import('../src/main');
    const map = await vi.importActual<typeof import('../src/map')>('../src/map');
    const { renderedMap, resetMaplibreDouble, TRACK_FIXTURE } = await import('./maplibre-double');
    resetMaplibreDouble();
    const earlier = manifest('20261211T010000Z');
    const newer = manifest('20261211T020000Z');
    vi.mocked(loaded.fetchArtifact).mockImplementation(async (_, key) => key === 'track' ? TRACK_FIXTURE : null);
    await map.renderMap(earlier, [pass('old', 20)]);
    main.mountMapForTest(map);
    const ids = () => {
      const source = renderedMap().getSource('targets')!;
      const data = vi.mocked(source.setData).mock.calls.at(-1)?.[0] ?? source.spec.data;
      return (data as GeoJSON.FeatureCollection).features.map((feature) => feature.properties?.target_id);
    };
    expect(ids()).toEqual(['old']);
    let release!: () => void;
    const blocked = new Promise<null>((resolve) => { release = () => resolve(null); });
    vi.mocked(loaded.fetchArtifact).mockImplementation(async (_, key) => key === 'track' ? blocked : null);
    vi.mocked(loaded.fetchManifest).mockResolvedValue(newer);
    vi.mocked(loaded.fetchTrack).mockRejectedValue(new Error('no track'));
    vi.mocked(loaded.fetchTop5).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchTop24h).mockRejectedValue(new Error('ranked down'));
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([pass('near', 15), pass('later', 121)]);
    await main.doRefresh();
    expect(ids()).toEqual(['near', 'later']);
    expect(document.querySelector('#cards [data-target-id="near"]')).not.toBeNull();
    expect(document.querySelector('#upcoming-cards [data-target-id="later"]')).not.toBeNull();
    expect(readSnapshot()).toBeNull();
    expect(readIosPool()?.manifest?.version).toBe(newer.version);
    document.getElementById('cards')!.replaceChildren();
    expect(main.bootFromSnapshot()).toBe(true);
    expect(document.querySelector('#cards [data-target-id="near"]')).not.toBeNull();
    expect(main.getCurrentManifest()?.version).toBe(newer.version);
    vi.mocked(loaded.fetchManifest).mockResolvedValue(earlier);
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([pass('regression', 40)]);
    await main.doRefresh();
    expect(main.getCurrentManifest()?.version).toBe(newer.version);
    expect(ids()).toEqual(['near', 'later']);
    vi.mocked(loaded.fetchManifest).mockResolvedValue(newer);
    vi.mocked(loaded.fetchTrack).mockResolvedValue(track);
    vi.mocked(loaded.fetchTop5).mockResolvedValue([pass('ranked', 20)]);
    vi.mocked(loaded.fetchTop24h).mockResolvedValue([]);
    vi.mocked(loaded.fetchIosPasses).mockRejectedValue(new Error('pool down'));
    await main.doRefresh();
    expect(ids()).toEqual([]);
    expect(readIosPool()?.state).toBe('unavailable');
    expect(document.getElementById('empty')?.textContent).toBe('The complete pass list is unavailable.');
    expect(document.getElementById('upcoming-empty')?.textContent).toBe('The complete pass list is unavailable.');
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([]);
    await main.doRefresh();
    expect(ids()).toEqual([]);
    expect(readIosPool()?.state).toBe('empty');
    expect(document.getElementById('map')?.dataset.passPool).toBe('empty');
    expect(document.getElementById('empty')?.textContent).not.toBe('The complete pass list is unavailable.');
    expect(document.getElementById('upcoming-empty')?.textContent).not.toBe('The complete pass list is unavailable.');
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([pass('fixed', 15), pass('later-fixed', 122)]);
    await main.doRefresh();
    expect(ids()).toEqual(['fixed', 'later-fixed']);
    expect(document.querySelector('#cards [data-target-id="fixed"]')).not.toBeNull();
    expect(document.querySelector('#upcoming-cards [data-target-id="later-fixed"]')).not.toBeNull();
    expect(readIosPool()?.passes?.map((row) => row.target_id)).toEqual(['fixed', 'later-fixed']);
    release();
  });

  it('waits for the shared vendor load and mounts once for the newest cold render', async () => {
    vi.resetModules();
    const loaded = await import('../src/manifest');
    const map = await vi.importActual<typeof import('../src/map')>('../src/map');
    const { renderedMap, resetMaplibreDouble, TRACK_FIXTURE } = await import('./maplibre-double');
    resetMaplibreDouble();
    let release!: (value: Track) => void;
    const stalled = new Promise<Track>((resolve) => { release = resolve; });
    let start!: () => void;
    const reading = new Promise<void>((resolve) => { start = resolve; });
    vi.mocked(loaded.fetchArtifact).mockImplementation(async (doc, key) => {
      if (key !== 'track') return null;
      if (doc.version === 'v2') { start(); return stalled; }
      return TRACK_FIXTURE;
    });
    const first = map.renderMap(manifest('v1'), [pass('obsolete', 30)]);
    const vendor = renderedMap();
    const emit = vi.spyOn(vendor, 'emitLoad').mockImplementation(() => {});
    const second = map.refreshMapForManifest(manifest('v2'), [pass('pending', 35)]);
    await Promise.resolve();
    expect(vendor.getSource('targets')).toBeUndefined();
    emit.mockRestore();
    vendor.emitLoad();
    await reading;
    await first;
    expect(vendor.getLayer('targets-layer')).toBeDefined();
    await map.refreshMapForManifest(manifest('v3'), [pass('latest', 45)]);
    release(TRACK_FIXTURE);
    await second;
    const source = vendor.getSource('targets')!;
    const updates = vi.mocked(source.setData).mock.calls.map(([value]) => value as GeoJSON.FeatureCollection);
    expect(updates.at(-1)?.features.map((entry) => entry.properties?.target_id)).toEqual(['latest']);
    expect(updates.flatMap((batch) => batch.features.map((entry) => entry.properties?.target_id))).not.toContain('obsolete');
    expect(vendor.handlers.filter((row) => row.event === 'mouseenter' && row.layerId === 'targets-layer')).toHaveLength(1);
    expect(vendor.getLayer('terminator-line-layer')).toBeDefined();
  });

  it('discards a completed pool read after the selected profile changes', async () => {
    vi.resetModules();
    const loaded = await import('../src/manifest');
    const main = await import('../src/main');
    main._setProfileForTests({ name: 'first' });
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T010000Z'));
    vi.mocked(loaded.fetchTop5).mockResolvedValue([]);
    vi.mocked(loaded.fetchTop24h).mockResolvedValue([]);
    vi.mocked(loaded.fetchIosPasses).mockImplementation(async () => {
      main._setProfileForTests({ name: 'next' });
      return [pass('previous', 24)];
    });
    await main.doRefresh();
    expect(readIosPool()).toBeNull();
    expect(readSnapshot()).toBeNull();
    expect(document.querySelector('#cards [data-target-id="previous"]')).toBeNull();
  });

  it('dispatches the signed-in canonical plan and not a private or unclassified row', async () => {
    vi.resetModules();
    const loaded = await import('../src/manifest');
    const catalog = [
      { id: 'public-row', geom: { lat: 10, lon: 20 } },
      { id: 'second', geom: { lat: 11, lon: 21 } },
      { id: 'third', geom: { lat: 12, lon: 22 } },
      { id: 'fourth', geom: { lat: 13, lon: 23 } },
    ];
    const canonical = ['public-row', 'second', 'third', 'fourth'].map((id, index) => {
      const row = pass(id, 20);
      row.target_lat = 10 + index;
      row.target_lon = 20 + index;
      row.provenance = 'public-catalog';
      return row;
    });
    catalog.push({ id: 'unclassified', geom: { lat: 1, lon: 2 } });
    catalog.push({ id: 'override', geom: { lat: 1, lon: 2 } });
    catalog.push({ id: 'nan', geom: { lat: 1, lon: 2 } });
    canonical.unshift(pass('unclassified', 20), { ...pass('override', 20), provenance: 'account' },
      { ...pass('nan', 20), target_lat: Number.NaN, provenance: 'public-catalog' });
    const privateRow = pass('public-row', 20);
    privateRow.provenance = 'account';
    privateRow.target_lat = 10;
    privateRow.target_lon = 20;
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T050000Z'));
    vi.mocked(loaded.fetchIosPasses).mockImplementation(async (_manifest, _base, profile) => profile ? [privateRow] : canonical);
    vi.mocked(loaded.fetchCuratedTargets).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(catalog as never);
    vi.mocked(loaded.fetchTop5).mockResolvedValue([]);
    vi.mocked(loaded.fetchTop24h).mockResolvedValue([]);
    const { doRefresh, _setProfileForTests } = await import('../src/main');
    _setProfileForTests({ name: 'jack' });
    vi.mocked(tiles.precacheTilesForTargets).mockClear();
    await doRefresh();
    expect(tiles.precacheTilesForTargets).not.toHaveBeenCalled();
    await doRefresh();
    await doRefresh();
    expect(tiles.precacheTilesForTargets).toHaveBeenCalledTimes(1);
    const dispatched = vi.mocked(tiles.precacheTilesForTargets).mock.calls.map((call) => call[0]);
    const ids = dispatched.flat().map((row) => row.target_id);
    expect(ids).toEqual(['public-row', 'second', 'third']);
    expect(ids).not.toContain('fourth');
    expect(ids).not.toContain('unclassified');
    const requested = transport.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('earthdata.nasa.gov'));
    const eligible = canonical.filter((row) => ['public-row', 'second', 'third'].includes(row.target_id));
    const expected = tiles.buildPrecacheUrls(eligible, tiles.gibsTrueColorUrl(tiles.yesterdayIso()));
    expect(requested.length).toBeGreaterThan(0);
    expect(requested).toEqual([...new Set(expected.filter((url) => url.includes('earthdata.nasa.gov')))]);
    expect(dispatched.flat().every((row) => row.provenance === 'public-catalog')).toBe(true);
    expect(document.querySelector('#cards [data-target-id="public-row"]')).not.toBeNull();
  });
});
