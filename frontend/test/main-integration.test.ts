import { dispatchAdapterTransport, installAdapterTransport } from './adapter-transport';
/**
 * Integration tests for main.ts orchestration: boot order, transactional
 * refresh, !isOnline guard, offline-banner branches, pending-sync badge.
 *
 * The 6 critical findings from the V2 /review pass all surfaced because
 * main.ts's coordination layer was never directly tested. These tests
 * cover the V2-plan-required `main.boot order`, `main.transactional refresh`,
 * `main.pending-sync badge`, `manifest.snapshot-on-success`, and
 * `manifest.snapshot-on-fail` cases.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as manifestModule from '../src/manifest';
import type { Manifest, PassEntry, Track } from '../src/types';
import { artifact as launchArtifact, assessment, catalog, catalogItem, launch, plannerItem, supported, NOW as LAUNCH_NOW } from './launch-fixtures';
import { tiersAt } from '../src/launch-tiers';
import * as profileApi from '../src/profile-api';
import { createVendorDouble } from './vendor-map-double';

const schedulerStops = vi.hoisted(() => new Set<() => void>());
const profileStops = vi.hoisted(() => new Set<() => void>());
vi.mock('../src/profile-events', async () => {
  const actual = await vi.importActual<typeof import('../src/profile-events')>('../src/profile-events');
  return { ...actual, subscribeProfileChanged: (handler: Parameters<typeof actual.subscribeProfileChanged>[0]) => {
    const stop = actual.subscribeProfileChanged(handler);
    profileStops.add(stop);
    return stop;
  } };
});
vi.mock('../src/network-status', async () => {
  const actual = await vi.importActual<typeof import('../src/network-status')>('../src/network-status');
  return { ...actual, createPollScheduler: (options: Parameters<typeof actual.createPollScheduler>[0]) => {
    const scheduler = actual.createPollScheduler(options);
    schedulerStops.add(() => scheduler.stop());
    return scheduler;
  } };
});

vi.mock('../src/profile-api', async () => {
  const actual = await vi.importActual<typeof import('../src/profile-api')>('../src/profile-api');
  return { ...actual, deleteProfileTarget: vi.fn() };
});

// These orchestration fixtures exercise the legacy cache migration boundary.
// Account selection and fail-closed boot are tested in account-session.test.ts.
const session = vi.hoisted(() => ({
  account: null as { name: string; displayName: string; isVerified: boolean } | null,
  useActual: false,
}));
vi.mock('../src/profile-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/profile-session')>();
  return {
    ...actual,
    getAccountProfile: () => session.useActual ? actual.getAccountProfile() : session.account,
    getSignedInAccountProfile: () => session.useActual ? actual.getSignedInAccountProfile() : null,
    resolveAccountProfile: async () => session.useActual
      ? actual.resolveAccountProfile()
      : session.account ?? { name: 'anil', displayName: 'Anil', isVerified: true },
  };
});

// Mock the network layer at module boundary so tests control what each
// fetch resolves with.
vi.mock('../src/manifest', () => ({
  fetchManifest: vi.fn(),
  fetchTop5: vi.fn(),
  fetchTop24h: vi.fn(),
  fetchTrack: vi.fn(),
  artifactUrl: vi.fn((m: Manifest, name: string) => `/${m.artifacts[name]?.path ?? ''}`),
  fetchArtifact: vi.fn(),
  fetchPasses: vi.fn(async () => []),
  fetchStatus: vi.fn(),
  fetchCuratedTargets: async () => [],
}));

// Mock tile-precache so refresh() doesn't fire real cross-origin tile
// fetches against carto/gibs CDNs during the test run. Without this mock
// the integration suite makes ~18 network requests per "newer manifest"
// scenario, which is slow + flaky + violates the test-isolation contract.
vi.mock('../src/tile-precache', async () => {
  const actual = await vi.importActual<typeof import('../src/tile-precache')>(
    '../src/tile-precache',
  );
  return {
    ...actual,
    precacheTilesForTargets: vi.fn(),
  };
});

// Mock the lazily-imported map module so tab-map tests don't pull real
// MapLibre into happy-dom. main.ts reaches it via `await import('./map')`,
// which vi.mock intercepts the same as a static import.
vi.mock('../src/map', () => ({
  renderMap: vi.fn(async () => {}),
  resizeMap: vi.fn(),
  focusLaunchOnMap: vi.fn(),
  clearLaunchOnMap: vi.fn(() => false),
  isLaunchShownOnMap: vi.fn(() => false),
  refreshMapForManifest: async () => {},
  applyDistanceThreshold: vi.fn(),
  dropLookupPin: vi.fn(),
  getSatelliteTopbarReadouts: vi.fn(() => []),
  applyFollowISS: vi.fn(),
}));

// Mock aurora module so refresh() doesn't fire real /api/kp fetches during
// test runs. Same isolation concern as tile-precache above.
vi.mock('../src/aurora', async () => {
  const actual = await vi.importActual<typeof import('../src/aurora')>('../src/aurora');
  return {
    ...actual,
    fetchKpData: vi.fn(() => Promise.resolve(null)),
    renderKpWidget: vi.fn(),
    initKpWidget: vi.fn(),
  };
});

// Inline minimal DOM that main.ts queries against. Mirrors the structure
// in frontend/index.html — only the IDs main.ts touches.
const DOM = `
  <header>
    <div id="iss-now"></div>
    <button id="tab-queue"></button>
    <button id="tab-upcoming"></button>
    <button id="tab-map"></button>
    <button id="tab-log">Log<span id="pending-sync-badge" hidden></span></button>
  </header>
  <div id="status-banner"></div>
  <div id="toast" hidden></div>
  <main id="view"><section><div id="cards"></div><div id="empty" hidden></div></section>
  <section><div id="upcoming-cards"></div><div id="upcoming-empty" hidden></div></section></main>
`;

function buildManifest(over: Partial<Manifest> = {}): Manifest {
  return {
    version: '20260504T120000Z',
    generated_at: new Date().toISOString(),
    tle_epoch: '2026-05-04T00:00:00Z',
    cloud_composite_hour: '2026-05-04T11:00:00Z',
    target_data_version: 'v1',
    build_version: '2.0.0.0',
    freshness: { tle_hours: 12, cloud_hours: 0, ok: true },
    artifacts: {
      top5: { path: 'v/X/top5.json', sha256: 'a'.repeat(64), bytes: 100 },
      top_24h: { path: 'v/X/top_24h.json', sha256: 'b'.repeat(64), bytes: 100 },
      track: { path: 'v/X/track.json', sha256: 'c'.repeat(64), bytes: 100 },
    },
    ...over,
  };
}

function buildPass(over: Partial<PassEntry> = {}): PassEntry {
  return {
    target_id: 'tokyo-night',
    target_name: 'Tokyo at night',
    target_regime: 'night',
    target_priority: 5,
    target_lat: 35.68,
    target_lon: 139.69,
    closest_approach: new Date(Date.now() + 30 * 60_000).toISOString(),
    nadir_distance_km: 200,
    pass_regime: 'night',
    obstruction_class: 'clear',
    p_unobstructed: 0.85,
    cloud_fraction: 15,
    cloud_source: 'gibs',
    score: 0.78,
    score_components: {
      p_unobstructed: 0.85, regime_fit: 1, nadir_proximity: 0.75,
      priority_weight: 1, tle_freshness: 1,
    },
    iss_at_closest: { lat: 35.7, lon: 139.7, alt_km: 410 },
    ...over,
  };
}

function buildTrack(): Track {
  return {
    iss_polynomial: {
      start: new Date().toISOString(),
      duration_seconds: 7200,
      lat_coeffs: [0, 0, 0, 0, 0.01, 0],
      lon_coeffs: [0, 0, 0, 0, 0.04, 0],
      polynomial_order: 5,
    },
    tle_epoch: '2026-05-04T00:00:00Z',
    tle_age_hours: 12,
    tle_freshness_factor: 1,
  };
}

const liveIntervals = new Set<ReturnType<typeof window.setInterval>>();
let restoreIntervalSpy: (() => void) | undefined;

beforeEach(async () => {
  session.account = null;
  session.useActual = false;
  document.body.innerHTML = DOM;
  localStorage.clear();
  sessionStorage.clear();
  vi.resetModules();    // clears module-level state in main.ts (refreshInFlight, currentManifest, etc.)
  vi.resetAllMocks();
  const mapModule = await import('../src/map');
  vi.mocked(mapModule.getSatelliteTopbarReadouts).mockReturnValue([]);
  const realSetInterval = window.setInterval.bind(window) as (...args: Parameters<typeof window.setInterval>) => ReturnType<typeof window.setInterval>;
  const intervalSpy = vi.spyOn(window, 'setInterval').mockImplementation((...args) => {
    const id = realSetInterval(...args);
    liveIntervals.add(id);
    return id;
  });
  restoreIntervalSpy = () => intervalSpy.mockRestore();
  installAdapterTransport(vi.fn(async () => new Response('{"targets":[],"entries":[]}')));
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

afterEach(() => {
  for (const stop of profileStops) stop();
  profileStops.clear();
  for (const stop of schedulerStops) stop();
  schedulerStops.clear();
  for (const id of liveIntervals) window.clearInterval(id);
  liveIntervals.clear();
  restoreIntervalSpy?.();
  // Test-body finally blocks may never resume after an awaited operation
  // times out. Restore Date.now and every other spy before the next test's
  // resetAllMocks can turn a leaked clock implementation into undefined.
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

describe('main.ts: boot order', () => {
  it.each([
    { mode: 'limited', enabled: false },
    { mode: 'browser', enabled: true },
  ])('applies satellite picker availability before the first manifest on a $mode host', async ({ enabled }) => {
    const dock = document.createElement('section');
    dock.id = 'map-pane';
    dock.innerHTML = '<button id="toggle-satellite-picker"></button><div id="satellite-picker-panel" hidden></div>' +
      '<button id="toggle-multi-orbit"></button>';
    document.body.append(dock);
    localStorage.setItem('opd-map-chrome', 'shown');
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));
    const { init } = await import('../src/main');
    const { createBrowserHost } = await import('../src/host/browser');
    const { installHost } = await import('../src/host/facade');
    const browser = createBrowserHost(dispatchAdapterTransport);
    installHost(enabled ? browser : { ...browser, capabilities: new Set(['tiles.v1']) });
    try {
      void init();
      expect(!!document.getElementById('toggle-satellite-picker')).toBe(enabled);
      expect(!!document.getElementById('satellite-picker-panel')).toBe(enabled);
      expect(document.getElementById('toggle-multi-orbit')).not.toBeNull();
    } finally {
      installHost(browser);
    }
  });

  it('renders snapshot synchronously before the first fetch resolves', async () => {
    // Seed snapshot with one pass.
    const seedManifest = buildManifest({ version: '20260504T100000Z' });
    const seedPass = buildPass({ target_id: 'seed-pass', target_name: 'From snapshot' });
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: seedManifest,
      top5: [seedPass],
      top_24h: [],
      track: buildTrack(),
      status: null,
      savedAt: Date.now(),
    }));

    // Stub fetchManifest to never resolve — refresh() will hang forever.
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));

    const { init } = await import('../src/main');
    void init();
    // Microtask flush so bootFromSnapshot's synchronous renderQueue runs
    await Promise.resolve();
    await Promise.resolve();

    const cards = document.querySelectorAll('#cards .card');
    expect(cards.length).toBe(1);
    expect(cards[0]?.querySelector('.card-name')?.textContent).toBe('From snapshot');
    expect(document.getElementById('status-banner')?.textContent).toContain('Last updated');
  });

  it('paints the ISS readout before the first Queue press without advancing camera follow', async () => {
    document.getElementById('view')!.className = 'view-map';
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest({ version: '20260504T130000Z' }));
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([buildPass()]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
    const mapModule = await import('../src/map');
    const { init, refresh, bootFromSnapshot, rerenderCountdowns, stopCountdown } = await import('../src/main');
    await init();
    stopCountdown();

    const readout = document.getElementById('iss-now')!;
    expect(readout.querySelector('.iss-label')?.textContent).toBe('ISS');
    expect(readout.textContent).toContain('°');
    expect(mapModule.applyFollowISS).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mapModule.renderMap).toHaveBeenCalledTimes(1));
    readout.replaceChildren();
    expect(bootFromSnapshot()).toBe(true);
    expect(readout.querySelector('.iss-label')?.textContent).toBe('ISS');
    readout.replaceChildren();
    await refresh();
    expect(readout.querySelector('.iss-label')?.textContent).toBe('ISS');
    expect(mapModule.applyFollowISS).not.toHaveBeenCalled();
    rerenderCountdowns();
    expect(mapModule.applyFollowISS).toHaveBeenCalledTimes(1);
  });

  it('falls back to bannerLoading when no snapshot exists', async () => {
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));
    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    expect(document.getElementById('status-banner')?.textContent).toContain('Loading');
  });

  it('discards a snapshot whose nested fields throw inside boot', async () => {
    // Snapshot passes shape validation (manifest+track are objects) but
    // manifest.freshness is undefined — bootFromSnapshot would throw at
    // bannerFromManifest(snap.manifest.generated_at, snap.manifest.freshness.ok, ...).
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: { version: 'x', generated_at: 'invalid', /* freshness MISSING */ artifacts: {} },
      top5: [],
      top_24h: [],
      track: {},
      status: null,
      savedAt: Date.now(),
    }));
    // Drive the network to fail fast so init() returns instead of awaiting
    // a refresh that never resolves. We're testing recovery, not the
    // post-recovery refresh path.
    vi.mocked(manifestModule.fetchManifest).mockRejectedValue(new Error('test'));

    const { init } = await import('../src/main');
    await init();

    // Snapshot was discarded, banner shows the bannerError fallback (no
    // snapshot + offline path).
    expect(localStorage.getItem('opd-snapshot')).toBeNull();
    const bannerText = document.getElementById('status-banner')?.textContent ?? '';
    // Either the bannerError or the bannerLoading — both prove the
    // recovery succeeded (no throw escaped init).
    expect(
      bannerText.includes('Failed to load') ||
      bannerText.includes('Loading') ||
      bannerText.includes('no cached data'),
    ).toBe(true);
  });
});

