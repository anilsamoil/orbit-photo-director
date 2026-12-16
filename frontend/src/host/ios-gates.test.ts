import { installAdapterTransport } from '../../test/adapter-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { renderKpWidget } from '../aurora';
import { renderCard } from '../card';
import { LaunchCatalogStore } from '../launch-catalog';
import { LaunchStore } from '../launch-store';
import { buildTargetPopupContent, patchPopupWeather } from '../map/features/targets/popup';
import { initSunWidget } from '../sun';
import { resolveGibsGeoIRFrame } from '../tile-precache';
import type { PassEntry } from '../types';
import { renderWxColumn, _resetWxCacheForTest } from '../wx';
import { renderPassThumbnail } from '../pass-thumbnail';
import { buildCrudSection } from '../profile-crud';
import { geocode } from '../profile-geocode';
import { mergeLogEntries, openRateModal, permittedScoreProvenance, ratingPayload } from '../log';
import { pickTargetAtTap, targetPinProperties } from '../map/features/targets';
import { iosMapRequest, loadIosTile } from './catalogue';
import { SNAPSHOT_KEY, readSnapshot, saveSnapshot } from '../snapshot';
import {
  hostKind,
  iosTileRequest,
  layerById,
  layerForUrl,
  ingestPasses,
  presentPass,
  queueCandidates,
  restrictedCloudSource,
  iosQueuePasses,
  selectIosPool,
  showLaunchRows,
  showLightningSource,
  surfaceCredit,
} from './catalogue';

const NOW = Date.parse('2024-10-17T12:00:00Z');

function pass(overrides: Partial<PassEntry> = {}): PassEntry {
  return {
    target_id: 'tokyo-night',
    target_name: 'Tokyo at night',
    target_regime: 'night',
    target_priority: 5,
    target_lat: 35.68,
    target_lon: 139.69,
    closest_approach: '2024-10-17T12:23:00Z',
    nadir_distance_km: 100,
    pass_regime: 'night',
    obstruction_class: 'clear',
    p_unobstructed: 87,
    cloud_fraction: 13,
    cloud_source: 'gibs',
    score: 64,
    score_components: {
      p_unobstructed: 87,
      regime_fit: 100,
      nadir_proximity: 80,
      priority_weight: 100,
      tle_freshness: 1,
    },
    iss_at_closest: { lat: 35, lon: 140, alt_km: 410 },
    ...overrides,
  };
}

function setHost(kind: 'ios' | 'browser'): void {
  if (kind === 'browser') {
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    return;
  }
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = {
    getPlatform: () => 'ios',
  };
}

afterEach(() => {
  setHost('browser');
});

