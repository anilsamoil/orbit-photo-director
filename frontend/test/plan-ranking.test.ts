import { describe, expect, it, vi } from 'vitest';
import type { DevicePass } from '../src/plan-extend';
import { rankQueue, rankUpcoming } from '../src/plan-extend/ranking';
import type { PassEntry } from '../src/types';
import { interval, iso, NOW, state, supported } from './launch-fixtures';

const minute = 60_000;
const stamp = (offset: number) => new Date(NOW + offset).toISOString();

function ground(target: string, minutes: number) {
  return {
    target_id: target, closest_approach: iso(minutes), target_lat: 0, target_lon: 0,
    target_priority: 4, target_regime: 'any', pass_regime: 'day', nadir_distance_km: 100,
    angle_off_nadir_deg: 10, iss_relative_bearing_deg: 90, encounter: null,
    iss_at_closest: { lat: 0, lon: 1, alt_km: 425 },
  } as const;
}

function published(target: string, minutes: number, score = 10): PassEntry {
  return { ...ground(target, minutes), target_name: 'Test', score, cloud_source: 'fixture',
    provenance: 'public-catalog' };
}

function device(target: string, minutes: number): DevicePass {
  return { ...ground(target, minutes), provenance: 'device', approximate: true, score: 64,
    score_components: { regime_fit: 100, nadir_proximity: 80, priority_weight: 80 } };
}

const view = {
  filter: 'all', nowMs: NOW, distanceThresholdKm: 500, removedCuratedIds: [],
  canShoot: () => false,
} as const;

function pool() {
  const low = { ...published('personal:test:x', 50, 20), provenance: 'account' } as const;
  const high = published('shared', 80, 40);
  const top5 = [
    low, published('expired', -1, 99), high,
    { ...published('far', 30, 92), nadir_distance_km: 501 },
    published('launch:early', 10, 100),
  ];
  const deviceRows = [8, 4, 1, 9, 6].map(n => device('personal:test:' + n, n));
  const launches = state([
    supported({ event_id: 'later', capture_intervals: [interval(20, 22)] }),
    supported({ event_id: 'second' }), supported({ event_id: 'early' }),
  ]);
  const input = { ...view, top5, device: deviceRows, launches };
  const byTime = [...deviceRows].sort((a, b) => a.closest_approach.localeCompare(b.closest_approach));
  return { input, high, low, byTime };
}

describe('W-12 Queue allocation', () => {
  it('reserves the first two eligible schema 2 launches and ranks published picks first', () => {
    const { input, high, low, byTime } = pool();
    const slots = rankQueue(input);
    expect(slots.launches.map(s => s.item.event_id)).toEqual(['early', 'second']);
    expect(slots.ground.map(g => g.pass)).toEqual([high, low, byTime[0]]);
    expect(slots.ground[1]!.pass).toBe(low);
    expect(slots.ground[2]!.pass).toBe(byTime[0]);
    expect(slots.ground[2]!.pass).not.toHaveProperty('cloud_source');
  });

  it('fills all five from the ranked ground list when launch evidence is offline', () => {
    const { input, high, low, byTime } = pool();
    input.launches.availability = 'offline';
    const slots = rankQueue(input);
    expect(slots.launches).toEqual([]);
    expect(slots.ground.map(g => g.pass)).toEqual([high, low, ...byTime.slice(0, 3)]);
  });

  it('Mine reserves all five slots for personal passes and never mutates a source', () => {
    const { input, low, byTime } = pool();
    const before = structuredClone(input.top5);
    const slots = rankQueue({ ...input, filter: 'mine' });
    expect(slots.launches).toEqual([]);
    expect(slots.ground.map(g => g.pass)).toEqual([low, ...byTime.slice(0, 4)]);
    expect(input.top5).toEqual(before);
    expect(input.device[0]!.closest_approach).toBe(iso(8));
  });

  it('Launches returns only the allocator selection without examining Shoot policy', () => {
    const { input } = pool();
    const canShoot = vi.fn(() => true);
    const slots = rankQueue({ ...input, filter: 'launches', canShoot });
    expect(slots.ground).toEqual([]);
    expect(slots.launches.map(s => s.item.event_id)).toEqual(['early', 'second']);
    expect(canShoot).not.toHaveBeenCalled();
  });

  it('excludes legacy payloads and prefixed targets on both sides of the time split', () => {
    const legacy = {
      name: 'Fixture', rocket_type: 'fixture', site_name: 'point', net_window_seconds: 0,
      geometry: 'overhead', t0: iso(10),
    } as const;
    const rows = [10, 110].flatMap(n => [
      { ...published('legacy', n), launch: legacy }, published('launch:only', n),
    ]);
    const input = { ...view, device: [device('launch:old', 20), device('launch:old', 120)] };
    expect(rankQueue({ ...input, top5: rows, launches: state([]) }).ground).toEqual([]);
    expect(rankUpcoming({ ...input, published: rows })).toEqual([]);
  });
});

