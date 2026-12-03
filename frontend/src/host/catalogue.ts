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
  return rows.find((layer) => {
    if (!layer.url) return false;
    const brace = layer.url.indexOf('{');
    const prefix = brace === -1 ? layer.url : layer.url.slice(0, brace);
    return prefix.length > 0 && url.startsWith(prefix);
  });
}

export function productEnabled(productId: string, host: HostKind): boolean {
  if (host === 'browser') return true;
  const matches = layers.filter((layer) => layer.url?.includes(productId));
  return matches.length > 0 && matches.every((layer) => layer.enabled_on_ios);
}

export function retainPrecacheUrl(url: string, host: HostKind): boolean {
  if (host === 'browser') return true;
  const layer = layerForUrl(url);
  if (!layer) return iosMayRequest(url, host);
  return mayPrefetch(layer) && mayPersist(layer);
}

export function iosMayRequest(url: string, host: HostKind = hostKind()): boolean {
  if (host !== 'ios') return true;
  const layer = layerForUrl(url);
  if (layer && !layer.enabled_on_ios) return false;
  return PROSE_BLOCKS.every(([marker]) => !url.includes(marker));
}
