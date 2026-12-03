/** Tile pre-caching for upcoming Queue targets (V4-P2 from Chris's
 *  2026-05-05 feedback: "the map doesn't work when you are LOS but you
 *  still get the upcoming targets").
 *
 *  Strategy: when online, after each successful refresh, fire-and-forget
 *  fetch the basemap + cloud tiles for the top-N Queue targets at a few
 *  fixed zoom levels. The SW's existing CacheFirst rules for arcgisonline +
 *  gibs.earthdata write the responses to its tile caches automatically.
 *  Next time the operator opens the Map tab during LOS over one of those
 *  targets, the wider-context tiles (z6/z8/z10) are already there.
 *
 *  Budget reasoning:
 *    - Lane F caps tile caches at 100 esri / 200 gibs entries (LRU).
 *    - Pre-caching too aggressively evicts tiles the user actually panned
 *      to. We deliberately fetch ONE tile per (zoom, target, source) — not
 *      a 3×3 grid — to leave room for natural-pan tiles in the LRU.
 *    - Top-3 targets × 3 zoom levels × 2 sources = 18 tile fetches per
 *      refresh. With manifest published hourly, that's 18 fetches/h ÷ ISS
 *      mission ~5800h = ~100K total fetches.
 *    - z6 = continent / country scale (~150 km/tile mid-lat)
 *    - z8 = regional scale (~40 km/tile)
 *    - z10 = metro scale (~10 km/tile)
 *      These cover the operator's "where is this on the planet" → "what
 *      city / region" → "specific terrain features" zoom progression.
 */

import { BLACK_MARBLE_2016_TEMPLATE, BLUE_MARBLE_TEMPLATE } from './iss-g1/lighting';
import type { PassEntry } from './types';

/** GIBS true-color tile URL pattern. {date} is replaced per render.
 *  Lives here (not map.ts) so main.ts can call it without dragging in
 *  the heavy MapLibre import. map.ts re-imports from here. */
export function gibsTrueColorUrl(dateIso: string): string {
  const layer = 'VIIRS_NOAA21_CorrectedReflectance_TrueColor';
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer}/default/${dateIso}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg`;
}

/** Yesterday's date in YYYY-MM-DD; today's GIBS product may not be
 *  published yet. Same lazy-load consideration as gibsTrueColorUrl. */
export function yesterdayIso(): string {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

export function gibsBlueMarbleUrl(): string {
  return BLUE_MARBLE_TEMPLATE;
}

/** Static VIIRS Black Marble snapshots: GIBS publishes 2012 and 2016 only.
 *  The product uses 2016, not a current annual feed. Native sensor resolution
 *  is 750 m; imagery is rendered at 500 m. The 256 px RGB tiles include an
 *  opaque navy background, removed by the local viirs-alpha protocol.
 *  Level8 is the native tile ceiling; larger map zooms add no source detail. */
export function gibsBlackMarbleUrl(yearIso: string): string {
  const layer = 'VIIRS_Black_Marble';
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer}/default/${yearIso}/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png`;
}

/** Maxzoom for the static VIIRS Black Marble composite (GIBS).
 *  Source caps at Level8; MapLibre overzooms above this with no extra fetch. */
export const VIIRS_BLACK_MARBLE_MAX_ZOOM = 8;

// Live geostationary IR. Every source whose win band meets the view is drawn
// at once. The band is the longitudes closer to that sub-satellite point than
// to any other source, clipped to the usable disk.

/** GIBS geo-IR source caps at GoogleMapsCompatible_Level6; MapLibre overzooms. */
export const GIBS_GEO_IR_MAX_ZOOM = 6;

export type GeoIRFeed = 'gibs' | 'realearth';

export type GeoIRSource = {
  readonly id: 'goes-west' | 'goes-east' | 'meteosat-0' | 'meteosat-iodc' | 'himawari';
  readonly layer: string;
  readonly label: string;
  readonly feed: GeoIRFeed;
  readonly subLon: number;
  readonly sourceId:
    | 'geo-ir-goes-west'
    | 'geo-ir-goes-east'
    | 'geo-ir-meteosat-0'
    | 'geo-ir-meteosat-iodc'
    | 'geo-ir-himawari';
  readonly layerId:
    | 'geo-ir-goes-west-layer'
    | 'geo-ir-goes-east-layer'
    | 'geo-ir-meteosat-0-layer'
    | 'geo-ir-meteosat-iodc-layer'
    | 'geo-ir-himawari-layer';
};

/** Usable IR reach from a satellite's sub-point. Past this the limb is too distorted. */
export const GEO_IR_LON_REACH_DEG = 75;
/** Geostationary IR is unusable poleward of this latitude. */
export const GEO_IR_LAT_LIMIT_DEG = 70;