describe('main.ts: transactional refresh', () => {
  it('does NOT overwrite snapshot when one artifact fetch fails', async () => {
    const seedManifest = buildManifest({ version: '20260504T100000Z' });
    const priorSnapshot = JSON.stringify({
      manifest: seedManifest,
      top5: [buildPass({ target_id: 'old-pass' })],
      top_24h: [],
      track: buildTrack(),
      status: null,
      savedAt: Date.now() - 60_000,
    });
    localStorage.setItem('opd-snapshot', priorSnapshot);

    // Newer manifest, but track fetch rejects — refresh should leave the
    // prior snapshot untouched.
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(
      buildManifest({ version: '20260504T120000Z' }),
    );
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([buildPass()]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockRejectedValue(new Error('500'));

    const { refresh } = await import('../src/main');
    await refresh();

    // Snapshot is unchanged — the partial-fail rolled back transactionally
    expect(localStorage.getItem('opd-snapshot')).toBe(priorSnapshot);
  });

  it('persists a NEW snapshot when all artifacts resolve', async () => {
    const newManifest = buildManifest({ version: '20260504T130000Z' });
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(newManifest);
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([buildPass()]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());

    const { refresh } = await import('../src/main');
    await refresh();

    const written = JSON.parse(localStorage.getItem('opd-snapshot')!);
    expect(written.manifest.version).toBe('20260504T130000Z');
    expect(written.top5).toHaveLength(1);
  });
});

describe('main.ts: !isOnline guard', () => {
  it('skips fetchManifest entirely when navigator.onLine is false', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const { refresh } = await import('../src/main');
    await refresh();
    expect(manifestModule.fetchManifest).not.toHaveBeenCalled();
  });

  it('falls back to bannerError when offline AND no snapshot', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const { refresh } = await import('../src/main');
    await refresh();
    expect(document.getElementById('status-banner')?.textContent).toContain('no cached data');
  });
});

describe('main.ts: renderOfflineBanner branches', () => {
  it('renders the offline-age banner when a fresh snapshot exists', async () => {
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: buildManifest(),
      top5: [],
      top_24h: [],
      track: buildTrack(),
      status: null,
      savedAt: Date.now() - 30 * 60_000, // 30 min ago
    }));
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });

    const { refresh } = await import('../src/main');
    await refresh();

    const banner = document.getElementById('status-banner');
    expect(banner?.textContent).toContain('LOS');
    expect(banner?.textContent).toContain('30 min');
  });

  it('appends TLE-overlay when tle_age_hours > 48 in the snapshot', async () => {
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: buildManifest(),
      top5: [],
      top_24h: [],
      track: { ...buildTrack(), tle_age_hours: 72 },
      status: null,
      savedAt: Date.now() - 60_000,
    }));
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });

    const { refresh } = await import('../src/main');
    await refresh();

    const banner = document.getElementById('status-banner');
    expect(banner?.textContent).toContain('TLE 72h old');
    expect(banner?.className).toContain('banner-orange');
  });
});

describe('main.ts: stale-TLE banner survives the countdown tick', () => {
  async function refreshWithTleAge(tleAgeHours: number, version: string): Promise<void> {
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest({ version }));
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue({ ...buildTrack(), tle_age_hours: tleAgeHours });
    const aurora = await import('../src/aurora');
    vi.mocked(aurora.fetchKpData).mockResolvedValue(null);
    const { refresh } = await import('../src/main');
    await refresh();
  }

  it('keeps the TLE suffix on the next 1Hz tick while the TLE is still stale', async () => {
    await refreshWithTleAge(72, '20260504T120000Z');
    const banner = document.getElementById('status-banner')!;
    const painted = banner.textContent ?? '';
    expect(painted).toContain('Last updated');
    expect(painted).toContain('TLE 72h old');
    expect(banner.className).toContain('banner-orange');

    const { rerenderCountdowns } = await import('../src/main');
    rerenderCountdowns();
    const afterTick = banner.textContent ?? '';
    expect(afterTick).toContain('Last updated');
    expect(afterTick).toContain('TLE 72h old');
    expect(banner.className).toContain('banner-orange');
    expect(afterTick.match(/TLE \d+h old/g)).toEqual(['TLE 72h old']);

    rerenderCountdowns();
    expect(banner.textContent).toBe(afterTick);
  });

  it('does not add a TLE suffix on the tick when the TLE is fresh', async () => {
    await refreshWithTleAge(12, '20260504T120000Z');
    const banner = document.getElementById('status-banner')!;
    expect(banner.textContent).not.toContain('TLE');

    const { rerenderCountdowns } = await import('../src/main');
    rerenderCountdowns();
    expect(banner.textContent).not.toContain('TLE');
    expect(banner.textContent).toContain('Last updated');
  });

  it('drops the TLE suffix on the tick once a fresh TLE arrives', async () => {
    await refreshWithTleAge(72, '20260504T120000Z');
    const banner = document.getElementById('status-banner')!;
    expect(banner.textContent).toContain('TLE 72h old');

    await refreshWithTleAge(12, '20260504T130000Z');
    expect(banner.textContent).not.toContain('TLE');

    const { rerenderCountdowns } = await import('../src/main');
    rerenderCountdowns();
    expect(banner.textContent).not.toContain('TLE');
    expect(banner.textContent).toContain('Last updated');
  });
});

