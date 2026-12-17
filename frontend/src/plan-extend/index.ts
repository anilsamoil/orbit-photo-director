import { propagateIssDetailed, tleEpochMs } from '../iss-sgp4';
import { angleOffNadirDeg, greatCircleBearingDeg, greatCircleKm } from '../pin-drop';
import { greatCircleAngleDeg, subsolarPoint } from '../terminator';
import type { CuratedTarget, PassEntry, Track } from '../types';

const STEP_MS = 30_000;
const PREROLL = 600_000 / STEP_MS;
const SAMPLES = PREROLL + 7 * 86_400_000 / STEP_MS;
const AGE_BANDS = [12, 24, 48, 72, 120, 168] as const;
type Point = { lat: number; lon: number };
type Position = PassEntry['iss_at_closest'];
type Target = Pick<CuratedTarget, 'id' | 'priority' | 'regime'> & { geom: Point };
type PersonalPoint = Pick<Target, 'id' | 'priority'> & Point;

export interface DevicePlan {
  track: Track;
  startMs: number;
  targets: readonly (Target | PersonalPoint)[];
  validatedAgeHours?: typeof AGE_BANDS[number] | null;
}

export type DevicePass = Required<Pick<PassEntry,
  'target_id' | 'target_lat' | 'target_lon' | 'target_priority' | 'target_regime'
  | 'closest_approach' | 'nadir_distance_km' | 'angle_off_nadir_deg'
  | 'iss_relative_bearing_deg' | 'iss_at_closest' | 'encounter' | 'pass_regime' | 'score'
>> & {
  provenance: 'device';
  approximate: boolean;
  score_components: { regime_fit: number; nadir_proximity: number; priority_weight: number };
};

function normalize(target: Target | PersonalPoint): Target {
  const personal = !('geom' in target);
  const geom = personal ? { lat: target.lat, lon: target.lon } : target.geom;
  const regime = personal ? 'any' : target.regime;
  if (!target.id.trim() || !Number.isFinite(geom.lat) || Math.abs(geom.lat) > 90
    || !Number.isFinite(geom.lon) || Math.abs(geom.lon) > 180
    || !Number.isInteger(target.priority) || target.priority < 1 || target.priority > (personal ? 10 : 5)
    || !['day', 'night', 'terminator', 'any'].includes(regime)) {
    throw new RangeError('Invalid device pass target');
  }
  return { id: target.id, geom, regime, priority: Math.min(5, target.priority) };
}

function lighting(time: Date, point: Point): DevicePass['pass_regime'] {
  // generator/cloud.py uses whole minutes for declination and whole seconds for longitude.
  const minute = new Date(time);
  minute.setUTCSeconds(0, 0);
  const sun = subsolarPoint(minute);
  const zenith = greatCircleAngleDeg(sun.lat, sun.lon - time.getUTCSeconds() / 240, point.lat, point.lon);
  return zenith < 70 ? 'day' : zenith > 100 ? 'night' : 'terminator';
}

function relativeBearing(positions: Position[], index: number, point: Point): number {
  const from = positions[index]!;
  const to = positions[index + 1]!;
  const heading = greatCircleBearingDeg(from.lat, from.lon, to.lat, to.lon);
  const bearing = greatCircleBearingDeg(from.lat, from.lon, point.lat, point.lon);
  return (bearing - heading + 360) % 360;
}

function encounterIndex(positions: Position[], distances: Float64Array, closest: number): number | null {
  for (let i = closest; i >= 0; i--) {
    if (i < closest && distances[i]! <= distances[i + 1]!) break;
    if (angleOffNadirDeg(distances[i]!, positions[i]!.alt_km) > 60) {
      return i + 1 < closest ? i + 1 : null;
    }
  }
  return null;
}

/** Recompute from one verified track and the effective target list on every orbit change. */
export function devicePasses({ track, targets, startMs, validatedAgeHours = null }: DevicePlan): DevicePass[] {
  const epoch = tleEpochMs(track.tle);
  if (epoch === null || !Number.isFinite(epoch) || !Number.isFinite(Date.parse(track.tle_epoch))) {
    throw new RangeError('Missing or malformed orbital elements');
  }
  if (!Number.isSafeInteger(startMs) || (validatedAgeHours !== null && !AGE_BANDS.includes(validatedAgeHours))) {
    throw new RangeError('Invalid prediction window or age limit');
  }
  const points = targets.map(normalize);
  if (new Set(points.map(p => p.id)).size !== points.length) throw new RangeError('Duplicate target');
  if (!points.length) return [];
  const timeAt = (index: number) => startMs + (index - PREROLL) * STEP_MS;
  const positions: Position[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const position = propagateIssDetailed(track, timeAt(i));
    if (!position.ok) throw new RangeError('Unable to propagate orbital elements');
    positions.push({ lat: position.lat, lon: position.lon, alt_km: position.alt_km });
  }

  const passes: DevicePass[] = [];
  const distances = new Float64Array(SAMPLES);
  for (const { id, geom, priority, regime } of points) {
    for (let i = 0; i < SAMPLES; i++) {
      const position = positions[i]!;
      distances[i] = greatCircleKm(geom.lat, geom.lon, position.lat, position.lon);
    }
    for (let i = PREROLL; i + 1 < SAMPLES; i++) {
      const distance = distances[i]!;
      if (!(distance < 800 && distance < distances[i - 1]! && distance < distances[i + 1]!)) continue;
      const time = new Date(timeAt(i));
      const at = positions[i]!;
      const first = encounterIndex(positions, distances, i);
      const light = lighting(time, geom);
      const fit = regime === 'any' ? (light === 'terminator' ? 70 : 100) : regime === light ? 100 : 30;
      const proximity = 100 * Math.max(0, 1 - distance / 500);
      const weight = priority * 20;
      const ageMs = time.getTime() - epoch;
      passes.push({
        target_id: id, target_lat: geom.lat, target_lon: geom.lon,
        target_regime: regime, target_priority: priority,
        closest_approach: time.toISOString(),
        nadir_distance_km: distance,
        angle_off_nadir_deg: angleOffNadirDeg(distance, at.alt_km),
        iss_relative_bearing_deg: relativeBearing(positions, i, geom),
        iss_at_closest: at,
        encounter: first === null ? null : {
          time: new Date(timeAt(first)).toISOString(),
          off_nadir_deg: angleOffNadirDeg(distances[first]!, positions[first]!.alt_km),
          rel_bearing_deg: relativeBearing(positions, first, geom),
        },
        pass_regime: light,
        score_components: { regime_fit: fit, nadir_proximity: proximity, priority_weight: weight },
        score: fit * proximity * weight / 10_000,
        provenance: 'device',
        approximate: validatedAgeHours === null || ageMs < 0 || ageMs > validatedAgeHours * 3_600_000,
      });
    }
  }
  return passes.sort((a, b) => a.closest_approach < b.closest_approach ? -1
    : a.closest_approach > b.closest_approach ? 1 : a.target_id < b.target_id ? -1 : a.target_id > b.target_id ? 1 : 0);
}
