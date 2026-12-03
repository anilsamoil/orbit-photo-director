import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderCard } from '../card';
import { buildTargetPopupContent } from '../map/features/targets/popup';
import { resolveGibsGeoIRFrame } from '../tile-precache';
import type { PassEntry } from '../types';
import {
  hostKind,
  restrictedCloudSource,
  showLaunchRows,
  showLightningSource,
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
});