describe('iOS consumer gates', () => {
  it('hides LL2 rows, Blitzortung, and restricted cloud scores only on iOS', () => {
    setHost('browser');
    expect(hostKind()).toBe('browser');
    expect(showLaunchRows('browser')).toBe(true);
    expect(showLightningSource('blitzortung', 'browser')).toBe(true);
    expect(restrictedCloudSource('himawari-nict')).toBe(true);
    const browserCard = renderCard(pass({
      lightning_potential: 0.4,
      lightning_source: 'blitzortung',
      flash_rate_per_min: 2,
      cloud_source: 'meteosat-ir108',
      cloud_fraction: 30,
    }), NOW, false, () => undefined);
    expect(browserCard.textContent).toContain('observed lightning flashes');
    expect(browserCard.textContent).toContain('P(unobstructed)');
    expect(browserCard.textContent).not.toContain('cloud withheld');

    setHost('ios');
    expect(showLaunchRows(hostKind())).toBe(false);
    expect(showLightningSource('blitzortung', hostKind())).toBe(false);
    expect(showLightningSource('glm', hostKind())).toBe(true);
    const iosCard = renderCard(pass({
      lightning_potential: 0.4,
      lightning_source: 'blitzortung',
      flash_rate_per_min: 2,
      cloud_source: 'himawari-nict',
      cloud_fraction: 20,
    }), NOW, false, () => undefined);
    expect(iosCard.textContent).not.toContain('lightning');
    expect(iosCard.textContent).toContain('cloud withheld');
    expect(iosCard.textContent).toContain('score withheld');
    expect(iosCard.textContent).not.toContain('P(unobstructed)');

    const popup = buildTargetPopupContent({
      target_name: 'Tokyo',
      has_pass: true,
      score: 64,
      cloud_fraction: 20,
      cloud_source: 'meteosat-ir108',
    }, NOW);
    expect(popup.textContent).toContain('Cloud: withheld');
    expect(popup.textContent).not.toContain('score 64');
  });

  it('does not probe Himawari when the host is iOS', async () => {
    setHost('ios');
    const fetchImpl = vi.fn();
    const resolution = await resolveGibsGeoIRFrame(
      'Himawari_AHI_Band13_Clean_Infrared',
      NOW,
      null,
      fetchImpl as unknown as typeof fetch,
    );
    expect(resolution).toEqual({ status: 'unavailable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not fetch or restore LL2 on iOS, and still loads it in the browser', async () => {
    const reads: string[] = [];
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key: string) => {
      reads.push(key);
      return null;
    });
    setHost('ios');
    const iosFetch = vi.fn();
    const store = new LaunchStore(iosFetch as unknown as typeof fetch);
    await store.restore();
    await store.refresh(true);
    const catalog = new LaunchCatalogStore(iosFetch as unknown as typeof fetch);
    await catalog.refresh(true);
    expect(iosFetch).not.toHaveBeenCalled();
    expect(reads.filter((key) => key.startsWith('opd-launch'))).toEqual([]);
    expect(store.getState().artifact).toBeNull();
    expect(catalog.read(NOW)).toBeNull();

    setHost('browser');
    const browserFetch = vi.fn(async () => {
      throw new Error('stop');
    });
    const browserStore = new LaunchStore(browserFetch as unknown as typeof fetch);
    await browserStore.refresh(true);
    expect(browserFetch).toHaveBeenCalled();
    getItem.mockRestore();
  });

  it('withholds restricted scores and Blitzortung before a view can read them', () => {
    const raw = pass({
      score: 91,
      cloud_fraction: 40,
      cloud_source: 'meteosat-ir108',
      lightning_source: 'blitzortung',
      lightning_potential: 0.8,
      flash_rate_per_min: 3,
    });
    expect(presentPass(raw, 'browser').score).toBe(91);
    expect(presentPass(raw, 'browser').lightning_potential).toBe(0.8);
    const hidden = presentPass({ ...raw, obstruction_class: 'cloudy' }, 'ios');
    expect(hidden.score).toBeUndefined();
    expect(hidden.cloud_fraction).toBeUndefined();
    expect(hidden.obstruction_class).toBeUndefined();
    expect(hidden.lightning_potential).toBeUndefined();
    expect(hidden.lightning_source).toBeUndefined();
    const cloudOnly = presentPass(pass({
      score: 91,
      cloud_fraction: 40,
      cloud_source: 'meteosat-ir108',
      lightning_source: 'glm',
    }), 'ios');
    expect(cloudOnly.score).toBeUndefined();
    expect(cloudOnly.obstruction_class).toBeUndefined();
    expect(cloudOnly.score_withheld).toBe(true);
    const boltOnly = presentPass(pass({
      score: 88,
      cloud_source: 'gibs',
      lightning_source: 'blitzortung',
    }), 'ios');
    expect(boltOnly.score).toBeUndefined();
    const launches = ingestPasses([
      pass({ target_id: 'launch:site', launch: { name: 'Demo' } as PassEntry['launch'] }),
      pass(),
    ], 'ios');
    expect(launches.map((row) => row.target_id)).toEqual(['tokyo-night']);
    const pool = queueCandidates(
      [pass({ target_id: 'late', closest_approach: '2024-10-17T18:00:00Z', score: 99 })],
      [pass({ target_id: 'early', closest_approach: '2024-10-17T13:00:00Z', score: 1 })],
      'ios',
    );
    expect(pool.map((row) => row.target_id)).toEqual(['early', 'late']);
    expect(pool.map((row) => row.score)).toEqual([1, 99]);
    const body = document.createElement('div');
    const row = document.createElement('div');
    row.className = 'map-popup-weather';
    body.append(row);
    setHost('ios');
    patchPopupWeather(body, 12, { has_pass: true, cloud_fraction: 40, cloud_source: 'himawari-nict' });
    expect(body.textContent).not.toContain('40');
  });

  it('renders iOS credits as visible text', async () => {
    const css = readFileSync(resolve(__dirname, '../style.css'), 'utf8');
    expect(css).toContain('#map:not(.ios-map-credits) .maplibregl-ctrl-attrib');
    expect(css).toContain('#map.ios-map-credits .maplibregl-ctrl-attrib');
    expect(css).not.toMatch(/#map \.maplibregl-ctrl-attrib,\n\.view-map #map \.maplibregl-ctrl-attrib-button \{\n  display: none/);
    setHost('ios');
    const sun = document.createElement('div');
    document.body.append(sun);
    initSunWidget(sun);
    expect(sun.nextElementSibling?.textContent).toContain('Courtesy of NASA/SDO');
    expect(sun.querySelector('.sun-credit')).toBeNull();
    expect(sun.title).not.toContain('Courtesy of NASA/SDO');
    const kp = document.createElement('div');
    renderKpWidget({ kp: 4, timestamp: '2024-10-17T12:00:00Z', age_min: 5 }, kp);
    expect(kp.querySelector('.kp-credit')?.textContent).toContain('Space Weather Prediction Center');
    expect(kp.title).not.toContain('Space Weather Prediction Center');
    expect(surfaceCredit(['black-marble-2016-baseline'], 'ios')).toContain("NASA's Global Imagery Browse Services (GIBS)");
    _resetWxCacheForTest();
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        stations_found: 1,
        metar: {
          station: 'RJTT',
          name: 'Haneda',
          distance_km: 4,
          distant: false,
          age_min: 5,
          flt_cat: 'VFR',
          summary: 'clear',
          clouds: [],
        },
        taf: null,
      }),
    }));
    const column = renderWxColumn(pass(), fetchImpl as unknown as typeof fetch);
    await vi.waitFor(() => {
      expect(column.textContent).toContain('Aviation Weather Center');
    });
    expect(column.textContent).not.toContain('Open-Meteo');
    const forecast = renderCard(pass({ cloud_source: 'gfs-forecast' }), NOW, false, () => undefined, { variant: 'forecast' });
    expect(forecast.querySelector('a[href="https://open-meteo.com/"]')?.textContent).toContain('Open-Meteo.com');
    expect(forecast.querySelector('a[href="https://open-meteo.com/en/licence"]')?.textContent).toContain('CC BY 4.0');
    expect(forecast.textContent).toContain('Hour sample');
    expect(forecast.querySelector('a[href="https://open-meteo.com/en/licence"]')).not.toBeNull();
    expect(forecast.textContent).not.toContain('Unmodified');
    const forecastWithoutGfs = renderCard(pass({ cloud_source: 'gibs' }), NOW, false, () => undefined, { variant: 'forecast' });
    expect(forecastWithoutGfs.textContent).not.toContain('Hour sample');
    expect(forecastWithoutGfs.textContent).not.toContain('Unmodified');
    const thumb = renderPassThumbnail(pass(), null, NOW);
    const labels = thumb.querySelector('.pass-thumbnail-labels-attribution');
    expect(labels?.textContent).toContain('Esri');
    expect(labels?.textContent).not.toContain('<');
    expect(labels?.closest('.pass-thumbnail')).toBeNull();
    expect(thumb.querySelector('.pass-thumbnail-attribution')?.closest('.pass-thumbnail')).toBeNull();
    expect(layerForUrl('https://example.test/not-a-tile')).toBeUndefined();
  });

  it('renders a redacted Blitzortung card and keeps the iOS pool inside 90 minutes', async () => {
    setHost('ios');
    const restricted = presentPass(pass({
      cloud_source: 'meteosat-ir108',
      obstruction_class: 'clear',
      score: 70,
    }), 'ios');
    expect(restricted.obstruction_class).toBeUndefined();
    const restrictedCard = renderCard(restricted, NOW, false, () => undefined);
    expect(restrictedCard.textContent).toContain('cloud withheld');
    expect(restrictedCard.textContent).not.toContain('clear');
    const shown = presentPass(pass({
      cloud_source: 'gibs',
      obstruction_class: 'cloudy',
      lightning_source: 'blitzortung',
      lightning_potential: 0.8,
      lightning_bonus: 12,
      lightning_observed_at: '2024-10-17T12:00:00Z',
      score: 91,
    }), 'ios');
    expect(shown.score_withheld).toBe(true);
    expect(shown.lightning_bonus).toBeUndefined();
    expect(shown.lightning_observed_at).toBeUndefined();
    expect(shown.score_components).toBeUndefined();
    const card = renderCard(shown, NOW, false, () => undefined);
    expect(card.textContent).toContain('score withheld');
    expect(card.textContent).not.toContain('observed lightning');
    expect(card.textContent).not.toContain('lightning');
    const now = Date.parse('2024-10-17T12:00:00Z');
    const pool = selectIosPool([
      pass({ target_id: 'late', closest_approach: '2024-10-17T13:00:00Z', score: 99 }),
      pass({ target_id: 'soon', closest_approach: '2024-10-17T12:20:00Z', score: 1 }),
      pass({ target_id: 'eight', closest_approach: '2024-10-17T20:00:00Z', score: 99 }),
      pass({ target_id: 'launch:site', closest_approach: '2024-10-17T12:10:00Z', launch: { name: 'Demo' } as PassEntry['launch'] }),
    ], now);
    expect(iosQueuePasses(null, now)).toBeNull();
    expect(pool.queue.map((row) => row.target_id)).toEqual(['soon', 'late']);
    expect(pool.upcoming.map((row) => row.target_id)).toEqual(['eight']);
    expect(pool.queue.some((row) => row.target_id === 'launch:site')).toBe(false);
    const body = document.createElement('div');
    const row = document.createElement('div');
    row.className = 'map-popup-weather';
    body.append(row);
    const gfsPopup = buildTargetPopupContent({
      has_pass: true,
      target_name: 'Reef',
      cloud_fraction: 48,
      cloud_source: 'gfs-forecast',
      closest_approach: '2024-10-17T12:23:00Z',
      score_withheld: true,
    }, NOW);
    expect(gfsPopup.querySelector('a[href="https://open-meteo.com/en/licence"]')).not.toBeNull();
    expect(gfsPopup.textContent).toContain('Hour sample');
    expect(gfsPopup.textContent).not.toContain('Web Mercator');
    patchPopupWeather(body, 41.2, { has_pass: false });
    expect(row.querySelector('a[href="https://open-meteo.com/"]')).not.toBeNull();
    expect(row.textContent).toContain('nearest percent');
    expect(permittedScoreProvenance('trusted')).toBe(false);
    expect(permittedScoreProvenance('gibs')).toBe(false);
    expect(permittedScoreProvenance('geo-ir-east')).toBe(false);
    expect(permittedScoreProvenance('verified cloud=gibs lightning=none')).toBe(false);
    const hiddenRating = ratingPayload({
      target_id: 'tokyo-night',
      target_name: 'Tokyo at night',
      pass_time: '2024-10-17T12:23:00Z',
      action: 'shoot',
      score_at_time: 80,
      score_provenance: 'geo-ir-east',
    });
    expect(hiddenRating.score_at_time).toBeUndefined();
    const shownRating = ratingPayload({
      target_id: 'tokyo-night',
      target_name: 'Tokyo at night',
      pass_time: '2024-10-17T12:23:00Z',
      action: 'shoot',
      score_at_time: 80,
      score_provenance: 'verified cloud=gibs lightning=none',
    });
    expect(shownRating.score_at_time).toBeUndefined();
    const posted: string[] = [];
    installAdapterTransport(vi.fn(async (_url: string, init?: RequestInit) => {
      posted.push(String(init?.body ?? ''));
      return { ok: true, json: async () => ({ ok: true }) };
    }));
    const pending = openRateModal({
      target_id: 'tokyo-night',
      target_name: 'Tokyo at night',
      pass_time: '2024-10-17T12:23:00Z',
      action: 'shoot',
      score_at_time: 80,
      score_provenance: 'verified cloud=gibs lightning=none',
    });
    document.querySelectorAll<HTMLButtonElement>('.star-btn')[0]?.click();
    document.querySelector<HTMLButtonElement>('.modal .btn-shoot')?.click();
    await pending;
    expect(posted[0]).not.toContain('score_at_time');
    const bare = presentPass(pass({ score: 64, cloud_source: 'gibs' }), 'ios');
    const { score_components: _components, ...withoutComponents } = bare;
    const bareCard = renderCard(withoutComponents as typeof bare, NOW, false, () => undefined);
    expect(bareCard.textContent).toContain('64');
    expect(bareCard.textContent).not.toContain('p(unobstructed)');
    const merged = mergeLogEntries([{
      target_id: 'tokyo-night',
      pass_time: '2024-10-17T12:23:00Z',
      action: 'shoot',
      score_at_time: 80,
      score_provenance: 'not-verified',
    }]);
    expect(merged[0]?.score_at_time).toBeUndefined();
    const kept = renderCard(presentPass(pass({ score: 64, cloud_source: 'gibs' }), 'ios'), NOW, false, () => undefined);
    expect(kept.textContent).not.toContain('score withheld');
    expect(kept.textContent).toContain('64');
    const pin = targetPinProperties(shown, true);
    expect(pin.scoreState.kind).toBe('withheld');
    expect('score' in pin).toBe(false);
    expect(pin.score_withheld).toBe(true);
    const mixed = pickTargetAtTap([
      { geometry: { type: 'Point', coordinates: [139.69, 35.68] }, properties: { ...pin, target_id: 'tokyo-night' } },
      { geometry: { type: 'Point', coordinates: [139.69, 35.68] }, properties: { target_id: 'tokyo-night', score: 90, obstruction_class: 'clear', closest_approach: '2024-10-17T18:00:00Z' } },
    ] as never, { x: 0, y: 0 }, () => ({ x: 0, y: 0 }));
    expect(mixed?.props.scoreState?.kind).toBe('withheld');
    expect('score' in (mixed?.props ?? {})).toBe(false);
    expect(mixed?.props.closest_approach).toBe(shown.closest_approach);
    expect((await iosMapRequest('https://demotiles.maplibre.org/font/Open%20Sans%20Regular/0-255.pbf', 'Glyphs', 'ios')).url).toContain('font');
    await expect(iosMapRequest('https://example.test/not-a-tile', 'Tile', 'ios')).rejects.toThrow(/not admitted/);
    const section = buildCrudSection('anil');
    expect(section.querySelector('#profile-add-mode-search')).toBeNull();
    expect(section.querySelector('#profile-add-search-input')).toBeNull();
    expect(section.querySelector('#profile-add-search-btn')).toBeNull();
    expect(section.querySelector('#profile-add-search-results')).toBeNull();
    localStorage.setItem('opd-geocode-cache-v1', JSON.stringify({
      paris: {
        storedAt: Date.now(),
        data: [{ displayName: 'Paris', shortName: 'Paris', country: 'FR', lat: 48.8, lon: 2.3 }],
      },
    }));
    return geocode('Paris').then(async (result) => {
      expect(result.ok).toBe(false);
      const esri = layerById('esri-world-imagery')!.url!.replace('{z}', '3').replace('{y}', '2').replace('{x}', '1');
      expect(iosTileRequest(esri, 'ios')?.cache).toBe('no-store');
      expect(iosTileRequest('https://example.test/not-a-tile', 'ios')).toBeNull();
      const goes = layerById('gibs-goes-east-ir')!.url!
        .replace('{z}', '1').replace('{x}', '0').replace('{y}', '0').replace('{time}', '2024-10-17T00_00');
      const fetches: RequestCache[] = [];
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        fetches.push(init?.cache ?? 'default');
        return { ok: true, blob: async () => new Blob(['tile']) };
      }) as unknown as typeof fetch;
      await loadIosTile(esri, 'ios', fetchImpl);
      await loadIosTile(esri, 'ios', fetchImpl);
      await loadIosTile(goes, 'ios', fetchImpl);
      await loadIosTile(goes, 'ios', fetchImpl);
      expect(fetches).toEqual(['no-store', 'no-store', 'no-store']);
      saveSnapshot({
        manifest: { version: '20241017T120000Z', generated_at: '2024-10-17T12:00:00Z', freshness: { ok: true } } as never,
        top5: [pass({ target_id: 'launch:site', launch: { name: 'Demo' } as PassEntry['launch'] })],
        top_24h: [],
        track: { tle_age_hours: 1 } as never,
        status: { launches_last_successful_fetch: '2024-10-17T10:00:00Z' } as never,
        savedAt: NOW,
      });
      const stored = localStorage.getItem(SNAPSHOT_KEY);
      expect(stored).toBeTruthy();
      expect(stored).not.toContain('launch:site');
      expect(stored).not.toContain('launches_last_successful_fetch');
      const restored = readSnapshot();
      expect(restored?.top5).toEqual([]);
      expect(restored?.status?.launches_last_successful_fetch).toBeUndefined();
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
        manifest: { version: '20241017T120000Z', generated_at: '2024-10-17T12:00:00Z', freshness: { ok: true } },
        top5: [pass({ target_id: 'launch:site', launch: { name: 'Demo' } as PassEntry['launch'] })],
        top_24h: [],
        track: { tle_age_hours: 1 },
        status: { launches_last_successful_fetch: '2024-10-17T10:00:00Z' },
        savedAt: NOW,
      }));
      const migrated = readSnapshot();
      expect(migrated?.top5).toEqual([]);
      expect(migrated?.status?.launches_last_successful_fetch).toBeUndefined();
    });
  });
});