export const GEO_IR_SOURCES = [
  {
    id: 'goes-west',
    layer: 'GOES-West_ABI_Band13_Clean_Infrared',
    label: 'GOES-West',
    feed: 'gibs',
    subLon: -137,
    sourceId: 'geo-ir-goes-west',
    layerId: 'geo-ir-goes-west-layer',
  },
  {
    id: 'goes-east',
    layer: 'GOES-East_ABI_Band13_Clean_Infrared',
    label: 'GOES-East',
    feed: 'gibs',
    subLon: -75,
    sourceId: 'geo-ir-goes-east',
    layerId: 'geo-ir-goes-east-layer',
  },
  {
    id: 'meteosat-0',
    layer: 'Met11-SEVIRI-FD-BAND09-enh',
    label: 'Meteosat-11',
    feed: 'realearth',
    subLon: 0,
    sourceId: 'geo-ir-meteosat-0',
    layerId: 'geo-ir-meteosat-0-layer',
  },
  {
    id: 'meteosat-iodc',
    layer: 'Met8-SEVIRI-FD-BAND09-enh',
    label: 'Meteosat IODC',
    feed: 'realearth',
    subLon: 45.5,
    sourceId: 'geo-ir-meteosat-iodc',
    layerId: 'geo-ir-meteosat-iodc-layer',
  },
  {
    id: 'himawari',
    layer: 'Himawari_AHI_Band13_Clean_Infrared',
    label: 'Himawari',
    feed: 'gibs',
    subLon: 140,
    sourceId: 'geo-ir-himawari',
    layerId: 'geo-ir-himawari-layer',
  },
] as const satisfies readonly GeoIRSource[];

export type GeoIRView = { west: number; south: number; east: number; north: number };

/** West, south, east, north. West is less than east. */
export type GeoIRBounds = readonly [number, number, number, number];

function wrapLon(lon: number): number {
  const wrapped = (((lon + 180) % 360) + 360) % 360 - 180;
  return wrapped === -180 ? -180 : wrapped;
}

function lonDelta(a: number, b: number): number {
  let d = Math.abs(a - b) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

function eastwardMid(from: number, to: number): number {
  let span = to - from;
  if (span <= 0) span += 360;
  return wrapLon(from + span / 2);
}

function sortedSources(sources: readonly GeoIRSource[]): GeoIRSource[] {
  return [...sources].sort((a, b) => a.subLon - b.subLon);
}

/** Longitude band where this source has the lowest view angle, clipped to the disk.
 *  A band that would cross the antimeridian keeps the side that holds the
 *  sub-satellite point. The leftover sliver is given to the neighbor by
 *  extending that neighbor to ±180. */
export function geoIRWinBounds(
  source: GeoIRSource,
  sources: readonly GeoIRSource[] = GEO_IR_SOURCES,
): GeoIRBounds {
  const sorted = sortedSources(sources);
  const index = sorted.findIndex((item) => item.id === source.id);
  const count = sorted.length;
  const prev = sorted[(index - 1 + count) % count]!;
  const next = sorted[(index + 1) % count]!;
  const westMid = eastwardMid(prev.subLon, source.subLon);
  const eastMid = eastwardMid(source.subLon, next.subLon);
  const crosses = westMid > eastMid;
  let west = westMid;
  let east = crosses ? 180 : eastMid;
  if (!crosses) {
    const before = sorted[(index - 2 + count) % count]!;
    const neighborWest = eastwardMid(before.subLon, prev.subLon);
    const neighborEast = westMid;
    if (neighborWest > neighborEast) west = -180;
  }
  const reachWest = source.subLon - GEO_IR_LON_REACH_DEG;
  const reachEast = source.subLon + GEO_IR_LON_REACH_DEG;
  west = Math.max(west, Math.max(-180, reachWest));
  east = Math.min(east, Math.min(180, reachEast));
  return [west, -GEO_IR_LAT_LIMIT_DEG, east, GEO_IR_LAT_LIMIT_DEG];
}

function lonIntervals(west: number, east: number): Array<readonly [number, number]> {
  if (west <= east) return [[west, east]];
  return [[west, 180], [-180, east]];
}

/** MapLibre can hand back an unwrapped copy, such as [170, 190] or [185, 200],
 *  with west still less than or equal to east. Fold that span into [-180, 180)
 *  and split it at the dateline before comparing it with a win band. */
function viewLonPieces(west: number, east: number): Array<readonly [number, number]> {
  let span = east - west;
  if (span < 0) span += 360;
  if (span >= 360) return [[-180, 180]];
  const start = wrapLon(west);
  if (span === 0) return [[start, start]];
  const pieces: Array<readonly [number, number]> = [];
  let cursor = start;
  let remaining = span;
  while (remaining > 0) {
    const room = 180 - cursor;
    if (remaining <= room) {
      pieces.push([cursor, cursor + remaining]);
      break;
    }
    pieces.push([cursor, 180]);
    remaining -= room;
    cursor = -180;
  }
  return pieces;
}

function intervalsOverlap(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

/** The source whose sub-satellite point is nearest, or null outside every disk.
 *  An exact shared meridian belongs to the western source. */
export function geoIROwner(lat: number, lon: number, sources: readonly GeoIRSource[] = GEO_IR_SOURCES): GeoIRSource | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > GEO_IR_LAT_LIMIT_DEG) return null;
  const lonN = wrapLon(lon);
  for (const source of sortedSources(sources)) {
    const [west, , east] = geoIRWinBounds(source, sources);
    if (lonN >= west && lonN <= east && lonDelta(lonN, source.subLon) <= GEO_IR_LON_REACH_DEG) return source;
  }
  return null;
}