describe('main.ts: past-pass filter on Queue + Upcoming render', () => {
  // Chris reported (2026-05-10): generator publishes top5 as the next-90-min
  // slice from the manifest tick time; by the time the user looks 30-60 min
  // later, several picks may already be past. Old behavior rendered them as
  // "Past" cards. New behavior filters past at render + falls back to the
  // empty-state placeholder.
  it('hides Queue cards whose closest_approach is in the past', async () => {
    const now = Date.now();
    const past = new Date(now - 5 * 60_000).toISOString(); // 5 min ago
    const future = new Date(now + 25 * 60_000).toISOString(); // 25 min from now
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: buildManifest(),
      top5: [
        buildPass({ target_id: 'past-1', closest_approach: past }),
        buildPass({ target_id: 'past-2', closest_approach: past }),
        buildPass({ target_id: 'future-1', closest_approach: future }),
      ],
      top_24h: [],
      track: buildTrack(),
      status: null,
      savedAt: now,
    }));
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));

    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    await Promise.resolve();

    const cards = document.querySelectorAll('#cards .card');
    expect(cards.length).toBe(1);
    const ids = Array.from(cards).map((c) => (c as HTMLElement).dataset.targetId);
    expect(ids).toEqual(['future-1']);
  });

  it('shows the empty state when ALL queue picks are past', async () => {
    const now = Date.now();
    const past = new Date(now - 10 * 60_000).toISOString();
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: buildManifest(),
      top5: [
        buildPass({ target_id: 'past-1', closest_approach: past }),
        buildPass({ target_id: 'past-2', closest_approach: past }),
      ],
      top_24h: [],
      track: buildTrack(),
      status: null,
      savedAt: now,
    }));
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));

    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelectorAll('#cards .card').length).toBe(0);
    expect(document.getElementById('empty')?.hidden).toBe(false);
  });

  it('also hides past entries from Upcoming (defense-in-depth for very stale manifests)', async () => {
    const now = Date.now();
    const past = new Date(now - 60_000).toISOString();
    const future = new Date(now + 6 * 3600_000).toISOString(); // 6h out
    localStorage.setItem('opd-snapshot', JSON.stringify({
      manifest: buildManifest(),
      top5: [],
      top_24h: [
        buildPass({ target_id: 'past-upcoming', closest_approach: past }),
        buildPass({ target_id: 'future-upcoming', closest_approach: future }),
      ],
      track: buildTrack(),
      status: null,
      savedAt: now,
    }));
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));

    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    await Promise.resolve();

    const upcomingCards = document.querySelectorAll('#upcoming-cards .card');
    expect(upcomingCards.length).toBe(1);
    expect((upcomingCards[0] as HTMLElement).dataset.targetId).toBe('future-upcoming');
  });
});

