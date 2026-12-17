import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as orbit from '../src/iss-sgp4';
import { devicePasses, type DevicePlan } from '../src/plan-extend';
import type { Track } from '../src/types';
import vectors from './fixtures/plan-extend.json';

const hour = 3_600_000;
const step = 30_000;
const startMs = Date.parse(vectors.cases[0]!.window_start);
const target = { id: 'focus', lat: 0, lon: 0, priority: 5 };

function trackFor(c: typeof vectors.cases[number]): Track {
  const bytes = readFileSync(resolve(__dirname, '../../tests/fixtures', c.tle_fixture));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(c.tle_sha256);
  const [line1, line2] = bytes.toString('ascii').trim().split(/\r?\n/).slice(-2);
  return {
    tle: { line1: line1!, line2: line2! }, tle_epoch: c.epoch,
    tle_age_hours: 0, tle_freshness_factor: 1,
    iss_polynomial: { start: c.window_start, duration_seconds: 0, lat_coeffs: [], lon_coeffs: [], polynomial_order: 0 },
  };
}

const track = trackFor(vectors.cases[0]!);
const plan = { track, startMs, targets: [target] };

function syntheticTrack(kilometres: Record<number, number>) {
  return vi.spyOn(orbit, 'propagateIssDetailed').mockImplementation((_, time) => ({
    ok: true, lat: 0, alt_km: 410,
    lon: (kilometres[(time - startMs) / step] ?? 1_000) / 6378.137 * 180 / Math.PI,
  }));
}

afterEach(() => { vi.restoreAllMocks(); });