/** Sources whose win band meets the view, west to east. A view with west greater
 *  than east crosses the antimeridian. */
export function geoIRSourcesCovering(view: GeoIRView, sources: readonly GeoIRSource[] = GEO_IR_SOURCES): GeoIRSource[] {
  if (!Number.isFinite(view.west) || !Number.isFinite(view.east) || !Number.isFinite(view.south) || !Number.isFinite(view.north)) {
    return [];
  }
  const viewLons = viewLonPieces(view.west, view.east);
  return sortedSources(sources).filter((source) => {
    const [west, south, east, north] = geoIRWinBounds(source, sources);
    if (view.north < south || view.south > north) return false;
    const bandLons = lonIntervals(west, east);
    return viewLons.some((span) => bandLons.some((band) => intervalsOverlap(span, band)));
  });
}

/** Floor an epoch to the previous 10-minute mark as a full ISO instant —
 *  the GIBS geostationary TIME dimension format ("2026-06-21T17:30:00Z"). */
export function floorTo10MinIso(ms: number): string {
  const floored = Math.floor(ms / (10 * 60_000)) * (10 * 60_000);
  return `${new Date(floored).toISOString().slice(0, 19)}Z`;
}

/** A recent, published geo-IR time for "now" — back off 30 min for the
 *  upstream processing/publish latency, floored to the 10-min grid. */
export function geoIRTimeForNow(nowMs: number = Date.now()): string {
  return floorTo10MinIso(nowMs - 30 * 60_000);
}

/** GIBS geostationary Band-13 Clean-IR tile URL for a satellite layer + time. */
export function gibsGeoIRUrl(layer: string, timeIso: string): string {
  return `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${layer}/default/${timeIso}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`;
}

/** RealEarth latest-frame probe. The stamp comes back as `YYYYMMDD.HHMMSS`.
 *  Verified live 2026-12-03: `/api/latest?products=Met11-SEVIRI-FD-BAND09-enh`
 *  and the Met8 product both returned `20261203.180000`. */
export function realEarthLatestProbeUrl(product: string): string {
  return `https://realearth.ssec.wisc.edu/api/latest?products=${encodeURIComponent(product)}&${GIBS_IR_PROBE_QUERY}`;
}

/** `20261203.180000` to a UTC instant. Null when the stamp is not that shape. */
export function realEarthStampToIso(stamp: string): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** Pinned RealEarth tile. `products=ID_YYYYMMDD_hhmmss` 404s for a missing
 *  frame. Verified live: `..._20261203_170000` differed from the 18:00Z frame,
 *  and `..._20261203_173000` returned 404. */
export function realEarthPinnedTileUrl(product: string, timeIso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(timeIso);
  const stamp = match ? `${match[1]}${match[2]}${match[3]}_${match[4]}${match[5]}${match[6]}` : '00000000_000000';
  return `https://realearth.ssec.wisc.edu/api/image?products=${product}_${stamp}&x={x}&y={y}&z={z}`;
}

/** Tile URL for a geo-IR satellite at a resolved frame. */
export function geoIRTileUrl(sat: { layer: string; feed: GeoIRFeed }, timeIso: string): string {
  return sat.feed === 'realearth'
    ? realEarthPinnedTileUrl(sat.layer, timeIso)
    : gibsGeoIRUrl(sat.layer, timeIso);
}

/** Longitude of a web-mercator tile's center. x may be outside 0..2^z-1. */
export function geoIRTileCenterLon(z: number, x: number): number {
  const n = 2 ** z;
  const wrapped = ((x % n) + n) % n;
  return (wrapped + 0.5) / n * 360 - 180;
}

/** The one source allowed to paint this tile. Center longitude decides, so a
 *  tile that straddles a seam is not shared. */
export function geoIRTileOwner(
  z: number,
  x: number,
  sources: readonly GeoIRSource[] = GEO_IR_SOURCES,
): GeoIRSource | null {
  if (!Number.isInteger(z) || z < 0 || !Number.isFinite(x)) return null;
  return geoIROwner(0, geoIRTileCenterLon(z, x), sources);
}

function mercatorLat(yUnit: number): number {
  const mercator = Math.PI * (1 - 2 * yUnit);
  return Math.atan(Math.sinh(mercator)) * 180 / Math.PI;
}

/** True when the tile's latitude span meets the geostationary disk.
 *  A tile centered past ±70° still counts when its edge crosses the limit. */
