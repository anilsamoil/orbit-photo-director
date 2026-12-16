import catalogue from './tile-layers.json' with { type: 'json' };

export type StoragePolicy = 'baseline' | 'earth-pack' | 'detail' | 'durable' | 'session' | 'online';
export type HostKind = 'browser' | 'ios';

export interface TileLayer {
  id: string;
  url: string | null;
  attribution: string;
  storage_policy: StoragePolicy;
  bundling_allowed: boolean;
  enabled_on_ios: boolean;
  license?: string;
  terms_url?: string;
  minzoom?: number | null;
  maxzoom?: number | null;
  notes?: string;
}

export const layers = catalogue.layers as TileLayer[];

const PROSE_BLOCKS: ReadonlyArray<readonly [string, string]> = [
  ['celestrak.org', 'no CelesTrak request'],
  ['himawari8-dl.nict.go.jp', 'himawari8-dl.nict.go.jp'],
  ['view.eumetsat.int', 'view.eumetsat.int'],
  ['msg_fes:ir108', 'msg_fes:ir108'],
  ['nominatim.openstreetmap.org', 'Omitted on iOS'],
  ['live.ariss.org', 'ARISS'],
  ['api.wheretheiss.at', 'Where The ISS At'],
];

export function hostKind(): HostKind {
  const platform = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.();
  return platform === 'ios' ? 'ios' : 'browser';
}

export function mayBundle(layer: TileLayer): boolean {
  return layer.bundling_allowed;
}

export function mayPrefetch(layer: TileLayer): boolean {
  return layer.storage_policy !== 'online';
}

export function mayPersist(layer: TileLayer): boolean {
  return layer.storage_policy === 'durable'
    || layer.storage_policy === 'detail'
    || layer.storage_policy === 'earth-pack';
}

export function sessionOnly(layer: TileLayer): boolean {
  return layer.storage_policy === 'session' && layer.bundling_allowed === false;
}

export function baselineMembers(rows: readonly TileLayer[] = layers): TileLayer[] {
  return rows.filter((layer) => layer.storage_policy === 'baseline' && layer.bundling_allowed && layer.enabled_on_ios);
}

export function layerById(id: string): TileLayer | undefined {
  return layers.find((layer) => layer.id === id);
}

// Only for describing the disabled row. The browser pins a UTC frame in the
// product name, while the reviewed image template has a separate _v field.
const MET11_IMAGE = 'https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh';

function stampedMet11Lookup(url: string): string | undefined {
  if (!url.startsWith(MET11_IMAGE + '_')) return undefined;
  const match = /^_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(&x=\d+&y=\d+&z=\d+)$/.exec(url.slice(MET11_IMAGE.length));
  if (!match || /=0\d/.test(match[7]!)) return undefined;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== iso) return undefined;
  return MET11_IMAGE + match[7] + '&_v=' + iso;
}

export function layerForUrl(url: string, rows: readonly TileLayer[] = layers): TileLayer | undefined {
  if (url.includes('{') || url.includes('}')) return undefined;
  const stamped = stampedMet11Lookup(url);
  const filled = rows.filter((layer) => {
    if (!layer.url) return false;
    const descriptive = stamped && layer.id === 'realearth-meteosat-ir' && !layer.enabled_on_ios;
    const tile = filledTile(descriptive ? stamped : url, layer.url);
    return tile !== undefined && zoomFits(layer, tile.z);
  });
  if (filled.length) return filled.length === 1 ? filled[0] : undefined;
  return rows.find((layer) => layer.url !== null && layer.url === url);
}

export function tileMayPersist(url: string, host: HostKind = hostKind()): boolean {
  if (host !== 'ios') return true;
  const layer = layerForUrl(url);
  if (!layer || !layer.enabled_on_ios) return false;
  return mayPersist(layer) && layer.storage_policy !== 'online' && layer.storage_policy !== 'session';
}

export interface IosTileRequest {
  url: string;
  cache?: RequestCache;
  headers?: Record<string, string>;
}