describe('ground filters run before matching', () => {
  it('keeps positive times up to 90 minutes inclusive, then Upcoming through day seven', () => {
    const justAfter = { ...device('first', 0), closest_approach: stamp(1) };
    const cutoff = published('cutoff', 90);
    const next = { ...device('cutoff', 90), closest_approach: stamp(90 * minute + 1) };
    const last = device('last', 7 * 1440);
    const beyond = { ...device('beyond', 0), closest_approach: stamp(7 * 86_400_000 + 1) };
    const rows = [published('now', 0), cutoff, published('expired', -1)];
    const predictions = [device('now', 0), next, justAfter, beyond, last,
      { ...device('invalid', 10), closest_approach: 'invalid' }];
    const opts = { ...view, device: predictions };
    const queue = rankQueue({ ...opts, top5: rows, launches: state([]) });
    expect(queue.ground.map(g => g.pass)).toEqual([cutoff, justAfter]);
    expect(rankUpcoming({ ...opts, published: rows }).map(g => g.pass)).toEqual([next, last]);
  });

  it('drops invalid times before sorting Queue and Upcoming or matching in chronological order', () => {
    const bad = { ...device('a', 1), closest_approach: 'invalid' };
    const late = device('a', 80);
    const early = device('a', 10);
    const input = { ...view, device: [late, bad, early], launches: state([]) };
    const queue = rankQueue({ ...input, top5: [] });
    expect(queue.ground.map(g => g.pass)).toEqual([early, late]);
    const first = device('a', 110);
    const last = device('a', 180);
    const upcoming = rankUpcoming({ ...view, published: [], device: [last, bad, first] });
    expect(upcoming.map(g => g.pass)).toEqual([first, last]);
    const laterPick = published('a', 80);
    const earlierPick = published('a', 10);
    const invalidPick = { ...laterPick, closest_approach: 'invalid' };
    const matched = rankQueue({ ...input, top5: [laterPick, invalidPick, earlierPick] });
    expect(matched.ground.map(g => g.pass)).toEqual([earlierPick, laterPick]);
  });

  it('an expired match and a later Upcoming match never suppress a valid Queue pass', () => {
    const prediction = device('a', 2);
    const other = device('b', 89);
    const input = { ...view, launches: state([]), device: [other, prediction] };
    const slots = rankQueue({ ...input, top5: [published('a', -1), published('b', 91)] });
    expect(slots.ground.map(g => g.pass)).toEqual([prediction, other]);
    const replacement = published('a', 1);
    const next = rankQueue({ ...input, top5: [replacement] });
    expect(next.ground.map(g => g.pass)).toEqual([replacement, other]);
  });

  it('checks distance, hidden targets and Mine before evaluating either source', () => {
    const local = { ...device('personal:test:p', 25), nadir_distance_km: 500 };
    const far = { ...published(local.target_id, 26), nadir_distance_km: 500.01 };
    const shared = published('shared', 13);
    const near = { ...published('personal:test:q', 9), nadir_distance_km: 500 };
    const canShoot = vi.fn(() => true);
    const slots = rankQueue({
      ...view, filter: 'mine', canShoot, removedCuratedIds: ['hidden'], launches: state([]),
      top5: [far, shared, near, published('hidden', 5)],
      device: [local, device('hidden', 5), { ...device(near.target_id, 9), nadir_distance_km: 501 }],
    });
    expect(slots.ground.map(g => g.pass)).toEqual([near, local]);
    expect(canShoot).toHaveBeenCalledTimes(2);
    expect(canShoot).toHaveBeenCalledWith(local, NOW);
    expect(canShoot).toHaveBeenCalledWith(near, NOW);
  });

  it('applies hidden and distance rules to Upcoming before suppressing matching predictions', () => {
    const visible = device('a', 120);
    const later = published('b', 150);
    const picks = rankUpcoming({
      ...view, removedCuratedIds: ['hidden'],
      published: [published('hidden', 130), { ...published('a', 122), nadir_distance_km: 501 }, later],
      device: [visible, device('hidden', 155), { ...device('c', 160), nadir_distance_km: 501 }],
    });
    expect(picks.map(g => g.pass)).toEqual([later, visible]);
  });
});