export function geoIRTileIntersectsDisk(z: number, y: number): boolean {
  if (!Number.isInteger(z) || z < 0 || !Number.isFinite(y)) return false;
  const n = 2 ** z;
  const north = mercatorLat(y / n);
  const south = mercatorLat((y + 1) / n);
  return Math.min(north, south) <= GEO_IR_LAT_LIMIT_DEG && Math.max(north, south) >= -GEO_IR_LAT_LIMIT_DEG;
}

export type GeoIRCoveringTile = { z: number; x: number; y: number; wrap?: number };

/** Owner of a tile MapLibre is requesting, or null when the tile misses the disk. */
export function geoIRSourceForCoveringTile(
  tile: GeoIRCoveringTile,
  sources: readonly GeoIRSource[] = GEO_IR_SOURCES,
): GeoIRSource | null {
  if (!geoIRTileIntersectsDisk(tile.z, tile.y)) return null;
  return geoIRTileOwner(tile.z, tile.x, sources);
}

/** Sources that own at least one covering tile, west to east. */
export function geoIRSourcesForCoveringTiles(
  tiles: readonly GeoIRCoveringTile[],
  sources: readonly GeoIRSource[] = GEO_IR_SOURCES,
): GeoIRSource[] {
  const ids = new Set<string>();
  for (const tile of tiles) {
    const owner = geoIRSourceForCoveringTile(tile, sources);
    if (owner) ids.add(owner.id);
  }
  return sources.filter((source) => ids.has(source.id));
}

/** Frame instant painted into a GIBS or pinned RealEarth tile URL.
 *  The GIBS time is often still percent-encoded inside a geo-ir request. */
export function geoIRFrameFromUrl(url: string): string | null {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    decoded = url;
  }
  const gibs = /\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\//.exec(decoded);
  if (gibs?.[1]) return gibs[1];
  const pinned = /_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:&|$)/.exec(decoded);
  if (!pinned) return null;
  return `${pinned[1]}-${pinned[2]}-${pinned[3]}T${pinned[4]}:${pinned[5]}:${pinned[6]}Z`;
}

export type GeoIRTerminalKind = 'missing' | 'empty' | 'failed';

type GeoIRAttempt = {
  id: number;
  sourceId: string;
  frame: string;
  z: number;
  x: number;
  y: number;
  /** Null until the completing event names the world copy. A canonical 404 matches every copy. */
  wrap: number | null;
};

type GeoIRFact = GeoIRAttempt & { kind: GeoIRTerminalKind | 'decoded' };

const geoIRInFlight = new Map<number, GeoIRAttempt>();
const geoIRFacts = new Map<string, GeoIRFact>();
let geoIRNextAttempt = 1;

function geoIRFactKey(attempt: Pick<GeoIRAttempt, 'sourceId' | 'frame' | 'z' | 'x' | 'y' | 'wrap'>): string {
  return `${attempt.sourceId}|${attempt.frame}|${attempt.z}|${attempt.x}|${attempt.y}|${attempt.wrap ?? '*'}`;
}

/** Start a fetch for one tile. A new attempt clears only that tile's previous failure. */
export function beginGeoIRAttempt(
  sourceId: string,
  z: number,
  x: number,
  y: number,
  wrap: number | null,
  url: string,
): number {
  const frame = geoIRFrameFromUrl(url);
  if (!frame) return 0;
  const id = geoIRNextAttempt;
  geoIRNextAttempt += 1;
  const attempt: GeoIRAttempt = { id, sourceId, frame, z, x, y, wrap };
  const key = geoIRFactKey(attempt);
  geoIRFacts.delete(key);
  for (const [oldId, old] of geoIRInFlight) {
    if (geoIRFactKey(old) === key) geoIRInFlight.delete(oldId);
  }
  geoIRInFlight.set(id, attempt);
  return id;
}

/** Record the outcome of the attempt that fetched it. A replaced attempt does not. */
export function completeGeoIRAttempt(id: number, kind: GeoIRTerminalKind): void {
  const attempt = geoIRInFlight.get(id);
  if (!attempt) return;
  geoIRInFlight.delete(id);
  geoIRFacts.set(geoIRFactKey(attempt), { ...attempt, kind });
}

/** The world copy is known once MapLibre reports the tile. Move a canonical fact onto that copy. */
export function placeGeoIRAttempt(id: number, wrap: number): void {
  const attempt = geoIRInFlight.get(id);
  if (attempt) {
    attempt.wrap = wrap;
    return;
  }
  for (const [key, fact] of geoIRFacts) {
    if (fact.id !== id || fact.wrap !== null) continue;
    geoIRFacts.delete(key);
    fact.wrap = wrap;
    geoIRFacts.set(geoIRFactKey(fact), fact);
    return;
  }
}

