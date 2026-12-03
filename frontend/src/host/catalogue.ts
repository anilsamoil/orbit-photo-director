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
  minzoom?: number | null;
  maxzoom?: number | null;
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

export function layerForUrl(url: string, rows: readonly TileLayer[] = layers): TileLayer | undefined {
  const zoom = zoomInUrl(url);
  return rows.find((layer) => {
    if (!layer.url) return false;
    const prefix = templatePrefix(layer.url);
    return prefix.length > 0 && url.startsWith(prefix) && zoomFits(layer, zoom);
  });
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
  if (host !== 'ios' || !/^https?:/i.test(url)) return url;
  const layer = layerForUrl(url);
  if (!layer || !layer.enabled_on_ios) throw new Error('tile not admitted');
  return url;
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

function templatePrefix(url: string): string {
  const brace = url.indexOf('{');
  return brace === -1 ? url : url.slice(0, brace);
}

function zoomInUrl(url: string): number | undefined {
  const wmts = url.match(/\/(\d+)\/(\d+)\/(\d+)\.(?:png|jpe?g)(?:$|\?)/i);
  if (wmts) return Number(wmts[1]);
  const arc = url.match(/\/tile\/(\d+)\/(\d+)\/(\d+)(?:$|\?)/);
  if (arc) return Number(arc[1]);
  const query = url.match(/[?&]z=(\d+)/);
  if (query) return Number(query[1]);
  return undefined;
}

function zoomFits(layer: TileLayer, zoom: number | undefined): boolean {
  if (zoom === undefined) return true;
  const min = layer.minzoom ?? 0;
  const max = layer.maxzoom;
  return zoom >= min && (max == null || zoom <= max);
}

export function productEnabled(productId: string, host: HostKind): boolean {
  if (host === 'browser') return true;
  const matches = layers.filter((layer) => layer.url?.includes(productId));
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
  const layer = layerForUrl(url);
  if (layer && !layer.enabled_on_ios) return false;
  return PROSE_BLOCKS.every(([marker]) => !url.includes(marker));
}
