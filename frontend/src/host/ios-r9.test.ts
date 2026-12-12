import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderCard } from '../card';
import { buildTargetPopupContent, patchPopupWeather } from '../map/features/targets/popup';
import { pickTargetAtTap, readScoreState, targetPinProperties } from '../map/features/targets';
import { publicPrefetchPasses } from '../tile-precache';
import type { PassEntry } from '../types';
import {
  catalogueTileTemplate,
  layerById,
  presentPass,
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
    obstruction_class: 'clear',
    ...overrides,
  } as PassEntry;
}

function ios(): void {
  (globalThis as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => 'ios' };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('score states', () => {
  it('shows available, withheld, and missing on the card, pin, and popup', () => {
    ios();
    const available = presentPass(pass({ score: 64, cloud_source: 'gibs' }), 'ios');
    const withheld = presentPass(pass({ score: 91, cloud_source: 'meteosat-ir108', cloud_fraction: 40 }), 'ios');
    const missing = presentPass(pass({ score: undefined, cloud_source: 'gibs' }), 'ios');
    expect(available.scoreState).toEqual({ kind: 'available', score: 64, components: undefined });
    expect(withheld.scoreState).toEqual({ kind: 'withheld' });
    expect(missing.scoreState).toEqual({ kind: 'missing' });
    expect(renderCard(available, NOW, false, () => undefined).textContent).toContain('64');
    expect(renderCard(withheld, NOW, false, () => undefined).textContent).toContain('score withheld');
    expect(renderCard(missing, NOW, false, () => undefined).textContent).toContain('score unavailable');
    expect(targetPinProperties(withheld, true).scoreState.kind).toBe('withheld');
    expect('score' in targetPinProperties(withheld, true)).toBe(false);
    expect(targetPinProperties(missing, true).scoreState.kind).toBe('missing');
    expect(targetPinProperties(missing, true).cloud_fraction).toBe(12);
    expect(targetPinProperties(missing, true).score_missing).toBe(true);
    expect(targetPinProperties(available, true).score).toBe(64);
    const popup = (state: typeof available) => buildTargetPopupContent({
      target_name: 'Tokyo', has_pass: true, cloud_fraction: 12, cloud_source: 'gibs', scoreState: state.scoreState,
    }, NOW).textContent;
    expect(popup(available)).toContain('score 64');
    expect(popup(withheld)).toContain('score withheld');
    expect(popup(missing)).toContain('score unavailable');
    expect(readScoreState({ scoreState: { kind: 'available' } }).kind).toBe('missing');
    expect(readScoreState({ scoreState: { kind: 'available', score: 12 } })).toMatchObject({ kind: 'available', score: 12 });
    expect(readScoreState({ score: 72 })).toMatchObject({ kind: 'available', score: 72 });
    expect(readScoreState({ score: 72, score_withheld: true }).kind).toBe('withheld');
    expect(readScoreState({ score: 72, scoreState: null }).kind).toBe('missing');
    expect(readScoreState({ score: 72, scoreState: { kind: 'unknown' } }).kind).toBe('missing');
    expect(readScoreState({ score: 72, scoreState: { kind: 'available', score: '72' } }).kind).toBe('missing');
    const legacy = renderCard(pass({ score: 72 }), NOW, false, () => undefined);
    expect(legacy.textContent).toContain('72');
    const withheldCard = renderCard({ ...pass({ score: 72 }), score_withheld: true }, NOW, false, () => undefined);
    expect(withheldCard.textContent).toContain('score withheld');
    expect(withheldCard.textContent).not.toContain('72');
  });

  it('uses only the decoded score and components through ingestion, cards and Map hits', () => {
    ios();
    const components = { p_unobstructed: 87, regime_fit: 100, nadir_proximity: 80, priority_weight: 100, tle_freshness: 1 };
    const raw = pass({ score: 99, p_unobstructed: 99, score_components: { ...components, p_unobstructed: 99 } });
    const available = { kind: 'available' as const, score: 41, components };
    const row = presentPass({ ...raw, scoreState: available }, 'ios');
    expect(row.score).toBe(41);
    expect(targetPinProperties(row, true).score).toBe(41);
    const card = renderCard({ ...raw, scoreState: available }, NOW, false, () => undefined);
    expect(card.querySelector('.score-breakdown')?.textContent).toContain('41');
    expect(card.querySelector('.score-breakdown')?.textContent).toContain('87');
    expect(card.querySelector('.score-breakdown')?.textContent).not.toContain('99');
    const hit = (scoreState: unknown) => pickTargetAtTap([{
      properties: { target_id: 'x', has_pass: true, score: 99, scoreState },
      geometry: { type: 'Point', coordinates: [1, 1] },
    }], { x: 1, y: 1 }, () => ({ x: 1, y: 1 }))!.props;
    expect(hit(JSON.stringify(available)).score).toBe(41);
    for (const state of [undefined, null, { kind: 'missing' }, { kind: 'other' }, { kind: 'available', score: '99' },
      { ...available, components: { ...components, regime_fit: Number.NaN } }, { ...available, components: null }]) {
      const source = { ...raw, scoreState: state } as unknown as PassEntry;
      expect(presentPass(source, 'ios').scoreState.kind).toBe('missing');
      expect(targetPinProperties(source, true).score).toBeUndefined();
      expect(hit(state).scoreState?.kind).toBe('missing');
      expect(hit(state).score).toBeUndefined();
      expect(renderCard(source, NOW, false, () => undefined).querySelector('.score-breakdown')).toBeNull();
    }
  });

  it('keeps an allowed cloud sample when only Blitzortung withholds the score', () => {
    ios();
    const mixed = presentPass(pass({
      score: 70,
      cloud_source: 'gibs',
      cloud_fraction: 18,
      obstruction_class: 'clear',
      lightning_source: 'blitzortung',
      lightning_potential: 0.4,
    }), 'ios');
    expect(mixed.scoreState.kind).toBe('withheld');
    expect(mixed.score).toBeUndefined();
    expect(mixed.lightning_potential).toBeUndefined();
    expect(mixed.cloud_fraction).toBe(18);
    expect(mixed.obstruction_class).toBe('clear');
    expect(targetPinProperties(mixed, true).cloud_fraction).toBe(18);
  });
});

describe('sampler credits', () => {
  it('credits each sampler from the catalogue and says when nothing was observed', () => {
    ios();
    const popup = (source: string, fraction = 20) => buildTargetPopupContent({
      target_name: 'Target', has_pass: true, cloud_fraction: fraction, cloud_source: source,
      scoreState: { kind: 'available', score: 50 },
    }, NOW);
    const east = popup('geo-ir-goes-e');
    expect(east.textContent).toContain('NASA GIBS');
    expect(east.textContent).toContain('NOAA');
    expect(east.textContent).toContain('GOES-East');
    const west = popup('geo-ir-goes-w');
    expect(west.textContent).toContain('GOES-West');
    expect(west.textContent).not.toContain('GOES-East');
    const modis = popup('gibs');
    expect(modis.textContent).toContain('NASA GIBS MODIS cloud fraction');
    expect(modis.textContent).not.toContain('VIIRS');
    const forecast = renderCard(presentPass(pass({ cloud_source: 'gfs-forecast', score: 64 }), 'ios'), NOW, false, () => undefined);
    expect(forecast.textContent).toContain('Hour sample on a 0.25 degree grid, rounded to the nearest percent.');
    expect(forecast.querySelector('a[href="https://open-meteo.com/"]')).not.toBeNull();
    const empty = popup('geo-ir-nodata', 50);
    expect(empty.textContent).toContain('Cloud: no observation');
    expect(empty.textContent).not.toContain('at pass 50%');
    const live = buildTargetPopupContent({
      target_name: 'Gap', has_pass: true, cloud_fraction: 50, cloud_source: 'gibs-no-obs',
      scoreState: { kind: 'available', score: 40 },
    }, NOW);
    patchPopupWeather(live, null, { has_pass: true, cloud_fraction: 50, cloud_source: 'gibs-no-obs' });
    expect(live.textContent).toContain('Cloud: no observation');
    expect(live.textContent).not.toContain('at pass 50%');
    const hit = pickTargetAtTap([{
      properties: {
        target_id: 'goes-east', target_name: 'East', has_pass: true, score: 72,
        cloud_fraction: 22, cloud_source: 'geo-ir-goes-e',
      },
      geometry: { type: 'Point', coordinates: [5, 5] },
    }], { x: 5, y: 5 }, (point) => ({ x: point[0], y: point[1] }));
    const tapped = buildTargetPopupContent(hit!.props, NOW);
    expect(tapped.textContent).toContain('NASA GIBS');
    expect(tapped.textContent).toContain('GOES-East');
    expect(layerById('gibs-goes-east-ir')?.attribution).toContain('NASA GIBS');
    expect(catalogueTileTemplate('natural-earth-lines-labels')).toBe('/ne_110m_coastline.geojson');
  });

  it('keeps the at-pass state after a live weather reading', () => {
    ios();
    const sources = ['geo-ir-goes-e', 'geo-ir-goes-w', 'gibs', 'gfs-forecast', 'gibs-no-obs', 'mock', 'himawari-night'];
    for (const source of sources) {
      const props = {
        target_name: source, has_pass: true, cloud_fraction: 22, cloud_source: source,
        scoreState: { kind: 'available' as const, score: 50 },
      };
      const body = buildTargetPopupContent(props, NOW);
      const gap = source === 'gibs-no-obs' || source === 'mock' || source === 'himawari-night';
      expect(body.textContent).toContain(gap ? 'Cloud: no observation' : 'at pass 22%');
      patchPopupWeather(body, 15, props);
      expect(body.textContent).toContain('now 15%');
      expect(body.textContent).toContain(gap ? 'no observation' : 'at pass 22%');
    }
  });
});

describe('catalogue prefetch', () => {
  it('uses catalogue geometry, skips overrides and private rows, and caps after admission', () => {
    const catalog = [
      { id: 'alpha', geom: { lat: 10, lon: 20 } },
      { id: 'beta', geom: { lat: 11, lon: 21 } },
      { id: 'gamma', geom: { lat: 12, lon: 22 } },
      { id: 'delta', geom: { lat: 13, lon: 23 } },
    ];
    const rows = [
      pass({ target_id: 'alpha', target_lat: 44, target_lon: 55, provenance: 'public-catalog' }),
      pass({ target_id: 'personal:me', target_lat: 10, target_lon: 20, provenance: 'public-catalog' }),
      pass({ target_id: 'beta', target_lat: 11, target_lon: 21, provenance: 'public-catalog' }),
      pass({ target_id: 'beta', target_lat: 11, target_lon: 21, provenance: 'account' }),
      pass({ target_id: 'unlisted', target_lat: 1, target_lon: 2 }),
      pass({ target_id: 'gamma', target_lat: Number.NaN, target_lon: 22, provenance: 'public-catalog' }),
      pass({ target_id: 'gamma', target_lat: 12, target_lon: 22, provenance: 'public-catalog' }),
      pass({ target_id: 'delta', target_lat: 13, target_lon: 23, provenance: 'public-catalog' }),
    ];
    const admitted = publicPrefetchPasses(rows, catalog, 2);
    expect(admitted.map((row) => row.target_id)).toEqual(['beta', 'gamma']);
    expect(admitted[0]?.target_lat).toBe(11);
    expect(admitted.map((row) => row.target_lat)).not.toContain(44);
  });
});