function factMatches(fact: GeoIRFact, sourceId: string, frame: string, z: number, x: number, y: number, wrap: number): boolean {
  return fact.sourceId === sourceId && fact.frame === frame && fact.z === z && fact.x === x && fact.y === y
    && (fact.wrap === null || fact.wrap === wrap);
}

export function geoIRTileFailed(sourceId: string, frame: string, z: number, x: number, y: number, wrap: number): boolean {
  for (const fact of geoIRFacts.values()) {
    if (!factMatches(fact, sourceId, frame, z, x, y, wrap)) continue;
    if (fact.kind === 'missing' || fact.kind === 'empty' || fact.kind === 'failed') return true;
  }
  return false;
}

export function geoIRTileDecoded(sourceId: string, frame: string, z: number, x: number, y: number, wrap: number): boolean {
  for (const fact of geoIRFacts.values()) {
    if (fact.kind === 'decoded' && factMatches(fact, sourceId, frame, z, x, y, wrap)) return true;
  }
  return false;
}

/** A decoded image. An empty or failed body does not become one. */
export function noteGeoIRDecoded(sourceId: string, z: number, x: number, y: number, wrap: number): void {
  for (const attempt of geoIRInFlight.values()) {
    if (attempt.sourceId !== sourceId || attempt.z !== z || attempt.x !== x || attempt.y !== y) continue;
    if (attempt.wrap !== null && attempt.wrap !== wrap) continue;
    if (geoIRTileFailed(sourceId, attempt.frame, z, x, y, wrap)) return;
    geoIRInFlight.delete(attempt.id);
    const decoded: GeoIRFact = { ...attempt, wrap, kind: 'decoded' };
    geoIRFacts.set(geoIRFactKey(decoded), decoded);
    return;
  }
}

/** Drop facts and in-flight attempts that are not this frame's tiles. */
export function pruneGeoIRBook(
  groups: readonly { sourceId: string; frame: string; tiles: readonly { z: number; x: number; y: number; wrap: number }[] }[],
): void {
  const keep = new Set<string>();
  for (const group of groups) {
    for (const tile of group.tiles) {
      keep.add(geoIRFactKey({ sourceId: group.sourceId, frame: group.frame, ...tile }));
      keep.add(geoIRFactKey({ sourceId: group.sourceId, frame: group.frame, z: tile.z, x: tile.x, y: tile.y, wrap: null }));
    }
  }
  for (const key of geoIRFacts.keys()) {
    if (!keep.has(key)) geoIRFacts.delete(key);
  }
  for (const [id, attempt] of geoIRInFlight) {
    const named = geoIRFactKey(attempt);
    const shared = geoIRFactKey({ ...attempt, wrap: null });
    if (!keep.has(named) && !keep.has(shared)) geoIRInFlight.delete(id);
  }
}

/** Failures for these tiles. Reading does not drop anything. */
export function geoIRTerminalsFor(
  sourceId: string,
  frame: string,
  tiles: readonly { z: number; x: number; y: number }[],
): GeoIRFact[] {
  const wanted = new Set(tiles.map((tile) => `${tile.z}:${tile.x}:${tile.y}`));
  return [...geoIRFacts.values()].filter((fact) => (
    fact.sourceId === sourceId && fact.frame === frame && fact.kind !== 'decoded' && wanted.has(`${fact.z}:${fact.x}:${fact.y}`)
  ));
}

export function resetGeoIRAttempts(): void {
  geoIRInFlight.clear();
  geoIRFacts.clear();
  geoIRNextAttempt = 1;
}

/** A map error for a tile this source owns. An ownership 404 is not one of these. */
export function recordGeoIRError(event: unknown): void {
  const record = event as {
    sourceId?: string;
    error?: { url?: string; opdAttempt?: number };
    tile?: { tileID?: { canonical?: { z?: number; x?: number; y?: number }; wrap?: number } };
  } | undefined;
  const canonical = record?.tile?.tileID?.canonical;
  const z = canonical?.z;
  const x = canonical?.x;
  const y = canonical?.y;
  const wrap = record?.tile?.tileID?.wrap ?? 0;
  const named = GEO_IR_SOURCES.find((source) => source.sourceId === record?.sourceId);
  if (named && z !== undefined && x !== undefined && y !== undefined) {
    const owner = geoIRSourceForCoveringTile({ z, x, y });
    if (owner?.id !== named.id) return;
  }
  const attemptId = record?.error?.opdAttempt;
  if (typeof attemptId === 'number') {
    placeGeoIRAttempt(attemptId, wrap);
    if (geoIRInFlight.has(attemptId)) completeGeoIRAttempt(attemptId, 'failed');
    return;
  }
  const url = record?.error?.url;
  if (!url || !named || z === undefined || x === undefined || y === undefined) return;
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return;
  const id = beginGeoIRAttempt(named.sourceId, z, x, y, wrap, url);
  if (id !== 0) completeGeoIRAttempt(id, 'failed');
}

export const GEO_IR_TILE_PROTOCOL = 'geo-ir';

