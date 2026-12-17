import type { PassEntry } from './types';

/** Fallback distance threshold (km) used when no profile is present or
 *  the profile is corrupted. Matches the ISS_HORIZON_KM used by the
 *  generator's scoring loop, so the v1 default behavior is unchanged for
 *  first-launchers. */
export const DEFAULT_DISTANCE_THRESHOLD_KM = 1500;

/** Apply the distance threshold to a passes array. Takes the threshold as
 *  an argument so the queue, the upcoming list and the map pins can share
 *  one predicate while each reads the threshold from wherever it already
 *  has it. A non-finite or non-positive threshold disables the filter.
 *
 *  A missing or non-finite nadir_distance_km means the generator could not
 *  compute it. Those passes stay in, and the card renders the
 *  missing-distance state, rather than the pass vanishing with no trace. */
export function filterPassesByDistance<T extends Pick<PassEntry, 'nadir_distance_km'>>(
  passes: T[],
  thresholdKm: number,
): T[] {
  if (!Number.isFinite(thresholdKm) || thresholdKm <= 0) return passes;
  return passes.filter((p) => {
    const d = p.nadir_distance_km;
    if (typeof d !== 'number' || !Number.isFinite(d)) return true;
    return d <= thresholdKm;
  });
}

/** Drop curated targets the operator hid. The generator drops the same
 *  ids from the published queue on its next run. Queue, Upcoming, and the
 *  map pins apply the list themselves so the card disappears on this
 *  device before that run, and on any device that has loaded the profile. */
export function filterRemovedCurated<T extends { target_id: string }>(
  passes: T[],
  removedIds: readonly string[],
): T[] {
  if (removedIds.length === 0) return passes;
  const removed = new Set(removedIds);
  return passes.filter((p) => !removed.has(p.target_id));
}