// v3 — Hide-from-card flow (Anil 2026-05-26). Component A of the v3
// operator-ergonomics batch. Tested through the exposed `handleHideAction`
// + `onCardAction` since the click handler in main.ts mutates module state
// (currentProfile via loadOrCreateProfileFromURL during init()).
describe('main.ts: hide-from-card (v3)', () => {
  // Init() boots from URL, so we seed window.location.search via
  // history.replaceState. Default-profile path keeps the test surface
  // minimal — same code path the operator hits on a fresh `?u=anil` open.
  beforeEach(() => {
    history.replaceState(null, '', '/?u=anil');
    vi.mocked(profileApi.deleteProfileTarget).mockResolvedValue({ ok: true, data: { removed: true, count: 0 } });
    // Drive refresh to fail fast so init() returns instead of awaiting
    // a real network call — we just need init() to set currentProfile.
    vi.mocked(manifestModule.fetchManifest).mockRejectedValue(new Error('test'));
  });

  it('handleHideAction adds the target_id to removedCuratedIds', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    const pass = buildPass({ target_id: 'aurora-scandinavia', target_name: 'Aurora — Scandinavia' });
    handleHideAction(pass);
    const profileRaw = localStorage.getItem('opd-profile-anil');
    const profile = JSON.parse(profileRaw!);
    expect(profile.removedCuratedIds).toContain('aurora-scandinavia');
  });

  it('handleHideAction sends the hide list to the profile API', async () => {
    const put = vi.spyOn(profileApi, 'putRemovedCuratedIds').mockResolvedValue({ ok: true, data: { count: 1 } });
    const { init, handleHideAction } = await import('../src/main');
    await init();
    await handleHideAction(buildPass({ target_id: 'aurora-scandinavia', target_name: 'Aurora — Scandinavia' }));
    expect(put).toHaveBeenCalledWith('anil', ['aurora-scandinavia'], expect.any(String));
  });

  it('handleHideAction removes the matching card from the DOM immediately', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    // Mount a card by target_id matching what we're about to hide.
    const cardsHost = document.getElementById('cards')!;
    const card = document.createElement('article');
    card.className = 'card';
    card.dataset.targetId = 'etna-volcano';
    card.dataset.passTime = '2026-05-26T12:00:00Z';
    cardsHost.appendChild(card);
    handleHideAction(buildPass({ target_id: 'etna-volcano', target_name: 'Etna' }));
    expect(document.querySelector('.card[data-target-id="etna-volcano"]')).toBeNull();
  });

  it('shows #empty as soon as hide removes the last queue card', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    const cardsHost = document.getElementById('cards')!;
    const empty = document.getElementById('empty')!;
    const mount = (id: string) => {
      const card = document.createElement('article');
      card.className = 'card';
      card.dataset.targetId = id;
      cardsHost.appendChild(card);
    };
    mount('tokyo-night');
    mount('etna-volcano');
    empty.hidden = true;

    const hidingOne = handleHideAction(buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' }));
    expect(cardsHost.children).toHaveLength(1);
    expect(empty.hidden).toBe(true);
    await hidingOne;

    const hidingLast = handleHideAction(buildPass({ target_id: 'etna-volcano', target_name: 'Etna' }));
    expect(cardsHost.children).toHaveLength(0);
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('No passes in the next 90 minutes');
    await hidingLast;
  });

  it('handleHideAction removes the same id from BOTH Queue and Upcoming containers', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    for (const containerId of ['cards', 'upcoming-cards']) {
      const host = document.getElementById(containerId)!;
      const card = document.createElement('article');
      card.className = 'card';
      card.dataset.targetId = 'patagonia-glaciers';
      host.appendChild(card);
    }
    handleHideAction(buildPass({ target_id: 'patagonia-glaciers', target_name: 'Patagonia' }));
    expect(document.querySelectorAll('.card[data-target-id="patagonia-glaciers"]').length).toBe(0);
  });

  it('handleHideAction fires the "Hidden ..." toast with the target name', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    handleHideAction(buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' }));
    const toast = document.getElementById('toast')!;
    expect(toast.hidden).toBe(false);
    expect(toast.textContent).toContain('Tokyo at night');
    expect(toast.textContent).toContain('Hidden');
    expect(toast.textContent).toContain('Profile tab');
  });

  // v3.2 — personal-target Hide flow now DELETES the target from
  // profile.additions instead of being a defensive no-op. Restorable via
  // the Profile-tab CRUD form ("re-add"). This matches the per-row
  // Delete already shown on the Profile tab — Hide-from-card is the
  // queue-side shortcut to the same op.
  it('handleHideAction on a personal-target removes it from additions (v3.2)', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const profileModule = await import('../src/profile');
    await init();
    // Seed a personal target on the active profile so handleHideAction
    // has something to delete.
    const raw = profileModule.loadProfile('anil')!;
    const seeded = profileModule.addPersonalTarget(raw, {
      id: 'personal:anil:abc',
      name: 'My personal',
      lat: 0,
      lon: 0,
      priority: 3,
      createdAt: '2026-05-26T00:00:00Z',
    });
    profileModule.saveProfile(seeded);
    await handleHideAction(buildPass({
      target_id: 'personal:anil:abc',
      target_name: 'My personal',
    }));
    const profile = JSON.parse(localStorage.getItem('opd-profile-anil')!);
    // Target gone from additions.
    expect(profile.additions.find((t: { id: string }) => t.id === 'personal:anil:abc')).toBeUndefined();
    // And NOT added to removedCuratedIds — that's a curated-only list.
    expect(profile.removedCuratedIds).toEqual([]);
    expect(profileApi.deleteProfileTarget).toHaveBeenCalledWith('anil', 'personal:anil:abc');
  });

  it('handleHideAction on a personal-target fires the "Removed personal target" toast (v3.2)', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const profileModule = await import('../src/profile');
    await init();
    const raw = profileModule.loadProfile('anil')!;
    const seeded = profileModule.addPersonalTarget(raw, {
      id: 'personal:anil:xyz',
      name: 'Backyard observatory',
      lat: 10,
      lon: 20,
      priority: 3,
      createdAt: '2026-05-26T00:00:00Z',
    });
    profileModule.saveProfile(seeded);
    await handleHideAction(buildPass({
      target_id: 'personal:anil:xyz',
      target_name: 'Backyard observatory',
    }));
    const toast = document.getElementById('toast')!;
    expect(toast.hidden).toBe(false);
    expect(toast.textContent).toContain('Removed personal target');
    expect(toast.textContent).toContain('Backyard observatory');
    expect(toast.textContent).toContain('re-add in Profile tab');
  });

  it('handleHideAction on a personal-target removes the card from DOM immediately (v3.2)', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const profileModule = await import('../src/profile');
    await init();
    const raw = profileModule.loadProfile('anil')!;
    const seeded = profileModule.addPersonalTarget(raw, {
      id: 'personal:anil:dom',
      name: 'DOM test target',
      lat: 0,
      lon: 0,
      priority: 3,
      createdAt: '2026-05-26T00:00:00Z',
    });
    profileModule.saveProfile(seeded);
    const cardsHost = document.getElementById('cards')!;
    const card = document.createElement('article');
    card.className = 'card';
    card.dataset.targetId = 'personal:anil:dom';
    cardsHost.appendChild(card);
    const hiding = handleHideAction(buildPass({
      target_id: 'personal:anil:dom',
      target_name: 'DOM test target',
    }));
    expect(document.querySelector('.card[data-target-id="personal:anil:dom"]')).toBeNull();
    await hiding;
  });

  it('personal Hide blocks hydration while pending and restores only its target after server failure', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const p = await import('../src/profile');
    const { hydratePersonalTargets } = await import('../src/profile-crud');
    await init();
    const removed = { id: 'personal:anil:restore', name: 'Restore me', lat: 1, lon: 2, priority: 3, createdAt: '2026-05-26T00:00:00Z' };
    const other = { ...removed, id: 'personal:anil:other', name: 'Keep updated' };
    p.saveProfile({ ...p.loadProfile('anil')!, additions: [removed, other] });
    let failDelete!: (value: Awaited<ReturnType<typeof profileApi.deleteProfileTarget>>) => void;
    vi.mocked(profileApi.deleteProfileTarget).mockReturnValue(new Promise((r) => { failDelete = r; }));
    const hiding = handleHideAction(buildPass({ target_id: removed.id, target_name: removed.name }));
    expect(p.loadProfile('anil')!.additions).toEqual([other]);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ targets: [removed, other] })));
    installAdapterTransport(fetchMock);
    await hydratePersonalTargets('anil');
    expect(fetchMock).not.toHaveBeenCalled();
    const later = { ...other, id: 'personal:anil:later', name: 'Added while waiting' };
    p.saveProfile({ ...p.loadProfile('anil')!, additions: [{ ...other, name: 'Edited meanwhile' }, later], distanceThresholdKm: 800 });
    failDelete({ ok: false, reason: 'network' });
    await hiding;
    const after = p.loadProfile('anil')!;
    expect(after.additions).toEqual([removed, { ...other, name: 'Edited meanwhile' }, later]);
    expect(after.distanceThresholdKm).toBe(800);
    expect(document.getElementById('toast')?.textContent).toContain('Could not confirm deletion');
    expect(document.getElementById('toast')?.textContent).toContain('Target restored on this device');
  });

  it('confirmed personal Hide removes a cross-tab resurrection while preserving unrelated changes', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const p = await import('../src/profile');
    await init();
    const removed = { id: 'personal:anil:cross-tab', name: 'Delete me', lat: 1, lon: 2, priority: 3, createdAt: '2026-05-26T00:00:00Z' };
    p.saveProfile({ ...p.loadProfile('anil')!, additions: [removed] });
    let finish!: (value: Awaited<ReturnType<typeof profileApi.deleteProfileTarget>>) => void;
    vi.mocked(profileApi.deleteProfileTarget).mockReturnValue(new Promise((r) => { finish = r; }));
    const hiding = handleHideAction(buildPass({ target_id: removed.id, target_name: removed.name }));
    const other = { ...removed, id: 'personal:anil:keep-new', name: 'New other-tab target' };
    p.saveProfile({ ...p.loadProfile('anil')!, additions: [removed, other], distanceThresholdKm: 850 });
    finish({ ok: true, data: { removed: true, count: 0 } });
    await hiding;
    expect(p.loadProfile('anil')!.additions).toEqual([other]);
    expect(p.loadProfile('anil')!.distanceThresholdKm).toBe(850);
  });

  it('handleHideAction is idempotent when the id is already hidden', async () => {
    const { init, handleHideAction } = await import('../src/main');
    await init();
    handleHideAction(buildPass({ target_id: 'aurora-scandinavia' }));
    handleHideAction(buildPass({ target_id: 'aurora-scandinavia' }));
    const profile = JSON.parse(localStorage.getItem('opd-profile-anil')!);
    const matches = profile.removedCuratedIds.filter(
      (id: string) => id === 'aurora-scandinavia',
    );
    expect(matches).toHaveLength(1);
  });

  it('keeps a hidden upcoming card hidden after a same-feed render and a reload', async () => {
    const hidden = buildPass({ target_id: 'aurora-scandinavia', target_name: 'Aurora Scandinavia' });
    const kept = buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' });
    seedSnapshot([hidden, kept], [hidden, kept]);

    const { init, handleHideAction, renderQueue } = await import('../src/main');
    await init();

    const upcomingIds = () => [...document.querySelectorAll('#upcoming-cards .card')].map(
      (el) => (el as HTMLElement).dataset.targetId,
    );
    expect(upcomingIds()).toContain('aurora-scandinavia');
    expect(upcomingIds()).toContain('tokyo-night');

    await handleHideAction(hidden);
    renderQueue();

    expect(upcomingIds()).not.toContain('aurora-scandinavia');
    expect(upcomingIds()).toContain('tokyo-night');
    expect([...document.querySelectorAll('#cards .card')].map((el) => (el as HTMLElement).dataset.targetId))
      .not.toContain('aurora-scandinavia');

    for (const id of liveIntervals) window.clearInterval(id);
    liveIntervals.clear();
    vi.resetModules();
    document.body.innerHTML = DOM;
    const reloaded = await import('../src/main');
    await reloaded.init();

    const afterReload = [...document.querySelectorAll('#upcoming-cards .card')].map(
      (el) => (el as HTMLElement).dataset.targetId,
    );
    expect(afterReload).not.toContain('aurora-scandinavia');
    expect(afterReload).toContain('tokyo-night');
    const profile = JSON.parse(localStorage.getItem('opd-profile-anil')!);
    expect(profile.removedCuratedIds).toContain('aurora-scandinavia');
  });
});

describe('main.ts: updatePendingSyncBadge', () => {
  it('hides the badge when the calib queue is empty', async () => {
    localStorage.removeItem('opd-calib-queue');
    const { updatePendingSyncBadge } = await import('../src/main');
    updatePendingSyncBadge();
    const el = document.getElementById('pending-sync-badge')!;
    expect(el.hidden).toBe(true);
    expect(el.textContent).toBe('');
  });

  it('shows the count and singular/plural title text', async () => {
    localStorage.setItem('opd-calib-queue', JSON.stringify([
      { target_id: 'a', pass_time: 'x', action: 'shoot' },
    ]));
    const { updatePendingSyncBadge } = await import('../src/main');
    updatePendingSyncBadge();
    let el = document.getElementById('pending-sync-badge')!;
    expect(el.hidden).toBe(false);
    expect(el.textContent).toBe('1');
    expect(el.title).toContain('1 calibration entry queued');

    localStorage.setItem('opd-calib-queue', JSON.stringify([
      { target_id: 'a', pass_time: 'x', action: 'shoot' },
      { target_id: 'b', pass_time: 'y', action: 'skip' },
      { target_id: 'c', pass_time: 'z', action: 'shoot' },
    ]));
    updatePendingSyncBadge();
    el = document.getElementById('pending-sync-badge')!;
    expect(el.textContent).toBe('3');
    expect(el.title).toContain('3 calibration entries queued');
  });
});

describe('main.ts: crew roster profile', () => {
  const kutryk = { name: 'kutryk', displayName: 'Josh Kutryk', isVerified: false };
  const karst = buildPass({
    target_id: 'personal:kutryk:slovenian-karst-and-divaca-region-caves-connection',
    target_name: 'Slovenian Karst and Divača region, CAVES connection',
  });
  beforeEach(() => {
    session.account = kutryk;
    history.replaceState(null, '', '/?u=kutryk');
    vi.mocked(manifestModule.fetchManifest).mockRejectedValue(new Error('test'));
  });

  it('keeps a roster site on its profile when its card is hidden', async () => {
    const { init, handleHideAction } = await import('../src/main');
    const { loadProfile } = await import('../src/profile');
    await init();
    await handleHideAction(karst);
    expect(document.getElementById('toast')?.textContent).toBe('Crew roster sites come with the app and stay on this profile.');
    expect(profileApi.deleteProfileTarget).not.toHaveBeenCalled();
    expect(loadProfile('kutryk')!.additions.map((site) => site.name)).toContain('Slovenian Karst and Divača region, CAVES connection');
  });

  it('hides a curated card on this device with no PUT', async () => {
    const put = vi.spyOn(profileApi, 'putRemovedCuratedIds');
    const { init, handleHideAction } = await import('../src/main');
    await init();
    await handleHideAction(buildPass({ target_id: 'aurora-scandinavia', target_name: 'Aurora — Scandinavia' }));
    expect(JSON.parse(localStorage.getItem('opd-profile-kutryk')!).removedCuratedIds).toEqual(['aurora-scandinavia']);
    expect(put).not.toHaveBeenCalled();
  });

  it('says a shoot and a rating stay on this device, with no pending-sync count', async () => {
    const { onCardAction } = await import('../src/main');
    await onCardAction('shoot', karst);
    expect(document.getElementById('toast')?.textContent).toBe('Shoot saved on this device only. Crew roster profiles do not sync.');
    await onCardAction('rate', karst, 4);
    expect(document.getElementById('toast')?.textContent).toBe('Rated 4★ on this device only. Crew roster profiles do not sync.');
    expect(JSON.parse(localStorage.getItem('opd-calib-queue:kutryk')!)).toHaveLength(2);
    expect(document.getElementById('pending-sync-badge')?.hidden).toBe(true);
  });
});

