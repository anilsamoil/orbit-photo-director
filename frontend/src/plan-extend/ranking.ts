import { selectIosPool } from '../host/catalogue';
import { isLaunchPass, queueSlots, selectLaunches } from '../launch-selectors';
import type { LaunchState } from '../launch-store';
import { filterPassesByDistance, filterRemovedCurated } from '../pass-filter';
import { sortPassesByOrder } from '../sort-pref';
import { applyTargetFilter, type QueueFilter, type TargetFilter } from '../target-filter-pref';
import type { PassEntry } from '../types';
import type { DevicePass } from './index';

type Ground = PassEntry | DevicePass;
export interface GroundPick {
  pass: Ground;
  canShoot: boolean;
}

interface View {
  nowMs: number;
  device: readonly DevicePass[];
  removedCuratedIds: readonly string[];
  distanceThresholdKm: number;
  canShoot: (pass: Ground, nowMs: number) => boolean;
}

const MATCH_MS = 5 * 60_000;
const HORIZON_MS = 7 * 86_400_000;

function eligible<T extends Ground>(
  rows: readonly T[], view: 'queue' | 'upcoming', input: View, filter: TargetFilter,
): T[] {
  // An invalid time in the sort comparator can leave two valid rows out of order.
  const within = rows.filter(row => Date.parse(row.closest_approach) <= input.nowMs + HORIZON_MS);
  const window = selectIosPool(within, input.nowMs)[view];
  const visible = filterRemovedCurated(window, input.removedCuratedIds);
  const near = filterPassesByDistance(visible, input.distanceThresholdKm);
  const seen = new Set<string>();
  return applyTargetFilter(near, filter).filter(row => {
    const key = JSON.stringify([row.provenance, row.target_id, Date.parse(row.closest_approach)]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface Matches {
  pairs: [PassEntry, DevicePass][];
  error: number;
}

function better(earlier: Matches, later: Matches): Matches {
  if (earlier.pairs.length !== later.pairs.length) {
    return earlier.pairs.length > later.pairs.length ? earlier : later;
  }
  return earlier.error <= later.error ? earlier : later;
}

// The two inputs are chronological for one target. Keep the most one-to-one
// matches, then the smallest total timing error. Exact ties keep earlier rows.
function match(published: PassEntry[], device: DevicePass[]): Matches['pairs'] {
  const empty: Matches = { pairs: [], error: 0 };
  let previous = Array<Matches>(device.length + 1).fill(empty);
  for (const pick of published) {
    const next = [empty];
    const at = Date.parse(pick.closest_approach);
    for (const [index, prediction] of device.entries()) {
      let best = better(previous[index + 1]!, next[index]!);
      const delta = Math.abs(at - Date.parse(prediction.closest_approach));
      if (delta <= MATCH_MS) {
        const prior = previous[index]!;
        best = better(best, {
          pairs: [...prior.pairs, [pick, prediction]], error: prior.error + delta,
        });
      }
      next.push(best);
    }
    previous = next;
  }
  return previous[device.length]!.pairs;
}

function ranked(
  source: readonly PassEntry[], view: 'queue' | 'upcoming', input: View, filter: TargetFilter,
): GroundPick[] {
  const published = eligible(source, view, input, filter);
  const device = eligible(input.device, view, input, filter);
  const picks = new Map<Ground, GroundPick>();
  for (const pass of [...published, ...device]) {
    picks.set(pass, { pass, canShoot: input.canShoot(pass, input.nowMs) });
  }
  const groups = new Map<string, { published: PassEntry[]; device: DevicePass[] }>();
  for (const pass of published) {
    const group = groups.get(pass.target_id) ?? { published: [], device: [] };
    group.published.push(pass);
    groups.set(pass.target_id, group);
  }
  for (const pass of device) groups.get(pass.target_id)?.device.push(pass);
  for (const group of groups.values()) {
    for (const [pick, prediction] of match(group.published, group.device)) {
      const preferDevice = view === 'queue' && !picks.get(pick)!.canShoot && picks.get(prediction)!.canShoot;
      picks.delete(preferDevice ? pick : prediction);
    }
  }
  return [...sortPassesByOrder(published, 'score'), ...device]
    .filter(pass => picks.has(pass))
    .map(pass => picks.get(pass)!);
}

export function rankQueue(input: View & {
  top5: readonly PassEntry[];
  launches: LaunchState;
  filter: QueueFilter;
}) {
  const ground = input.filter === 'launches' ? []
    : ranked(input.top5.filter(pass => !isLaunchPass(pass)), 'queue', input, input.filter);
  const launches = input.filter === 'mine' ? [] : selectLaunches(input.launches, input.nowMs, 'queue');
  return queueSlots(ground, launches);
}

export function rankUpcoming(input: View & {
  published: readonly PassEntry[];
  filter: TargetFilter;
}): GroundPick[] {
  return ranked(input.published, 'upcoming', input, input.filter);
}
