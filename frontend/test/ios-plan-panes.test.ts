import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as manifestModule from '../src/manifest';
import type { Manifest, PassEntry, Track } from '../src/types';
import { SNAPSHOT_KEY, readSnapshot, saveSnapshot } from '../src/snapshot';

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
  return { ...actual, precacheTilesForTargets: vi.fn(), precacheWorldBaseTiles: vi.fn() };
});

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

beforeEach(() => {
  document.body.innerHTML = DOM;
  localStorage.clear();
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.mocked(manifestModule.fetchTrack).mockResolvedValue(track);
  vi.mocked(manifestModule.fetchStatus).mockResolvedValue(undefined as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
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
    expect(readSnapshot()?.ios_plan).toMatchObject({ version: '20261211T010000Z', state: 'ready' });
    vi.mocked(loaded.fetchManifest).mockResolvedValue(manifest('20261211T020000Z'));
    vi.mocked(loaded.fetchIosPasses).mockRejectedValue(new Error('pool down'));
    vi.mocked(loaded.fetchTop5).mockResolvedValue([pass('ranked-only', 20)]);
    vi.mocked(loaded.fetchTop24h).mockResolvedValue([]);
    await doRefresh();
    expect(readSnapshot()?.ios_plan).toMatchObject({ version: '20261211T020000Z', state: 'unavailable' });
    expect(readSnapshot()?.ios_passes).toBeUndefined();
    expect(document.getElementById('map')?.dataset.passPool).toBe('unavailable');
    expect(document.getElementById('map')?.dataset.pins).toBe('');
    vi.mocked(loaded.fetchIosPasses).mockResolvedValue([]);
    await doRefresh();
    expect(readSnapshot()?.ios_plan?.state).toBe('empty');
    expect(document.getElementById('map')?.dataset.passPool).toBe('empty');
    expect(localStorage.getItem(SNAPSHOT_KEY)).toContain('20261211T020000Z');
  });
});