// DOM variant that includes the All/Mine filter toggles (mirrors the
// pane-header markup in index.html). Used by the target-filter tests below.
const DOM_WITH_FILTER = `
  <header>
    <div id="iss-now"></div>
    <button id="tab-queue"></button>
    <button id="tab-upcoming"></button>
    <button id="tab-map"></button>
    <button id="tab-log">Log<span id="pending-sync-badge" hidden></span></button>
  </header>
  <div id="status-banner"></div>
  <div id="toast" hidden></div>
  <main id="view">
    <section id="queue-pane">
      <div class="filter-toggle">
        <button id="filter-all-queue" class="filter-btn active" type="button" data-filter="all">All</button>
        <button id="filter-mine-queue" class="filter-btn" type="button" data-filter="mine">Mine</button>
        <button id="filter-launches-queue" class="filter-btn" type="button" data-filter="launches">Launches</button>
      </div>
      <div id="cards"></div><div id="empty" hidden></div>
    </section>
    <section id="upcoming-pane">
      <div class="filter-toggle">
        <button id="filter-all-upcoming" class="filter-btn active" data-filter="all"></button>
        <button id="filter-mine-upcoming" class="filter-btn" data-filter="mine"></button>
      </div>
      <div id="upcoming-cards"></div><div id="upcoming-empty" hidden></div>
    </section>
  </main>
`;

function seedSnapshot(top5: PassEntry[], top24h: PassEntry[] = []): void {
  localStorage.setItem('opd-snapshot', JSON.stringify({
    manifest: buildManifest(),
    top5,
    top_24h: top24h,
    track: buildTrack(),
    status: null,
    savedAt: Date.now(),
  }));
}

describe('main.ts: All/Mine target filter', () => {
  it('starts launches off, opens them from the map selector, and returns to All/Mine', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    document.getElementById('view')!.insertAdjacentHTML('beforeend', `
      <section id="map-pane">
        <div id="map"></div>
        <div class="map-toolbar"><div class="map-controls-filter">
          <button id="filter-all-map" class="filter-btn" data-filter="all">All</button>
          <button id="filter-mine-map" class="filter-btn" data-filter="mine">Mine</button>
          <button id="filter-launches-map" class="filter-btn">Launches</button>
        </div></div>
        <div class="map-control-dock"></div>
      </section>`);
    localStorage.setItem('opd-map-ascent-visible', '1');
    localStorage.setItem('opd-map-launch-brief-open', '1');
    localStorage.setItem('opd_target_filter_v1', 'mine');
    const { launchStore } = await import('../src/launch-store');
    const { getMapLaunchMode } = await import('../src/map-launch-mode');
    const { init, renderQueue } = await import('../src/main');
    const possible = launch({
      launch_window: { net: new Date(LAUNCH_NOW + 10 * 60_000).toISOString(), start: new Date(LAUNCH_NOW + 10 * 60_000).toISOString(), end: new Date(LAUNCH_NOW + 11 * 60_000).toISOString(), precision: 'Minute' },
      assessment: assessment(),
    });
    possible.assessment!.net.at = possible.launch_window.net;
    vi.spyOn(launchStore, 'getState').mockReturnValue({ artifact: launchArtifact([possible]), pointer: null, availability: 'ready' });
    vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    seedSnapshot([]);
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));
    void init();
    await Promise.resolve();
    await Promise.resolve();
    const panel = document.getElementById('map-launch-coverage')!;
    const button = document.getElementById('filter-launches-map')!;
    expect(panel.previousElementSibling?.className).toBe('map-control-dock');
    expect(panel.hidden).toBe(true);
    expect(getMapLaunchMode()).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    button.click();
    expect(getMapLaunchMode()).toBe(true);
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector<HTMLDetailsElement>('.map-launch-primary')?.open).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('filter-mine-map')?.getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('filter-mine-queue')?.getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('opd_target_filter_v1')).toBe('mine');
    renderQueue();
    expect(panel.hidden).toBe(false);
    document.getElementById('filter-mine-map')!.click();
    expect(panel.hidden).toBe(true);
    expect(getMapLaunchMode()).toBe(false);
    expect(document.getElementById('filter-mine-map')?.getAttribute('aria-pressed')).toBe('true');
    button.click();
    document.getElementById('filter-all-map')!.click();
    expect(panel.hidden).toBe(true);
    expect(localStorage.getItem('opd_target_filter_v1')).toBe('all');
    button.click();
    button.click();
    renderQueue();
    expect(panel.hidden).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('renderQueue shows both shared and personal passes under "all"', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    const mine = buildPass({ target_id: 'personal:josh:abc', target_name: 'Josh Farm' });
    const shared = buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' });
    seedSnapshot([mine, shared]);

    const { bootFromSnapshot } = await import('../src/main');
    bootFromSnapshot();  // sets state + renders once (filter defaults to 'all')

    const names = [...document.querySelectorAll('#cards .card-name')].map((n) => n.textContent);
    expect(names).toContain('Josh Farm');
    expect(names).toContain('Tokyo at night');
  });

  it('renderQueue shows only personal passes under "mine"', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    localStorage.setItem('opd_target_filter_v1', 'mine');
    const mine = buildPass({ target_id: 'personal:josh:abc', target_name: 'Josh Farm' });
    const shared = buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' });
    seedSnapshot([mine, shared]);

    const { bootFromSnapshot } = await import('../src/main');
    bootFromSnapshot();

    const names = [...document.querySelectorAll('#cards .card-name')].map((n) => n.textContent);
    expect(names).toContain('Josh Farm');
    expect(names).not.toContain('Tokyo at night');
  });

  it('shows the mine-specific empty message when no personal pass is in the queue window', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    localStorage.setItem('opd_target_filter_v1', 'mine');
    // Only a shared pass — under 'mine' the queue filters to empty.
    seedSnapshot([buildPass({ target_id: 'tokyo-night' })]);

    const { bootFromSnapshot } = await import('../src/main');
    bootFromSnapshot();

    const empty = document.getElementById('empty')!;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('None of your targets');
    expect(empty.textContent).toContain('Switch to All');
  });

  it('clicking the Mine toggle re-filters the queue and syncs both panes active state', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    const mine = buildPass({ target_id: 'personal:josh:abc', target_name: 'Josh Farm' });
    const shared = buildPass({ target_id: 'tokyo-night', target_name: 'Tokyo at night' });
    seedSnapshot([mine, shared]);
    // Hang the network so init() binds toggles then awaits without resolving.
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));

    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    await Promise.resolve();

    // Both panes start showing both passes.
    expect([...document.querySelectorAll('#cards .card-name')].map((n) => n.textContent))
      .toContain('Tokyo at night');

    document.getElementById('filter-mine-queue')!.click();

    const names = [...document.querySelectorAll('#cards .card-name')].map((n) => n.textContent);
    expect(names).toContain('Josh Farm');
    expect(names).not.toContain('Tokyo at night');
    // Active state syncs across BOTH panes' Mine buttons (global pref).
    expect(document.getElementById('filter-mine-queue')!.classList.contains('active')).toBe(true);
    expect(document.getElementById('filter-mine-upcoming')!.classList.contains('active')).toBe(true);
    expect(document.getElementById('filter-all-queue')!.classList.contains('active')).toBe(false);
  });

  it('keeps one queue filter among All, Mine, and Launches', async () => {
    document.body.innerHTML = DOM_WITH_FILTER;
    const { launchStore } = await import('../src/launch-store');
    vi.spyOn(launchStore, 'getState').mockReturnValue({
      artifact: launchArtifact([supported({ event_id: 'soon', name: 'Soon launch' })]),
      pointer: null,
      availability: 'ready',
    });
    vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    const mine = buildPass({
      target_id: 'personal:josh:abc',
      target_name: 'Josh Farm',
      closest_approach: new Date(LAUNCH_NOW + 30 * 60_000).toISOString(),
    });
    const shared = buildPass({
      target_id: 'tokyo-night',
      target_name: 'Tokyo at night',
      closest_approach: new Date(LAUNCH_NOW + 40 * 60_000).toISOString(),
    });
    seedSnapshot([mine, shared], [shared]);
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(new Promise(() => {}));
    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();
    await Promise.resolve();

    const names = () => [...document.querySelectorAll('#cards .card-name')].map((node) => node.textContent);
    const active = () => [...document.querySelectorAll('#queue-pane .filter-btn.active')].map((node) => node.id);
    const labels = [...document.querySelectorAll('#queue-pane .filter-btn')].map((node) => node.textContent);
    expect(labels).toEqual(['All', 'Mine', 'Launches']);
    await vi.waitFor(() => expect(names()).toEqual(expect.arrayContaining(['Josh Farm', 'Tokyo at night', 'Soon launch'])));
    expect(active()).toEqual(['filter-all-queue']);
    expect(document.querySelectorAll('#cards [data-launch="v2"]')).toHaveLength(1);

    document.getElementById('filter-launches-queue')!.click();
    expect(names()).toEqual(['Soon launch']);
    expect(document.querySelectorAll('#cards .card')).toHaveLength(1);
    expect(active()).toEqual(['filter-launches-queue']);
    expect(document.getElementById('filter-all-upcoming')!.classList.contains('active')).toBe(true);
    expect(localStorage.getItem('opd_target_filter_v1')).not.toBe('launches');
    expect([...document.querySelectorAll('#upcoming-cards .card-name')].map((node) => node.textContent)).toContain('Tokyo at night');

    document.getElementById('filter-mine-queue')!.click();
    expect(names()).toEqual(['Josh Farm']);
    expect(document.querySelectorAll('#cards [data-launch="v2"]')).toHaveLength(0);
    expect(active()).toEqual(['filter-mine-queue']);
    expect(document.getElementById('filter-mine-upcoming')!.classList.contains('active')).toBe(true);

    document.getElementById('filter-all-queue')!.click();
    expect(names()).toEqual(expect.arrayContaining(['Josh Farm', 'Tokyo at night', 'Soon launch']));
    expect(active()).toEqual(['filter-all-queue']);
    expect(active()).toHaveLength(1);
  });
});

