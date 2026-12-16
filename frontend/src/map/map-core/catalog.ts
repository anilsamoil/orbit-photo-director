export const SAT_TRACK_LAYER_PREFIX = 'sat-track-layer-';
export const SAT_TRACK_SOURCE_PREFIX = 'sat-track-';

const SAT_TRACK_SLOT = `${SAT_TRACK_LAYER_PREFIX}*`;

/** Paint order, bottom first. This tuple is the only statement of where a
 *  layer sits in the stack. A layer id that is not in it is not a LayerId,
 *  so a layer cannot exist without a paint position.
 *
 *  Every selected satellite adds one `sat-track-layer-<key>` and all of
 *  them share the one slot. */
export const LAYER_ORDER = [
  'esri-imagery-layer',
  'carto-dark-layer',
  'gibs-clouds-layer',
  'geo-ir-goes-west-layer',
  'geo-ir-goes-east-layer',
  'geo-ir-meteosat-0-layer',
  'geo-ir-meteosat-iodc-layer',
  'geo-ir-himawari-layer',
  'fcst-clouds-layer',
  'ne-coastline-layer',
  'night-lights-global-dim-layer',
  'terminator-night-fill-layer',
  'viirs-night-lights-layer',
  'lightning-layer',
  'iss-track-layer',
  'my-targets-casing',
  'my-targets-layer',
  'targets-layer',
  'terminator-line-layer',
  'subsolar-point-layer',
  'launch-hazard-fill-layer',
  'launch-hazard-outline-layer',
  'ascent-trajectory-layer',
  'ascent-pad-layer',
  'esri-labels-reference-layer',
  SAT_TRACK_SLOT,
  'lookup-pin-layer',
  'dropped-pin-layer',
] as const;

export type StaticLayerId = Exclude<(typeof LAYER_ORDER)[number], typeof SAT_TRACK_SLOT>;
export type SatTrackLayerId = `${typeof SAT_TRACK_LAYER_PREFIX}${string}`;
export type LayerId = StaticLayerId | SatTrackLayerId;

export const RASTER_SOURCE_IDS = [
  'carto-dark',
  'gibs-clouds',
  'esri-imagery',
  'viirs-night-lights',
  'geo-ir-goes-west',
  'geo-ir-goes-east',
  'geo-ir-meteosat-0',
  'geo-ir-meteosat-iodc',
  'geo-ir-himawari',
  'esri-labels-reference',
  'fcst-clouds',
] as const;

export const GEOJSON_SOURCE_IDS = [
  'ne-coastline',
  'lightning',
  'iss-track',
  'my-targets',
  'targets',
  'terminator-line',
  'terminator-night-fill',
  'subsolar-point',
  'launch-hazards',
  'ascent-trajectory',
  'ascent-pad',
  'lookup-pin',
  'dropped-pin',
] as const;

export const SOURCE_IDS = [...RASTER_SOURCE_IDS, ...GEOJSON_SOURCE_IDS] as const;

export type RasterSourceId = (typeof RASTER_SOURCE_IDS)[number];
export type SatTrackSourceId = `${typeof SAT_TRACK_SOURCE_PREFIX}${string}`;
export type GeoJsonSourceId = (typeof GEOJSON_SOURCE_IDS)[number] | SatTrackSourceId;
export type SourceId = RasterSourceId | GeoJsonSourceId;

export function isSatTrackLayer(id: string): id is SatTrackLayerId {
  return id.startsWith(SAT_TRACK_LAYER_PREFIX);
}

export function isLayerId(id: string): id is LayerId {
  return isSatTrackLayer(id) || (LAYER_ORDER as readonly string[]).includes(id);
}

/** Narrow an id read back from the map. Every layer on the map is one the
 *  app added, so anything else is a programming error worth stopping on. */
export function asLayerId(id: string): LayerId {
  if (!isLayerId(id)) throw new Error(`${id} is not in LAYER_ORDER`);
  return id;
}

export function satTrackLayerId(key: string): SatTrackLayerId {
  return `${SAT_TRACK_LAYER_PREFIX}${key}`;
}

export function satTrackSourceId(key: string): SatTrackSourceId {
  return `${SAT_TRACK_SOURCE_PREFIX}${key}`;
}

export function positionOf(id: LayerId): number {
  const slot = isSatTrackLayer(id) ? SAT_TRACK_SLOT : id;
  const at = (LAYER_ORDER as readonly string[]).indexOf(slot);
  if (at === -1) throw new Error(`${id} is not in LAYER_ORDER`);
  return at;
}

/** The layer to pass as `beforeId` so that `id` lands in its catalog
 *  position: the lowest painted layer that the catalog places above it, or
 *  `undefined` when nothing above it is painted yet and the layer belongs
 *  on top. Correct whatever order `painted` is in and whatever order the
 *  callers add layers in. */
export function beforeIdFor(id: LayerId, painted: readonly LayerId[]): LayerId | undefined {
  const at = positionOf(id);
  let best: LayerId | undefined;
  let bestAt = Number.POSITIVE_INFINITY;
  for (const other of painted) {
    const otherAt = positionOf(other);
    if (otherAt > at && otherAt < bestAt) {
      best = other;
      bestAt = otherAt;
    }
  }
  return best;
}
