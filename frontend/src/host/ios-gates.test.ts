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
import {
  hostKind,
  layerForUrl,
  ingestPasses,
  presentPass,
  queueCandidates,
  restrictedCloudSource,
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
    expect(forecast.textContent).toContain('Unmodified');
    const thumb = renderPassThumbnail(pass(), null, NOW);
    const labels = thumb.querySelector('.pass-thumbnail-labels-attribution');
    expect(labels?.textContent).toContain('Esri');
    expect(labels?.textContent).not.toContain('<');
    expect(labels?.closest('.pass-thumbnail')).toBeNull();
    expect(thumb.querySelector('.pass-thumbnail-attribution')?.closest('.pass-thumbnail')).toBeNull();
    expect(layerForUrl('https://example.test/not-a-tile')).toBeUndefined();
  });
});