export function iosTileRequest(url: string, host: HostKind = hostKind()): IosTileRequest | null {
  if (host !== 'ios') return { url };
  const layer = layerForUrl(url);
  if (!layer || !layer.enabled_on_ios || !layer.url || filledTile(url, layer.url) === undefined) return null;
  if (layer.storage_policy === 'online' || layer.storage_policy === 'session') {
    return { url, cache: 'no-store', headers: { 'Cache-Control': 'no-store' } };
  }
  return { url };
}

const SESSION_TILES = new Map<string, { blob: Blob; at: number }>();
const SESSION_TILE_LIMIT = 8;
const SESSION_TILE_MS = 30 * 60 * 1000;

export const BLACK_MARBLE_IDS = ['black-marble-2016-baseline', 'black-marble-2016-earth-pack'] as const;

export function nightLightsTileRequest(url: string, host: HostKind = hostKind()): IosTileRequest | null {
  if (host !== 'ios') return { url };
  const layer = layerForUrl(url);
  if (!layer || !BLACK_MARBLE_IDS.includes(layer.id as typeof BLACK_MARBLE_IDS[number])) return null;
  return iosTileRequest(url, host);
}

export async function loadIosTile(
  url: string,
  host: HostKind = hostKind(),
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
  signal?: AbortSignal,
): Promise<Blob | null> {
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const request = iosTileRequest(url, host);
  if (!request) return null;
  const session = host === 'ios' && layerForUrl(url)?.storage_policy === 'session';
  if (session) {
    const hit = SESSION_TILES.get(url);
    if (hit && nowMs - hit.at < SESSION_TILE_MS) {
      SESSION_TILES.delete(url);
      SESSION_TILES.set(url, hit);
      return hit.blob;
    }
    if (hit) SESSION_TILES.delete(url);
  }
  const response = await fetchImpl(request.url, { cache: 'no-store', headers: request.headers, signal });
  if (!response.ok) return null;
  const blob = await response.blob();
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  if (session) {
    SESSION_TILES.set(url, { blob, at: nowMs });
    while (SESSION_TILES.size > SESSION_TILE_LIMIT) {
      const oldest = SESSION_TILES.keys().next().value;
      if (!oldest) break;
      SESSION_TILES.delete(oldest);
    }
  }
  return blob;
}

export async function iosMapRequest(
  url: string,
  resourceType?: string,
  host: HostKind = hostKind(),
): Promise<IosTileRequest> {
  if (host !== 'ios' || (resourceType !== undefined && resourceType !== 'Tile')) return { url };
  if (url.startsWith('viirs-alpha://')) return { url };
  const request = iosTileRequest(url, host);
  if (!request) throw new Error('tile not admitted');
  if (layerForUrl(url)?.storage_policy === 'session') {
    return { url: `opdtile://${encodeURIComponent(url)}` };
  }
  return request;
}

export interface PointCredit {
  id: string;
  label: string;
  href: string;
  licenceHref?: string;
  licenceLabel?: string;
  disclosure: string;
}

const POINT_LAYERS: Record<string, { id: string; disclosure: string }> = {
  'gfs-forecast': {
    id: 'open-meteo-gfs',
    disclosure: 'Hour sample on a 0.25 degree grid, rounded to the nearest percent.',
  },
  'open-meteo-observed': {
    id: 'open-meteo-observed',
    disclosure: 'Rounded to the nearest percent.',
  },
  gibs: {
    id: 'gibs-modis-cloud-fraction',
    disclosure: 'Observed MODIS cloud fraction for this pass.',
  },
  'geo-ir-goes-e': {
    id: 'gibs-goes-east-ir',
    disclosure: 'Observed GOES-East infrared sample for this pass.',
  },
  'geo-ir-goes-w': {
    id: 'gibs-goes-west-ir',
    disclosure: 'Observed GOES-West infrared sample for this pass.',
  },
};

export function noObservationSource(source: string | undefined): boolean {
  if (!source) return false;
  return source === 'mock' || source === 'himawari-night'
    || source.includes('nodata') || source.includes('no-obs') || source.includes('no-coverage');
}