describe('main.ts: common launch lane', () => {
  it('renders max two launches with three ground slots, no duplicate legacy, and keeps launches out of Mine', async () => {
    // Test the rendering boundary with a validated store snapshot. Cache
    // hashing/restoration has its own LaunchStore tests; invoking it here
    // interleaved async crypto/imports with earlier fire-and-forget init()
    // work after resetModules, which could strand this rendering test in CI.
    // Complete imports before freezing the clock; no awaits remain below.
    const { bootFromSnapshot, renderQueue } = await import('../src/main');
    const { launchStore } = await import('../src/launch-store');
    vi.spyOn(launchStore, 'getState').mockReturnValue({
      artifact: launchArtifact([
        supported({ event_id: 'b' }), supported({ event_id: 'a' }), supported({ event_id: 'c' }), launch({ event_id: 'map-only' }),
      ]), pointer: null, availability: 'ready',
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    try {
      const legacy = buildPass({ target_id: 'launch:old', launch: { name: 'Old launch', rocket_type: 'Rocket', geometry: 'ascent', site_name: 'Site', t0: new Date(LAUNCH_NOW + 600_000).toISOString(), net_window_seconds: 0 } });
      seedSnapshot([...Array.from({ length: 5 }, (_, i) => buildPass({ target_id: `ground-${i}` })), legacy], [legacy]);
      bootFromSnapshot();
      expect(document.querySelectorAll('#cards .card')).toHaveLength(5);
      expect(document.querySelectorAll('#cards [data-launch="v2"]')).toHaveLength(2);
      expect(document.querySelectorAll('[data-launch="legacy"]')).toHaveLength(0);
      expect(document.querySelectorAll('#upcoming-cards [data-launch="v2"]')).toHaveLength(3);
      localStorage.setItem('opd_target_filter_v1', 'mine'); renderQueue();
      expect(document.querySelectorAll('#cards .card')).toHaveLength(0);
      expect(document.getElementById('empty')!.hidden).toBe(false);
      expect(document.getElementById('empty')!.textContent).toContain('your targets');
      expect(document.querySelectorAll('#upcoming-cards .card')).toHaveLength(3);
      expect(document.getElementById('cards-launch-coverage')?.textContent).toContain('Coverage complete');
    } finally { clock.mockRestore(); }
  });
  it.each([true, false])('missing pointer preserves Earth Queue and bounds legacy Upcoming (known time: %s)', async (knownTime) => {
    const legacy = buildPass({ target_id: 'launch:old', launch: { name: 'Legacy', rocket_type: 'Rocket', geometry: 'ascent', site_name: 'Site', t0: knownTime ? new Date(Date.now() + 600_000).toISOString() : '', net_window_seconds: 0 } });
    seedSnapshot([buildPass(), legacy], [legacy]);
    const { launchStore } = await import('../src/launch-store');
    await launchStore.refresh(false);
    const { bootFromSnapshot } = await import('../src/main'); bootFromSnapshot();
    expect(document.querySelectorAll('#cards .card')).toHaveLength(1);
    expect(document.querySelector('#cards .card-score')).not.toBeNull();
    expect(document.querySelectorAll('#upcoming-cards [data-launch="legacy"]')).toHaveLength(knownTime ? 1 : 0);
    expect(document.getElementById('cards-launch-coverage')?.textContent).toContain('coverage unknown');
  });

  it('keeps Queue on the v2 launch when the catalog names a different shot', async () => {
    const { launchCatalog } = await import('../src/launch-catalog');
    const { launchStore } = await import('../src/launch-store');
    const { bootFromSnapshot } = await import('../src/main');
    const body = catalog([catalogItem({
      event_id: 'catalog-shot',
      name: 'Catalog Shot',
      tier: 'shot',
    })]);
    const text = JSON.stringify(body);
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const pointer = {
      schema_version: 2,
      revision: body.revision,
      generated_at: body.generated_at,
      valid_until: body.geometry_valid_until,
      path: `launch/catalog/v/${body.revision}.json`,
      sha256,
    };
    installAdapterTransport(vi.fn(async (input: RequestInfo | URL) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : new URL(input.url).pathname;
      const payload = path === '/launch/catalog/latest.json' ? JSON.stringify(pointer) : text;
      if (path !== '/launch/catalog/latest.json' && path !== `/${pointer.path}`) return new Response('missing', { status: 404 });
      return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    await launchCatalog.refresh(true);
    vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    vi.spyOn(launchStore, 'getState').mockReturnValue({
      artifact: launchArtifact([supported({ event_id: 'queue-ascent', name: 'Queue Ascent' })]),
      pointer: null,
      availability: 'ready',
    });
    expect(launchCatalog.read(LAUNCH_NOW)?.pins.map((pin) => pin.name)).toEqual(['Catalog Shot']);
    seedSnapshot([buildPass({ target_name: 'Ground pass' })]);
    bootFromSnapshot();
    const names = (root: string) => [...document.querySelectorAll(`${root} .card-name`)].map((node) => node.textContent);
    expect(names('#cards')).toContain('Queue Ascent');
    expect(names('#cards')).not.toContain('Catalog Shot');
    expect(document.querySelector('#cards [data-launch="tier"]')).toBeNull();
    expect(document.querySelector('#cards [data-launch="v2"]')?.textContent).toContain('Queue Ascent');
    expect(names('#upcoming-cards')).toContain('Catalog Shot');
    expect(names('#upcoming-cards')).not.toContain('Queue Ascent');
    expect(document.querySelector('#upcoming-cards [data-launch="tier"]')).not.toBeNull();
  });
});

describe('main.ts: map pane vs manifest race (iPad QA loop 2026-06-11)', () => {
  it('closes the modeled brief immediately, respects later reopening, and cancels pending focus when hidden', async () => {
    const mapModule = await import('../src/map');
    const { launchCatalog } = await import('../src/launch-catalog');
    const { setMapLaunchMode } = await import('../src/map-launch-mode');
    const { init, renderQueue } = await import('../src/main');
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest());
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
    await init();
    document.getElementById('view')!.insertAdjacentHTML('beforeend', '<section id="map-pane"><div id="map"></div></section>');
    document.getElementById('map')!.scrollIntoView = vi.fn();
    vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    vi.spyOn(launchCatalog, 'read').mockReturnValue(tiersAt(catalog([plannerItem(), plannerItem({ event_id: 'z-other' })]), LAUNCH_NOW));
    vi.mocked(mapModule.isLaunchShownOnMap).mockReturnValue(false);
    setMapLaunchMode(true);
    renderQueue();
    let release = (): void => {};
    vi.mocked(mapModule.renderMap).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    vi.mocked(mapModule.focusLaunchOnMap).mockImplementation(() => {
      vi.mocked(mapModule.isLaunchShownOnMap).mockReturnValue(true);
      return true;
    });
    const brief = document.getElementById('map-launch-coverage')!;
    const primary = brief.querySelector<HTMLDetailsElement>('.map-launch-primary')!;
    primary.open = true;
    const button = primary.querySelector<HTMLButtonElement>('.launch-brief-actions button')!;
    button.focus();
    button.click();
    expect(primary.open).toBe(false);
    expect(document.activeElement).toBe(primary.querySelector('summary'));
    await vi.waitFor(() => expect(mapModule.renderMap).toHaveBeenCalled());
    primary.open = true;
    const elsewhere = primary.querySelector<HTMLButtonElement>('.launch-name')!;
    elsewhere.focus();
    release();
    await vi.waitFor(() => expect(mapModule.focusLaunchOnMap).toHaveBeenCalledWith('vulcan'));
    expect(document.activeElement).toBe(elsewhere);
    expect(brief.querySelector<HTMLDetailsElement>('.map-launch-primary')?.open).toBe(true);
    renderQueue();
    const reopened = brief.querySelector<HTMLDetailsElement>('.map-launch-primary')!;
    reopened.open = true;
    const hide = reopened.querySelector<HTMLButtonElement>('.launch-brief-actions button')!;
    expect(hide.textContent).toBe('Hide modeled ascent');
    expect(hide.getAttribute('aria-pressed')).toBe('true');
    let releaseOther = (): void => {};
    const otherDraw = new Promise<void>((resolve) => { releaseOther = resolve; });
    vi.mocked(mapModule.renderMap).mockReturnValueOnce(otherDraw);
    brief.querySelector<HTMLButtonElement>('[data-event-id="z-other"] .launch-brief-actions button')!.click();
    await vi.waitFor(() => expect(mapModule.renderMap).toHaveBeenCalledTimes(2));
    vi.mocked(mapModule.clearLaunchOnMap).mockImplementationOnce(() => {
      vi.mocked(mapModule.isLaunchShownOnMap).mockReturnValue(false);
      return true;
    });
    const current = document.querySelector<HTMLDetailsElement>('#map-launch-coverage .map-launch-primary')!;
    current.open = true;
    const currentHide = current.querySelector<HTMLButtonElement>('.launch-brief-actions button')!;
    currentHide.focus();
    currentHide.click();
    expect(mapModule.clearLaunchOnMap).toHaveBeenCalledWith('vulcan');
    expect(mapModule.focusLaunchOnMap).toHaveBeenCalledTimes(1);
    expect(current.open).toBe(false);
    expect(currentHide.textContent).toBe('Show site and modeled ascent');
    expect(currentHide.getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(current.querySelector('summary'));
    releaseOther();
    await otherDraw;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(mapModule.focusLaunchOnMap).toHaveBeenCalledTimes(1);
  });
  it('opens the requested launch after the map finishes loading', async () => {
    const mapModule = await import('../src/map');
    const { launchStore } = await import('../src/launch-store');
    const { init, renderQueue } = await import('../src/main');
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest());
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
    await init();
    document.getElementById('view')!.insertAdjacentHTML('beforeend', '<section><div id="map"></div></section>');
    const possible = launch({
      launch_window: { net: new Date(LAUNCH_NOW + 10 * 60_000).toISOString(), start: new Date(LAUNCH_NOW + 10 * 60_000).toISOString(), end: new Date(LAUNCH_NOW + 11 * 60_000).toISOString(), precision: 'Minute' },
      assessment: assessment(),
    });
    possible.assessment!.net.at = possible.launch_window.net;
    vi.spyOn(launchStore, 'getState').mockReturnValue({ artifact: launchArtifact([possible]), pointer: null, availability: 'ready' });
    vi.spyOn(Date, 'now').mockReturnValue(LAUNCH_NOW);
    renderQueue();
    const box = document.getElementById('map-launch-coverage')!;
    expect(box.nextElementSibling?.id).toBe('map');
    const scroll = vi.fn();
    document.getElementById('map')!.scrollIntoView = scroll;
    vi.mocked(mapModule.focusLaunchOnMap).mockReturnValue(true);
    (box.querySelector('.launch-brief-actions button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mapModule.focusLaunchOnMap).toHaveBeenCalledWith('event-1'));
    expect(document.getElementById('view')?.className).toBe('view-map');
    expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
    vi.mocked(mapModule.resizeMap).mockClear();
    box.querySelector('details')!.dispatchEvent(new Event('toggle'));
    await vi.waitFor(() => expect(mapModule.resizeMap).toHaveBeenCalled());
  });
  it('renders the map when the manifest lands AFTER the Map tab was clicked', async () => {
    // Reproduces the live bug: on a slow uplink the operator clicks Map
    // before the first manifest resolves; loadMapPane used to early-return
    // and nothing ever rendered the pane — black map until a re-click.
    let resolveManifest: (m: Manifest) => void = () => {};
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(
      new Promise<Manifest>((res) => { resolveManifest = res; }),
    );
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([buildPass()]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());

    const mapModule = await import('../src/map');
    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();

    // Operator clicks Map while the manifest fetch is still in flight.
    (document.getElementById('tab-map') as HTMLElement).click();
    await Promise.resolve();
    expect(vi.mocked(mapModule.renderMap)).not.toHaveBeenCalled();
    expect(document.getElementById('view')?.className).toBe('view-map');

    // Manifest arrives → the pending Map pane must render without another click.
    resolveManifest(buildManifest({ version: '20260504T140000Z' }));
    await vi.waitFor(() => {
      expect(vi.mocked(mapModule.renderMap)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(mapModule.renderMap).mock.calls[0]?.[0]?.version).toBe('20260504T140000Z');

    // Exercise the next 1Hz tick explicitly instead of depending on CI timing.
    const { rerenderCountdowns } = await import('../src/main');
    expect(() => rerenderCountdowns()).not.toThrow();
    expect(mapModule.getSatelliteTopbarReadouts).toHaveBeenCalled();
    expect(mapModule.applyFollowISS).toHaveBeenCalled();
  });

  it('does NOT render the map if the operator navigated away before data arrived', async () => {
    let resolveManifest: (m: Manifest) => void = () => {};
    vi.mocked(manifestModule.fetchManifest).mockReturnValue(
      new Promise<Manifest>((res) => { resolveManifest = res; }),
    );
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());

    const mapModule = await import('../src/map');
    const { init } = await import('../src/main');
    void init();
    await Promise.resolve();

    (document.getElementById('tab-map') as HTMLElement).click();
    (document.getElementById('tab-queue') as HTMLElement).click(); // changed their mind
    resolveManifest(buildManifest());
    // Flush the refresh pipeline fully, then confirm no background render.
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(mapModule.renderMap)).not.toHaveBeenCalled();
  });
});

describe('main.ts: expired session banner holds through the countdown', () => {
  async function refreshStaleManifest(access: 'expired' | 'live' | 'down'): Promise<void> {
    const staleAt = new Date(Date.now() - 200 * 60_000).toISOString();
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest({
      version: '20260504T120000Z',
      generated_at: staleAt,
    }));
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([buildPass()]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
    const aurora = await import('../src/aurora');
    vi.mocked(aurora.fetchKpData).mockResolvedValue(null);
    installAdapterTransport(vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('/__opd_probe')) return new Response(null, { status: 204 });
      if (target.includes('/api/app')) {
        if (access === 'expired') return { type: 'opaqueredirect', status: 0, ok: false };
        if (access === 'down') throw new TypeError('Failed to fetch');
        return new Response('ok', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    const { refresh } = await import('../src/main');
    await refresh();
  }

  it('keeps the tap-to-sign-in banner after the countdown tick and an offline repaint', async () => {
    await refreshStaleManifest('expired');
    const banner = document.getElementById('status-banner')!;
    expect(banner.textContent).toContain('SIGN IN AGAIN');
    expect(banner.textContent).not.toContain('STALE');

    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    banner.click();
    expect(assign).toHaveBeenCalledWith('/api/app');
    assign.mockClear();

    const { rerenderCountdowns, renderOfflineBanner } = await import('../src/main');
    rerenderCountdowns();
    expect(banner.textContent).toBe('SIGN IN AGAIN — session expired, data frozen 3h 20m ago. Tap here.');
    banner.click();
    expect(assign).toHaveBeenCalledTimes(1);

    renderOfflineBanner();
    expect(banner.textContent).toBe('SIGN IN AGAIN — session expired, data frozen 3h 20m ago. Tap here.');
    banner.click();
    expect(assign).toHaveBeenCalledTimes(2);
  });

  it('replaces the sign-in banner when the access probe says the session is live', async () => {
    await refreshStaleManifest('expired');
    await refreshStaleManifest('live');
    const text = document.getElementById('status-banner')?.textContent ?? '';
    expect(text).toBe('STALE — last updated 3h 20m ago — values may be wrong');
  });

  it('replaces the sign-in banner when a young manifest arrives', async () => {
    await refreshStaleManifest('expired');
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest({
      version: '20260504T180000Z',
      generated_at: new Date().toISOString(),
    }));
    const { refresh } = await import('../src/main');
    await refresh();
    const text = document.getElementById('status-banner')?.textContent ?? '';
    expect(text).toContain('Last updated');
    expect(text).not.toContain('SIGN IN AGAIN');
  });

  it('does not claim an expired session when the access probe cannot connect', async () => {
    await refreshStaleManifest('down');
    const text = document.getElementById('status-banner')?.textContent ?? '';
    expect(text).toBe('STALE — last updated 3h 20m ago — values may be wrong');
  });

  it('keeps the sign-in banner when a later access probe fails', async () => {
    await refreshStaleManifest('expired');
    await refreshStaleManifest('down');
    expect(document.getElementById('status-banner')?.textContent).toBe(
      'SIGN IN AGAIN — session expired, data frozen 3h 20m ago. Tap here.',
    );
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    document.getElementById('status-banner')?.click();
    expect(assign).toHaveBeenCalledWith('/api/app');
  });
});

it('requires an uncached probe to confirm recovery even when the manifest is fresh', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const { doRefresh } = await import('../src/main');
  await doRefresh();
  online.mockReturnValue(true);
  vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest({ generated_at: new Date().toISOString() }));
  vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
  vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
  vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
  const aurora = await import('../src/aurora');
  vi.mocked(aurora.fetchKpData).mockResolvedValue(null);
  const probes: string[] = [];
  let reachable = false;
  installAdapterTransport(async (url: string) => {
    if (!url.startsWith('/__opd_probe?')) return new Response(null, { status: 404 });
    probes.push(url);
    if (!reachable) throw new TypeError('Connection lost');
    return new Response(null, { status: 204 });
  });

  await doRefresh();
  expect(document.getElementById('status-banner')?.textContent).toMatch(/offline/i);
  expect(probes).toHaveLength(1);

  reachable = true;
  await doRefresh();
  expect(document.getElementById('status-banner')?.textContent).toContain('Last updated');
  expect(probes).toHaveLength(2);

  await doRefresh();
  expect(probes).toHaveLength(2);
});

describe('main.ts: online roster link verification', () => {
  const viewer = { name: 'test-viewer', displayName: 'Fixture viewer' };
  const linkedPath = '/api/browser/profiles/josh/targets';
  const linkedId = 'personal:josh:fixture-ridge';
  const linkedRow = () => document.querySelector(`[data-target-id="${linkedId}"]`);
  const openProfile = () => document.getElementById('tab-profile')?.click();

  beforeEach(async () => {
    session.useActual = true;
    history.replaceState(null, '', '/?u=kutryk');
    document.querySelector('header')?.insertAdjacentHTML('beforeend', '<button id="tab-profile"></button>');
    document.getElementById('view')?.insertAdjacentHTML('beforeend', '<div id="profile-body"></div>');
    vi.mocked(manifestModule.fetchManifest).mockResolvedValue(buildManifest());
    vi.mocked(manifestModule.fetchTop5).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTop24h).mockResolvedValue([]);
    vi.mocked(manifestModule.fetchTrack).mockResolvedValue(buildTrack());
    vi.mocked((await import('../src/aurora')).fetchKpData).mockResolvedValue(null);
  });

  afterEach(() => history.replaceState(null, '', '/'));

  function stubRosterNetwork() {
    const network = {
      granted: true, connected: true, manifestStatus: 200, dropManifestBody: false, requests: [] as string[],
    };
    installAdapterTransport(async (url: string) => {
      network.requests.push(url);
      if (!network.connected) throw new TypeError('Failed to fetch');
      if (url === '/api/browser/session') {
        const profiles = network.granted ? [viewer, { name: 'josh', displayName: 'Fixture account' }] : [viewer];
        return Response.json({ ok: true, profile: viewer, profiles });
      }
      if (url === linkedPath) {
        return Response.json({ targets: [{
          id: linkedId, name: 'Fixture ridge', lat: 12.5, lon: 24.5, priority: 5,
          createdAt: '2026-11-16T12:00:00Z',
        }] });
      }
      if (url === '/manifest.json') {
        if (network.manifestStatus !== 200) return new Response(null, { status: network.manifestStatus });
        if (network.dropManifestBody) {
          const stream = new ReadableStream({ start: (controller) => controller.error(new TypeError('Failed to fetch')) });
          return new Response(stream, { headers: { 'Content-Type': 'application/json' } });
        }
        return Response.json(buildManifest());
      }
      return new Response(null, { status: 204 });
    });
    const sessions = () => network.requests.filter((url) => url === '/api/browser/session');
    const linkedGets = () => network.requests.filter((url) => url === linkedPath);
    const probes = () => network.requests.filter((url) => url.startsWith('/__opd_probe?'));
    return { network, sessions, linkedGets, probes };
  }

  it.each(['503', 'stalled artifact'])('clears revoked linked rows, rings and popup while the public feed has a %s', async (failure) => {
    const { network, sessions, linkedGets } = stubRosterNetwork();
    const manifest = await vi.importActual<typeof manifestModule>('../src/manifest');
    vi.mocked(manifestModule.fetchManifest).mockImplementation(manifest.fetchManifest);
    let releaseArtifact: (passes: PassEntry[]) => void = () => {};
    if (failure === '503') network.manifestStatus = 503;
    else vi.mocked(manifestModule.fetchTop5).mockReturnValue(new Promise((resolve) => { releaseArtifact = resolve; }));

    const { init, refresh, stopCountdown, stopPollScheduler } = await import('../src/main');
    const rings = await import('../src/map/features/targets');
    const { createClock } = await import('../src/map/map-core/clock');
    const { createMapCore } = await import('../src/map/map-core/core');
    const vendor = createVendorDouble({ layers: [rings.myTargetsLayer()] });
    const mapClock = createClock();
    const core = createMapCore(vendor, mapClock);
    rings.bindTargetsClock(mapClock);
    rings.targets.mount(core);
    rings.bindProfileChangedListener();
    rings.bindTargetInteractions(core);
    const linkedRing = () => {
      const source = vendor.sources.get('my-targets');
      if (source?.type === 'geojson' && typeof source.data !== 'string') {
        return source.data.features.find((feature) => feature.properties?.target_id === linkedId);
      }
    };

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const boot = init();
    try {
      await vi.waitFor(() => expect(linkedRing()).toBeDefined());
      openProfile();
      await vi.waitFor(() => expect(linkedRow()?.textContent).toContain('Fixture ridge'));
      if (failure === '503') await boot;
      else expect(manifestModule.fetchTop5).toHaveBeenCalledOnce();
      const ring = linkedRing();
      if (!ring) throw new Error('Missing linked target ring');
      const lngLat: [number, number] = [24.5, 12.5];
      vendor.queryAt = (_box, layers) => layers.includes('my-targets-layer') ? [ring] : [];
      vendor.fire('click', { point: core.project(lngLat), lngLat });
      const popup = vendor.popups.at(-1);
      expect(popup?.content.textContent).toContain('Fixture ridge');
      expect(sessions()).toHaveLength(1);

      network.granted = false;
      clock.mockReturnValue(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(linkedRow()).toBeNull());
      expect(linkedRing()).toBeUndefined();
      expect(popup?.removed).toBe(true);
      expect(sessions()).toHaveLength(2);
      expect(linkedGets()).toHaveLength(1);
      if (failure === 'stalled artifact') expect(manifestModule.fetchTop5).toHaveBeenCalledOnce();

      void refresh();
      void refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions()).toHaveLength(2);
    } finally {
      releaseArtifact([]);
      await boot;
      stopPollScheduler();
      stopCountdown();
      vi.useRealTimers();
    }
  });

  it('rechecks an open Profile on refresh and clears the linked row until a later grant', async () => {
    const { network, sessions, linkedGets } = stubRosterNetwork();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const { init, refresh } = await import('../src/main');
    await init();
    openProfile();
    await vi.waitFor(() => expect(linkedRow()?.textContent).toContain('Fixture ridge'));
    expect(sessions()).toHaveLength(1);
    expect(linkedGets()).toHaveLength(1);

    network.granted = false;
    clock.mockReturnValue(60_000);
    await refresh();
    await vi.waitFor(() => expect(sessions()).toHaveLength(2));
    await vi.waitFor(() => expect(linkedRow()).toBeNull());

    openProfile();
    await refresh();
    expect(sessions()).toHaveLength(2);
    expect(linkedGets()).toHaveLength(1);

    clock.mockReturnValue(120_000);
    await refresh();
    await vi.waitFor(() => expect(sessions()).toHaveLength(3));
    expect(linkedRow()).toBeNull();
    expect(linkedGets()).toHaveLength(1);

    network.granted = true;
    clock.mockReturnValue(180_000);
    await refresh();
    await vi.waitFor(() => expect(linkedRow()?.textContent).toContain('Fixture ridge'));
    expect(sessions()).toHaveLength(4);
    expect(linkedGets()).toHaveLength(2);

    const restoredRow = linkedRow();
    clock.mockReturnValue(240_000);
    await refresh();
    await vi.waitFor(() => expect(sessions()).toHaveLength(5));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(linkedRow()).toBe(restoredRow);
    expect(linkedGets()).toHaveLength(2);
  });

  it.each(['before headers', 'while reading the body'])('rechecks the cached session once after a cold-start transport failure %s', async (failure) => {
    const { network, sessions, linkedGets, probes } = stubRosterNetwork();
    const manifest = await vi.importActual<typeof manifestModule>('../src/manifest');
    vi.mocked(manifestModule.fetchManifest).mockImplementation(manifest.fetchManifest);
    sessionStorage.setItem('opd-account-session-v1', JSON.stringify(viewer));
    network.connected = failure !== 'before headers';
    network.dropManifestBody = failure === 'while reading the body';
    const { init, refresh } = await import('../src/main');
    await init();
    openProfile();
    await vi.waitFor(() => expect(document.querySelector('#profile-crud-section')).not.toBeNull());
    expect(document.getElementById('status-banner')?.textContent).toContain('Failed to fetch');
    expect(sessions()).toHaveLength(1);
    expect(linkedRow()).toBeNull();
    expect(linkedGets()).toHaveLength(0);

    network.connected = true;
    network.dropManifestBody = false;
    await Promise.all([refresh(), refresh()]);
    expect(probes()).toHaveLength(1);
    expect(document.getElementById('status-banner')?.textContent).toContain('Last updated');
    await vi.waitFor(() => expect(sessions()).toHaveLength(2));
    await vi.waitFor(() => expect(linkedGets()).toHaveLength(1));
    await vi.waitFor(() => expect(linkedRow()?.textContent).toContain('Fixture ridge'));
    openProfile();
    await refresh();
    expect(sessions()).toHaveLength(2);
    expect(linkedGets()).toHaveLength(1);
    expect(network.requests.findIndex((url) => url.startsWith('/__opd_probe?')))
      .toBeLessThan(network.requests.lastIndexOf('/api/browser/session'));
  });
});