describe('same-target matching and Shoot state', () => {
  it.each([[false, false], [true, false], [true, true], [false, true]])(
    'uses the same action gate for ranking and rendering at published=%s device=%s',
    (remote, local) => {
      const pick = published('same', 10);
      const prediction = device('same', 15);
      const canShoot = vi.fn((pass: PassEntry | DevicePass) =>
        pass.provenance === 'device' ? local : remote);
      const slots = rankQueue({ ...view, canShoot, top5: [pick], device: [prediction], launches: state([]) });
      expect(slots.ground).toEqual([{ pass: local && !remote ? prediction : pick, canShoot: !!(local || remote) }]);
      expect(canShoot).toHaveBeenCalledTimes(2);
    },
  );

  it('switches an otherwise identical pair on the fresh-to-stale tick including approximate passes', () => {
    const pick = published('same', 70);
    const prediction = device('same', 72);
    const input = {
      ...view, top5: [pick], device: [prediction], launches: state([]),
      canShoot: (pass: PassEntry | DevicePass, nowMs: number) =>
        pass.provenance === 'device' || nowMs - NOW < 60 * minute,
    };
    const fresh = rankQueue({ ...input, nowMs: NOW + 60 * minute - 1000 });
    const stale = rankQueue({ ...input, nowMs: NOW + 60 * minute });
    expect(fresh.ground).toEqual([{ pass: pick, canShoot: true }]);
    expect(stale.ground).toEqual([{ pass: prediction, canShoot: true }]);
    expect(prediction.approximate).toBe(true);
    expect(rankQueue({ ...input, canShoot: () => false }).ground)
      .toEqual([{ pass: pick, canShoot: false }]);
  });

  it('keeps different targets and matches within five minutes in either direction only', () => {
    const pick = published('a', 20);
    const other = device('b', 20);
    const outside = { ...device('a', 25), closest_approach: stamp(25 * minute + 1) };
    const inputs = { ...view, launches: state([]), top5: [pick] };
    const inside = rankQueue({ ...inputs, device: [other, device('a', 15)] });
    const apart = rankQueue({ ...inputs, device: [outside, other] });
    expect(inside.ground.map(g => g.pass)).toEqual([pick, other]);
    expect(apart.ground.map(g => g.pass)).toEqual([pick, other, outside]);
  });

  it('maximizes one-to-one matches before minimizing timing error independently by target', () => {
    const first = published('a', 10);
    const second = published('a', 16);
    const middle = published('b', 11);
    const slots = rankQueue({ ...view, launches: state([]),
      top5: [second, middle, first], device: [device('a', 12), device('b', 8), device('a', 6)] });
    expect(slots.ground.map(g => g.pass)).toEqual([first, middle, second]);
  });

  it('prefers the nearest row, with the earlier approach winning exact ties', () => {
    const pick = published('a', 10);
    const before = device('a', 7);
    const tied = device('a', 13);
    const closer = device('a', 11);
    const input = { ...view, top5: [pick], launches: state([]) };
    const tie = rankQueue({ ...input, device: [tied, before] });
    const nearest = rankQueue({ ...input, device: [before, closer] });
    expect(tie.ground.map(g => g.pass)).toEqual([pick, tied]);
    expect(nearest.ground.map(g => g.pass)).toEqual([pick, before]);
  });

  it('breaks an exact published tie by the earlier approach without reusing the prediction', () => {
    const first = published('a', 10);
    const second = published('a', 16);
    const prediction = device('a', 13);
    const slots = rankQueue({ ...view, top5: [second, first], device: [prediction],
      launches: state([]), canShoot: pass => pass.provenance === 'device' });
    expect(slots.ground.map(g => g.pass)).toEqual([second, prediction]);
  });

  it('a repeated reference cannot consume the same slot or action twice', () => {
    const pick = published('a', 10);
    const prediction = device('a', 11);
    const canShoot = vi.fn(() => true);
    const slots = rankQueue({ ...view, top5: [pick, pick], device: [prediction, prediction],
      launches: state([]), canShoot });
    expect(slots.ground).toEqual([{ pass: pick, canShoot: true }]);
    expect(canShoot).toHaveBeenCalledTimes(2);
  });

  it('copies of a visible row share one slot, without displacing an eligible source', () => {
    const pick = published('a', 10);
    const next = device('b', 15);
    const early = { ...pick, nadir_distance_km: 501 };
    const duplicate = { ...pick, closest_approach: pick.closest_approach.replace('.000Z', 'Z') };
    const slots = rankQueue({ ...view, top5: [early, pick, duplicate], launches: state([]),
      device: [next, { ...next }, device('a', 11)] });
    expect(slots.ground.map(g => g.pass)).toEqual([pick, next]);
    expect(slots.ground[0]!.pass).toBe(pick);
  });

  it('Upcoming keeps published matches even when only a device prediction is actionable', () => {
    const p = published('personal:test:p', 180, 20);
    const q = published('personal:test:q', 200, 80);
    const first = device('personal:test:a', 95);
    const last = device('personal:test:b', 7 * 1440 - 1);
    const picks = rankUpcoming({
      ...view, filter: 'mine', published: [p, q, published('shared', 140, 100)],
      device: [last, device(p.target_id, 185), first, device('shared-two', 105)],
      canShoot: pass => pass.provenance === 'device',
    });
    expect(picks.map(g => g.pass)).toEqual([q, p, first, last]);
    expect(picks.map(g => g.canShoot)).toEqual([false, false, true, true]);
    expect(picks[2]!.pass.provenance).toBe('device');
  });
});