describe('seven-day device passes', () => {
  it('reproduces Python timings, geometry, encounters, lighting and score terms', () => {
    for (const c of vectors.cases) {
      const rows = devicePasses({
        track: trackFor(c), startMs: Date.parse(c.window_start),
        targets: vectors.targets as DevicePlan['targets'],
      });
      expect(rows.length).toBe(c.count);
      expect(rows.every(p => p.approximate && p.provenance === 'device')).toBe(true);
      expect(rows.every(p => !('cloud_source' in p || 'cloud_fraction' in p || 'p_unobstructed' in p))).toBe(true);
      for (const [index, expected] of Object.entries(c.samples)) {
        const actual = rows[Number(index)]!;
        expect(actual.target_id).toBe(expected.target_id);
        expect(Date.parse(actual.closest_approach)).toBe(Date.parse(expected.closest_approach));
        expect(actual.nadir_distance_km).toBeCloseTo(expected.nadir_distance_km, 3);
        expect(actual.angle_off_nadir_deg).toBeCloseTo(expected.angle_off_nadir_deg, 4);
        expect(actual.iss_relative_bearing_deg).toBeCloseTo(expected.iss_relative_bearing_deg, 2);
        for (const key of ['lat', 'lon', 'alt_km'] as const) {
          expect(actual.iss_at_closest[key]).toBeCloseTo(expected.iss_at_closest[key], 5);
        }
        expect(actual.encounter === null).toBe(expected.encounter === null);
        if (expected.encounter && actual.encounter) {
          expect(Date.parse(actual.encounter.time)).toBe(Date.parse(expected.encounter.time));
          expect(actual.encounter.off_nadir_deg).toBeCloseTo(expected.encounter.off_nadir_deg, 4);
          expect(actual.encounter.rel_bearing_deg).toBeCloseTo(expected.encounter.rel_bearing_deg, 4);
        }
        expect(actual.pass_regime).toBe(expected.pass_regime);
        expect(Object.keys(actual.score_components).sort()).toEqual(['nadir_proximity', 'priority_weight', 'regime_fit']);
        expect(actual.score_components.regime_fit).toBe(expected.score_components.regime_fit);
        expect(actual.score_components.priority_weight).toBe(expected.score_components.priority_weight);
        expect(actual.score_components.nadir_proximity).toBeCloseTo(expected.score_components.nadir_proximity, 4);
        expect(actual.score).toBeCloseTo(expected.score, 4);
      }
    }
  });

  it('shares one complete ephemeris between personal and curated targets', () => {
    const propagate = syntheticTrack({ 0: 110, 4: 210 });
    const curated = { id: 'a', geom: { lat: 0, lon: 0 }, regime: 'any', priority: 2 } as const;
    const personal = { ...target, priority: 10 };
    const rows = devicePasses({ ...plan, targets: [personal, curated] });
    expect(propagate.mock.calls.length).toBe(20_180);
    expect(propagate.mock.calls[0]![1]).toBe(startMs - 600_000);
    expect(propagate.mock.calls.at(-1)![1]).toBe(startMs + 168 * hour - step);
    expect(rows.map(p => p.target_id)).toEqual(['a', 'focus', 'a', 'focus']);
    expect(rows.map(p => p.score_components.priority_weight)).toEqual([40, 100, 40, 100]);
    expect(rows[1]!.target_regime).toBe('any');
    expect(structuredClone(rows)).toEqual(rows);
  });

  it('keeps only strict minima below 800 km and never emits context samples', () => {
    syntheticTrack({ [-5]: 90, 0: 250, 3: 800, 5: 200, 6: 200, 9: 799.99, 20159: 10 });
    const rows = devicePasses(plan);
    expect(rows.map(p => Date.parse(p.closest_approach) - startMs)).toEqual([0, 9 * step]);
    expect(rows[1]!.score_components.nadir_proximity).toBe(0);
    expect(rows[1]!.score).toBe(0);
  });

  it('requires an observed cone crossing on this approach for an encounter', () => {
    syntheticTrack({ [-3]: 500, [-2]: 400, [-1]: 300, 0: 100, 1: 400, 2: 500, 3: 400, 4: 200, 7: 100 });
    const rows = devicePasses(plan);
    expect(rows.length).toBe(3);
    expect(rows[0]!.encounter?.time).toBe(new Date(startMs - 3 * step).toISOString());
    expect(rows[1]!.encounter).toBeNull();
    expect(rows[2]!.encounter).toBeNull();
  });

  it('recomputes approximate markers from the orbital epoch and closest time', () => {
    syntheticTrack({ 0: 100, 4: 200 });
    const epoch = vi.spyOn(orbit, 'tleEpochMs').mockReturnValue(startMs - 12 * hour);
    const flags = () => devicePasses({ ...plan, validatedAgeHours: 12 }).map(p => p.approximate);
    expect(flags()).toEqual([false, true]);
    epoch.mockReturnValue(startMs - 12 * hour - 1);
    expect(flags()).toEqual([true, true]);
    epoch.mockReturnValue(startMs - hour);
    expect(flags()).toEqual([false, false]);
    expect(devicePasses({ ...plan, validatedAgeHours: null }).every(p => p.approximate)).toBe(true);
  });

  it('fails the entire plan when orbital samples are unavailable', () => {
    const propagate = syntheticTrack({ 0: 100 });
    propagate.mockImplementationOnce(() => ({ ok: false, reason: 'stale' }));
    expect(() => devicePasses(plan)).toThrow(RangeError);
    propagate.mockRestore();
    expect(() => devicePasses({ ...plan, track: { ...track, tle: undefined } })).toThrow(RangeError);
    const old = new Date(startMs - hour).toISOString();
    expect(() => devicePasses({ ...plan, track: { ...track, tle_epoch: old } })).toThrow(RangeError);
  });

  it('rejects ambiguous inputs before propagation', () => {
    const propagate = syntheticTrack({});
    for (const invalid of [{ lat: NaN }, { lon: 181 }, { priority: 0 }, { priority: 11 }, { priority: 1.1 }]) {
      expect(() => devicePasses({ ...plan, targets: [{ ...target, ...invalid }] })).toThrow(RangeError);
    }
    expect(() => devicePasses({ ...plan, targets: [target, target] })).toThrow(RangeError);
    expect(() => devicePasses({ ...plan, startMs: NaN })).toThrow(RangeError);
    expect(() => devicePasses({ ...plan, validatedAgeHours: 100 as 12 })).toThrow(RangeError);
    expect(devicePasses({ ...plan, targets: [] })).toEqual([]);
    expect(propagate.mock.calls.length).toBe(0);
  });
});