function catalogueLabel(id: string): string {
  const layer = layerById(id);
  if (!layer) return '';
  return layer.attribution.replace(/<[^>]*>/g, '');
}

export function pointCredit(source: string | undefined): PointCredit | null {
  if (!source || noObservationSource(source)) return null;
  const mapped = POINT_LAYERS[source];
  if (!mapped) return null;
  const layer = layerById(mapped.id);
  if (!layer) return null;
  const openMeteo = mapped.id.startsWith('open-meteo');
  return {
    id: layer.id,
    label: openMeteo ? layer.attribution : catalogueLabel(mapped.id),
    href: openMeteo ? 'https://open-meteo.com/' : (layer.terms_url ?? ''),
    licenceHref: layer.terms_url,
    licenceLabel: openMeteo ? 'CC BY 4.0' : 'licence',
    disclosure: mapped.disclosure,
  };
}

export async function readSessionTile(
  protocolUrl: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
): Promise<ArrayBuffer> {
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const url = decodeURIComponent(protocolUrl.replace(/^opdtile:\/\//, ''));
  const blob = await loadIosTile(url, 'ios', fetchImpl, nowMs, signal);
  if (!blob) throw new Error('tile not admitted');
  const bytes = await blob.arrayBuffer();
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  return bytes;
}

export function appendPointCredit(parent: HTMLElement, credit: PointCredit): void {
  const node = document.createElement('p');
  node.className = 'weather-credit';
  const link = document.createElement('a');
  link.href = credit.href;
  link.textContent = credit.label;
  node.append(link);
  if (credit.licenceHref) {
    const licence = document.createElement('a');
    licence.href = credit.licenceHref;
    licence.textContent = credit.licenceLabel ?? 'licence';
    node.append(document.createTextNode(' '), licence);
  }
  node.append(document.createTextNode(` ${credit.disclosure}`));
  parent.append(node);
}

export function appendCatalogueCredit(parent: HTMLElement, id: string, disclosure: string): void {
  const layer = layerById(id);
  if (!layer) return;
  const credit = document.createElement('p');
  credit.className = 'weather-credit';
  const openMeteo = id === 'open-meteo-gfs' || id === 'open-meteo-observed' || id === 'snap-forecast-cloud';
  const home = document.createElement('a');
  home.href = openMeteo ? 'https://open-meteo.com/' : (layer.terms_url ?? '');
  home.textContent = layer.attribution;
  if (layer.terms_url) {
    const licence = document.createElement('a');
    licence.href = layer.terms_url;
    licence.textContent = layer.license?.includes('CC BY 4.0') ? 'CC BY 4.0' : 'licence';
    credit.append(home, document.createTextNode(' '), licence, document.createTextNode(` ${disclosure}`));
  } else {
    credit.append(home, document.createTextNode(` ${disclosure}`));
  }
  parent.append(credit);
}

export function catalogueTileTemplate(id: string): string {
  const url = layerById(id)?.url;
  if (!url) throw new Error(`catalogue row ${id} has no url`);
  return url;
}

export function fillCatalogueTile(id: string, z: number, x: number, y: number): string {
  return catalogueTileTemplate(id)
    .replaceAll('{z}', String(z))
    .replaceAll('{x}', String(x))
    .replaceAll('{y}', String(y));
}

export function gibsAcknowledgement(): string {
  const text = layerById('blue-marble-baseline')?.attribution ?? '';
  const marker = ' Blue Marble';
  const end = text.indexOf(marker);
  return end > 0 ? text.slice(0, end) : text;
}

const GIBS_CREDIT_IDS = new Set([
  'black-marble-2016-baseline',
  'gibs-viirs-true-color',
  'gibs-goes-east-ir',
  'gibs-goes-west-ir',
]);

export function surfaceCredit(ids: readonly string[], host: HostKind): string {
  if (host !== 'ios') return '';
  const parts = ids
    .map((id) => layerById(id)?.attribution ?? '')
    .filter((text) => text.length > 0);
  if (ids.some((id) => GIBS_CREDIT_IDS.has(id))) {
    const acknowledgement = gibsAcknowledgement();
    if (acknowledgement && !parts.some((part) => part.includes(acknowledgement))) {
      parts.push(acknowledgement);
    }
  }
  return parts.join(' ');
}

export function shownAttribution(id: string, browserText: string, host: HostKind = hostKind()): string {
  const credit = surfaceCredit([id], host);
  return credit || browserText;
}

export function admittedTileUrl(url: string, host: HostKind = hostKind()): string {
  const request = iosTileRequest(url, host);
  if (!request) throw new Error('tile not admitted');
  return request.url;
}

export type ScoreComponents = {
  p_unobstructed: number;
  regime_fit: number;
  nadir_proximity: number;
  priority_weight: number;
  tle_freshness: number;
};

export type PresentedScore =
  | { kind: 'withheld' }
  | { kind: 'missing' }
  | { kind: 'available'; score: number; components?: ScoreComponents };

export function presentedScore(pass: {
  score?: number;
  score_withheld?: boolean;
  score_components?: ScoreComponents;
  cloud_source?: string;
  lightning_source?: string;
}): PresentedScore {
  if (hostKind() === 'ios' && (
    pass.score_withheld === true
    || restrictedCloudSource(pass.cloud_source)
    || pass.lightning_source === 'blitzortung'
  )) {
    return { kind: 'withheld' };
  }
  return readScoreState(pass);
}

function finiteScore(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function scoreComponents(value: unknown): ScoreComponents | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const keys = ['p_unobstructed', 'regime_fit', 'nadir_proximity', 'priority_weight', 'tle_freshness'] as const;
  if (!keys.every((key) => finiteScore(raw[key]) !== undefined)) return undefined;
  return Object.fromEntries(keys.map((key) => [key, raw[key]])) as ScoreComponents;
}

/** A finite legacy score is admitted only when no discriminator was supplied.
 *  A present null, an unknown kind, or a malformed available state does not
 *  fall back to the raw scalar. Withholding and a restricted source win first. */
export function readScoreState(value: unknown, host: HostKind = hostKind()): PresentedScore {
  if (!value || typeof value !== 'object') return { kind: 'missing' };
  const record = value as Record<string, unknown>;
  const source = typeof record.cloud_source === 'string' ? record.cloud_source : undefined;
  const lightning = typeof record.lightning_source === 'string' ? record.lightning_source : undefined;
  if (host === 'ios' && (
    restrictedCloudSource(source)
    || lightning === 'blitzortung'
  )) {
    return { kind: 'withheld' };
  }
  if (record.score_withheld === true) return { kind: 'withheld' };
  if (!Object.prototype.hasOwnProperty.call(record, 'scoreState')) {
    const raw = finiteScore(record.score);
    if (raw === undefined) return { kind: 'missing' };
    return { kind: 'available', score: raw, components: scoreComponents(record.score_components) };
  }
  let state = record.scoreState;
  if (typeof state === 'string') {
    try { state = JSON.parse(state); } catch { return { kind: 'missing' }; }
  }
  if (state === null || typeof state !== 'object') return { kind: 'missing' };
  const kind = (state as { kind?: unknown }).kind;
  if (kind === 'withheld') return { kind: 'withheld' };
  if (kind === 'missing') return { kind: 'missing' };
  if (kind === 'available') {
    const score = finiteScore((state as { score?: unknown }).score);
    if (score === undefined) return { kind: 'missing' };
    const supplied = (state as { components?: unknown }).components;
    const components = scoreComponents(supplied);
    if (supplied !== undefined && !components) return { kind: 'missing' };
    return { kind: 'available', score, components };
  }
  return { kind: 'missing' };
}

export function restrictedCloudSource(source: string | undefined): boolean {
  if (!source) return false;
  const token = source.toLowerCase();
  return token === 'meteosat-ir108'
    || token === 'himawari-nict'
    || token.includes('nict')
    || token.includes('eumetsat');
}

export function showLaunchRows(host: HostKind): boolean {
  return host !== 'ios';
}

export function showLightningSource(source: string, host: HostKind): boolean {
  return !(host === 'ios' && source === 'blitzortung');
}

const BLITZ_FIELDS = [
  'lightning_source',
  'lightning_potential',
  'flash_rate_per_min',
  'lightning_bonus',
  'lightning_observed_at',
] as const;

export function presentPass<T extends {
  cloud_source?: string;
  cloud_fraction?: number;
  score?: number;
  p_unobstructed?: number;
  obstruction_class?: string;
  score_components?: { p_unobstructed: number };
  lightning_source?: string;
  lightning_potential?: number;
  flash_rate_per_min?: number;
  lightning_bonus?: number;
  lightning_observed_at?: string;
  score_withheld?: boolean;
  scoreState?: PresentedScore;
}>(pass: T, host: HostKind): Omit<T, 'score' | 'score_components' | 'cloud_fraction' | 'p_unobstructed' | 'obstruction_class'> & {
  scoreState: PresentedScore;
  score?: number;
  score_components?: T['score_components'];
  cloud_fraction?: number;
  p_unobstructed?: number;
  obstruction_class?: T['obstruction_class'];
  score_withheld?: boolean;
} {
  const scored = readScoreState(pass, host);
  const restrictCloud = host === 'ios' && restrictedCloudSource(pass.cloud_source);
  if (scored.kind === 'available') {
    return { ...pass, scoreState: scored, score: scored.score, score_components: scored.components as T['score_components'] };
  }
  const next: Record<string, unknown> = { ...pass, scoreState: scored };
  if (scored.kind === 'withheld') next.score_withheld = true;
  delete next.score;
  delete next.score_components;
  if (restrictCloud) {
    delete next.cloud_fraction;
    delete next.p_unobstructed;
    delete next.obstruction_class;
  }
  if (host === 'ios' && pass.lightning_source === 'blitzortung') {
    for (const field of BLITZ_FIELDS) delete next[field];
  }
  return next as Omit<T, 'score' | 'score_components' | 'cloud_fraction' | 'p_unobstructed' | 'obstruction_class'> & {
    scoreState: PresentedScore;
    score_withheld?: boolean;
    cloud_fraction?: number;
    obstruction_class?: T['obstruction_class'];
  };
}

export function ingestPasses<T extends Parameters<typeof presentPass>[0] & { target_id?: string; launch?: unknown }>(
  passes: readonly T[],
  host: HostKind = hostKind(),
): Array<ReturnType<typeof presentPass<T>>> {
  const presented = passes.map((pass) => presentPass(pass, host));
  if (host !== 'ios') return presented;
  return presented.filter((pass) => !pass.launch && !(pass.target_id ?? '').startsWith('launch:'));
}

export const QUEUE_WINDOW_MS = 90 * 60 * 1000;

const LAUNCH_STATUS_FIELDS = [
  'launches_last_successful_fetch',
  'launches_count_upcoming',
  'launches_count_ascent_eligible',
  'launches_count_pass_opportunities',
  'launches_schema_hash',
] as const;

export function presentStatus<T extends object>(status: T | null, host: HostKind = hostKind()): T | null {
  if (!status || host !== 'ios') return status;
  const next: T = { ...status };
  for (const field of LAUNCH_STATUS_FIELDS) delete (next as Record<string, unknown>)[field];
  return next;
}

export function iosQueuePasses<T extends { target_id?: string; closest_approach: string; launch?: unknown }>(
  complete: readonly T[] | null,
  nowMs: number,
): T[] | null {
  if (complete === null) return null;
  return selectIosPool(complete, nowMs).queue;
}

export function selectIosPool<T extends { target_id?: string; closest_approach: string; launch?: unknown }>(
  passes: readonly T[],
  nowMs: number,
): { queue: T[]; upcoming: T[]; map: T[] } {
  const ordered = passes
    .filter((pass) => !pass.launch && !(pass.target_id ?? '').startsWith('launch:'))
    .slice()
    .sort((a, b) => Date.parse(a.closest_approach) - Date.parse(b.closest_approach));
  const queue = ordered.filter((pass) => {
    const at = Date.parse(pass.closest_approach);
    return at > nowMs && at <= nowMs + QUEUE_WINDOW_MS;
  });
  const upcoming = ordered.filter((pass) => Date.parse(pass.closest_approach) > nowMs + QUEUE_WINDOW_MS);
  const map = ordered.filter((pass) => Date.parse(pass.closest_approach) > nowMs);
  return { queue, upcoming, map };
}

export function queueCandidates<T extends { target_id: string; closest_approach: string }>(
  ranked: readonly T[],
  wider: readonly T[],
  host: HostKind,
): T[] {
  if (host !== 'ios') return [...ranked];
  const seen = new Set<string>();
  return [...wider, ...ranked]
    .filter((pass) => {
      const key = `${pass.target_id}|${pass.closest_approach}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(a.closest_approach) - Date.parse(b.closest_approach));
}

export function presentPasses<T extends Parameters<typeof presentPass>[0]>(
  passes: readonly T[],
  host: HostKind = hostKind(),
): Array<ReturnType<typeof presentPass<T>>> {
  return passes.map((pass) => presentPass(pass, host));
}

function filledTile(url: string, template: string): { z: number; x: number; y: number } | undefined {
  const names: string[] = [];
  const pattern = template.split(/(\{[a-z]+\})/gi).map((part) => {
    const slot = part.match(/^\{([a-z]+)\}$/i);
    if (!slot) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = (slot[1] ?? '').toLowerCase();
    names.push(name);
    return name === 'z' || name === 'x' || name === 'y' ? '(\\d+)' : '([A-Za-z0-9](?:[A-Za-z0-9_:.-]|%3[Aa])*)';
  }).join('');
  const matched = new RegExp(`^${pattern}$`).exec(url);
  if (!matched) return undefined;
  const read = (name: string): number | undefined => {
    const index = names.indexOf(name);
    if (index < 0) return undefined;
    return Number(matched[index + 1]);
  };
  const z = read('z');
  const x = read('x');
  const y = read('y');
  if (z === undefined || x === undefined || y === undefined) return undefined;
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return undefined;
  const count = 2 ** z;
  if (z < 0 || z > 30 || x < 0 || y < 0 || x >= count || y >= count) return undefined;
  return { z, x, y };
}

function zoomFits(layer: TileLayer, zoom: number | undefined): boolean {
  if (zoom === undefined) return true;
  const min = layer.minzoom ?? 0;
  const max = layer.maxzoom;
  return zoom >= min && (max == null || zoom <= max);
}

export function productEnabled(productId: string, host: HostKind): boolean {
  if (host === 'browser') return true;
  const matches = layers.filter(({ url }) => {
    if (!url?.includes('{time}')) return false;
    const product = url.match(/\/best\/([^/]+)\/default\//)?.[1] ?? url.match(/[?&]products=([^&]+)/)?.[1];
    return product === productId;
  });
  return matches.length > 0 && matches.every((layer) => layer.enabled_on_ios);
}

export function retainPrecacheUrl(url: string, host: HostKind): boolean {
  if (host === 'browser') return true;
  const layer = layerForUrl(url);
  if (!layer || !layer.enabled_on_ios) return false;
  return mayPrefetch(layer) && mayPersist(layer);
}

export function iosMayRequest(url: string, host: HostKind = hostKind()): boolean {
  if (host !== 'ios') return true;
  if (stampedMet11Lookup(url)) return false;
  const layer = layerForUrl(url);
  if (layer && !layer.enabled_on_ios) return false;
  for (const row of layers) {
    if (row.enabled_on_ios || !row.url) continue;
    const token = uniqueSegment(row.url);
    if (token && url.includes(token)) return false;
  }
  return PROSE_BLOCKS.every(([marker]) => !url.includes(marker));
}

function uniqueSegment(template: string): string | undefined {
  const segments = template.split(/[/?=&]+/).filter((part) => part.length > 6 && !part.includes('{') && !part.includes(':'));
  return segments.find((part) => layers.filter((row) => row.url?.includes(part)).length === 1);
}