/** Painted tiles go through the geo-ir protocol, which serves the upstream
 *  image only when this source owns the tile center. */
export function geoIROwnedTileUrl(source: GeoIRSource, timeIso: string): string {
  const upstream = geoIRTileUrl(source, timeIso);
  return `${GEO_IR_TILE_PROTOCOL}://${source.id}/{z}/{x}/{y}?u=${encodeURIComponent(upstream)}`;
}

export const GEO_IR_LAST_GOOD_EXPIRY_MS = 3 * 60 * 60 * 1000;

export const GIBS_IR_PROBE_QUERY = 'opdProbe=1';

export const GIBS_IR_SCAN_DEADLINE_MS = 45_000;

export function gibsHoldExpired(resolvedAtMs: number, nowMs: number): boolean {
  return nowMs - resolvedAtMs > GEO_IR_LAST_GOOD_EXPIRY_MS;
}

const GIBS_IR_PROBE_NEWEST_LAG_MIN = 20;
const GIBS_IR_PROBE_OLDEST_LAG_MIN = 90;
const GIBS_IR_PROBE_STEP_MIN = 10;

export type GeoIRLastGood = {
  timeIso: string;
  resolvedAtMs: number;
};

export type GibsIRResolution =
  | { status: 'live'; timeIso: string; lastGood: GeoIRLastGood }
  | { status: 'held'; timeIso: string; lastGood: GeoIRLastGood }
  | { status: 'unavailable' };

export function gibsIRProbeTimes(nowMs: number): string[] {
  const times: string[] = [];
  for (
    let lagMin = GIBS_IR_PROBE_NEWEST_LAG_MIN;
    lagMin <= GIBS_IR_PROBE_OLDEST_LAG_MIN;
    lagMin += GIBS_IR_PROBE_STEP_MIN
  ) {
    times.push(floorTo10MinIso(nowMs - lagMin * 60_000));
  }
  return times;
}

export function gibsGeoIRProbeTile(lon: number): { z: number; x: number; y: number } {
  const z = GIBS_GEO_IR_MAX_ZOOM;
  return { z, ...lonLatToTile(lon, 0, z) };
}

function gibsSatByLayer(layer: string): GeoIRSource | null {
  for (const sat of GEO_IR_SOURCES) {
    if (sat.feed === 'gibs' && sat.layer === layer) return sat;
  }
  return null;
}

async function gibsProbeOk(fetchImpl: typeof fetch, url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const response = await fetchImpl(`${url}?${GIBS_IR_PROBE_QUERY}`, { cache: 'no-store', signal });
    const pending = response.body?.cancel?.();
    if (pending) await pending.catch(() => undefined);
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    return response.status === 200;
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    return false;
  }
}

export async function resolveGibsGeoIRFrame(
  layer: string,
  nowMs: number,
  lastGood: GeoIRLastGood | null,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<GibsIRResolution> {
  const sat = gibsSatByLayer(layer);
  if (!sat) return { status: 'unavailable' };
  const tile = gibsGeoIRProbeTile(sat.subLon);
  for (const timeIso of gibsIRProbeTimes(nowMs)) {
    const url = fillTileUrl(gibsGeoIRUrl(layer, timeIso), tile.z, tile.x, tile.y);
    if (await gibsProbeOk(fetchImpl, url, signal)) {
      return { status: 'live', timeIso, lastGood: { timeIso, resolvedAtMs: nowMs } };
    }
  }
  if (lastGood && !gibsHoldExpired(lastGood.resolvedAtMs, nowMs)) {
    return { status: 'held', timeIso: lastGood.timeIso, lastGood };
  }
  return { status: 'unavailable' };
}

export async function resolveRealEarthGeoIRFrame(
  product: string,
  nowMs: number,
  lastGood: GeoIRLastGood | null,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<GibsIRResolution> {
  try {
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const response = await fetchImpl(realEarthLatestProbeUrl(product), { cache: 'no-store', signal });
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    if (response.status === 200) {
      const payload = await response.json() as Record<string, unknown>;
      const stamp = payload[product];
      const timeIso = typeof stamp === 'string' ? realEarthStampToIso(stamp) : null;
      if (timeIso && !gibsHoldExpired(Date.parse(timeIso), nowMs)) {
        return { status: 'live', timeIso, lastGood: { timeIso, resolvedAtMs: nowMs } };
      }
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
  }
  if (lastGood && !gibsHoldExpired(lastGood.resolvedAtMs, nowMs)) {
    return { status: 'held', timeIso: lastGood.timeIso, lastGood };
  }
  return { status: 'unavailable' };
}

/** Number of top Queue targets to pre-cache. Higher = more coverage but
 *  more LRU eviction of user-pan tiles. 3 = the imminent passes that are
 *  visible on a single Queue screen. */
export const PRECACHE_TARGET_COUNT = 3;

/** Zoom levels to pre-cache. Picked to cover continent → region → metro
 *  in a single shot. The dark basemap serves these zooms as real tiles;
 *  GIBS caps at z9 so z10 GIBS will overzoom from z9 (still cached). */
export const PRECACHE_ZOOM_LEVELS = [6, 8, 10];

const ESRI_DARK_GRAY_TILE =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';

function darkBasemapTileUrl(z: number, x: number, y: number): string {
  return fillTileUrl(ESRI_DARK_GRAY_TILE, z, x, y);
}

/** GIBS maxzoom matches the source's `maxzoom` in map.ts buildStyle().
 *  Exported so map.ts (and any future consumer) can reference the same
 *  value rather than hardcoding 9 in two places. */
export const GIBS_MAX_ZOOM = 9;

/** Convert (lon, lat) to (x, y) tile coordinates at zoom `z` using the
 *  Web Mercator (EPSG:3857) projection. Standard slippy-map formula —
 *  same one MapLibre uses internally to choose which tile URL to fetch
 *  for a given screen pixel. Pure function so it's trivially testable. */
export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  // Clamp to valid tile range — MapLibre clamps internally but we may be
  // called with edge-case coords (poles, antimeridian) where the math
  // produces n or -1.
  return {
    x: Math.max(0, Math.min(n - 1, x)),
    y: Math.max(0, Math.min(n - 1, y)),
  };
}

/** Substitute {z}/{x}/{y} into a tile URL pattern. Same templating
 *  MapLibre uses internally; kept stand-alone here so we don't pull in
 *  the heavy MapLibre import for what's a 3-replace operation. */
export function fillTileUrl(pattern: string, z: number, x: number, y: number): string {
  return pattern
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

/** Build the full set of tile URLs to pre-cache for the given passes.
 *  Exposed for testing — production code uses `precacheTilesForTargets`
 *  which also performs the fetches. Targets with non-finite coords are
 *  skipped (defensive guard against future schema drift / bad LL2 data;
 *  produces 'NaN' URLs that bypass the SW cache write but still consume
 *  fetch slots). */
export function buildPrecacheUrls(passes: PassEntry[], gibsTileUrlPattern: string): string[] {
  const urls: string[] = [];
  const top = passes.slice(0, PRECACHE_TARGET_COUNT);
  for (const p of top) {
    if (!Number.isFinite(p.target_lat) || !Number.isFinite(p.target_lon)) continue;
    for (const z of PRECACHE_ZOOM_LEVELS) {
      const { x, y } = lonLatToTile(p.target_lon, p.target_lat, z);
      urls.push(darkBasemapTileUrl(z, x, y));
      // GIBS tiles at z>maxzoom overzoom from the maxzoom tile (we set
      // the same maxzoom in map.ts). Pre-caching the source-zoom tile
      // means the overzoom path during LOS finds it cached.
      const gibsZ = Math.min(z, GIBS_MAX_ZOOM);
      const gibsTile = lonLatToTile(p.target_lon, p.target_lat, gibsZ);
      urls.push(fillTileUrl(gibsTileUrlPattern, gibsZ, gibsTile.x, gibsTile.y));
    }
  }
  return urls;
}

/** Fire-and-forget pre-cache. Returns immediately; the fetches resolve in
 *  the background. The SW's CacheFirst rules for arcgisonline + gibs write
 *  the responses to the tile caches automatically.
 *
 *  Skipped entirely when offline (no point hitting the network when it's
 *  unreachable; the SW would 404 anyway). The fetch() promises swallow
 *  individual failures — the natural pan path will retry on demand.
 *
 *  In-flight dedup: simultaneous refresh ticks (visibility-resume + the
 *  poll interval can stack) would otherwise issue duplicate fetches for
 *  the same URL. PRECACHE_INFLIGHT tracks active URLs and skips repeats.
 *
 *  Default mode (`cors`, not `no-cors`): both arcgisonline and gibs.earthdata
 *  serve `Access-Control-Allow-Origin: *`. With CORS the SW sees real
 *  status codes (not opaque 0), so cacheableResponse:[200] correctly
 *  filters out 404/429/5xx — opaque responses would have status 0 for
 *  ALL outcomes and an error tile would get cached as a "valid" tile
 *  for 7 days, bricking the map.
 *
 *  Body cancellation: opaque/cors response bodies aren't read here, so
 *  without explicit `.body.cancel()` the buffer is held until GC. With
 *  18 tiles × 25 KB per refresh that's ~450 KB held for no benefit. */
const PRECACHE_INFLIGHT = new Set<string>();

/** Fire-and-forget fetch of a tile-URL set. The SW's CacheFirst rules write
 *  the responses to the tile caches; we never read the body (cancel it to free
 *  the buffer immediately), swallow per-URL failures (natural pan retries on
 *  demand), and dedup in-flight URLs so stacked refresh ticks don't double-fetch.
 *  Shared by the per-target and world-base precachers (DRY). */
function fireAndForgetPrecache(urls: string[]): void {
  for (const url of urls) {
    if (PRECACHE_INFLIGHT.has(url)) continue;
    PRECACHE_INFLIGHT.add(url);
    fetch(url)
      .then((r) => { r.body?.cancel?.().catch(() => { /* noop */ }); })
      .catch(() => { /* swallow; pan path retries on demand */ })
      .finally(() => { PRECACHE_INFLIGHT.delete(url); });
  }
}

export function precacheTilesForTargets(
  passes: PassEntry[],
  gibsTileUrlPattern: string,
  isOnlineFn: () => boolean = () => navigator.onLine,
): void {
  if (!isOnlineFn()) return;
  if (passes.length === 0) return;
  fireAndForgetPrecache(buildPrecacheUrls(passes, gibsTileUrlPattern));
}

/** Zoom levels for the world-view base map. The map opens at z2 (center
 *  [0,0]); z0-3 cover the default world view plus the first zoom-in steps.
 *  Tile counts: z0=1, z1=4, z2=16, z3=64 = 85 dark basemap tiles total. These are
 *  precached once per session into `opd-tiles-dark-base` (30d TTL, never
 *  evicted by natural-pan LRU) so the default map ALWAYS
 *  renders offline — the per-target precache only covers z6/8/10 around the
 *  top-3 targets, never the world view the map actually opens at. */
export const WORLD_BASE_ZOOM_LEVELS = [0, 1, 2, 3] as const;

/** Build every dark basemap tile URL for the world-view zoom levels (z0-3).
 *  Exposed for testing; production uses `precacheWorldBaseTiles`. */
export function buildWorldBaseUrls(): string[] {
  const urls: string[] = [];
  for (const z of WORLD_BASE_ZOOM_LEVELS) {
    const n = 2 ** z;
    for (let x = 0; x < n; x++) {
      for (let y = 0; y < n; y++) {
        urls.push(darkBasemapTileUrl(z, x, y));
      }
    }
  }
  return urls;
}

/** Esri World Imagery tile template ({z}/{y}/{x}); matches map.ts buildStyle. */
const ESRI_IMAGERY_TILE =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

/** Build z0-3 world tiles for the SWITCHABLE layers: Esri imagery (the
 *  clouds-OFF basemap), the GIBS true-color cloud overlay, and VIIRS
 *  night-lights. buildWorldBaseUrls only covers the dark basemap, so
 *  without these the world view goes black offline the moment the operator
 *  turns clouds off, or toggles clouds/night-lights on over an area they hadn't
 *  loaded online (a hidden layer never fetches tiles). 3 layers × 85 = 255.
 *  Night-lights is fetched as its RAW GIBS Black Marble URL — the viirs-alpha
 *  protocol fetches that same upstream, so the SW cache hit serves it offline. */
export function buildWorldOverlayUrls(): string[] {
  const cloudsPattern = gibsTrueColorUrl(yesterdayIso());
  const viirsPattern = gibsBlackMarbleUrl('2016-01-01');
  const urls: string[] = [];
  for (const z of WORLD_BASE_ZOOM_LEVELS) {
    const n = 2 ** z;
    for (let x = 0; x < n; x++) {
      for (let y = 0; y < n; y++) {
        urls.push(fillTileUrl(ESRI_IMAGERY_TILE, z, x, y));
        urls.push(fillTileUrl(cloudsPattern, z, x, y));
        urls.push(fillTileUrl(viirsPattern, z, x, y));
      }
    }
  }
  return urls;
}

/** Fire-and-forget pre-cache of the world-view basemap (z0-3). Skipped when
 *  offline. Call once per session after a successful online refresh — the
 *  world tiles are static (the dark basemap never changes), so re-firing per
 *  manifest tick would be wasted work. */
export function precacheWorldBaseTiles(
  isOnlineFn: () => boolean = () => navigator.onLine,
): void {
  if (!isOnlineFn()) return;
  fireAndForgetPrecache([...buildWorldBaseUrls(), ...buildWorldOverlayUrls()]);
}

export function buildIssStaticUrls(maxZoom: number): string[] {
  const urls: string[] = [];
  for (let z = 0; z <= maxZoom; z += 1) {
    const n = 2 ** z;
    for (let x = 0; x < n; x += 1) {
      for (let y = 0; y < n; y += 1) {
        urls.push(fillTileUrl(BLUE_MARBLE_TEMPLATE, z, x, y));
        urls.push(fillTileUrl(BLACK_MARBLE_2016_TEMPLATE, z, x, y));
      }
    }
  }
  return urls;
}

export function precacheIssStaticTiles(
  isOnlineFn: () => boolean = () => navigator.onLine,
  maxZoom = 3,
): void {
  if (!isOnlineFn()) return;
  fireAndForgetPrecache(buildIssStaticUrls(maxZoom));
}

/** Test-only: clear in-flight tracking between vitest runs. */
export function _resetPrecacheInflightForTest(): void {
  PRECACHE_INFLIGHT.clear();
}
