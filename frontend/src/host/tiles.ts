import table from './tile-layers.json' with { type: 'json' };
import type { TileLayerId, TilePolicy } from './types';

export type TileLayer = {
  id: TileLayerId;
  upstream: string;
  attribution: string;
  maxzoom: number;
  policy: TilePolicy;
};

const POLICIES = new Set<TilePolicy>(['baseline', 'earth-pack', 'detail', 'durable', 'session', 'online']);
const IDS = new Set<TileLayerId>([
  'esri-dark', 'esri-imagery', 'esri-labels', 'gibs-true-color', 'gibs-blue-marble',
  'gibs-black-marble', 'gibs-geo-ir', 'realearth-geo-ir', 'fcst-clouds', 'natural-earth-coastline',
]);

function parseLayers(raw: unknown): TileLayer[] {
  if (!raw || typeof raw !== 'object' || !('layers' in raw) || !Array.isArray(raw.layers)) {
    throw new Error('tile-layers.json');
  }
  return raw.layers.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('tile-layers.json row');
    const record = row as Record<string, unknown>;
    const id = record.id;
    const upstream = record.upstream;
    const attribution = record.attribution;
    const maxzoom = record.maxzoom;
    const policy = record.policy;
    if (typeof id !== 'string' || !IDS.has(id as TileLayerId)) throw new Error(`tile-layers.json id ${String(id)}`);
    if (typeof upstream !== 'string' || typeof attribution !== 'string') throw new Error('tile-layers.json upstream');
    if (typeof maxzoom !== 'number' || typeof policy !== 'string' || !POLICIES.has(policy as TilePolicy)) {
      throw new Error('tile-layers.json policy');
    }
    return { id: id as TileLayerId, upstream, attribution, maxzoom, policy: policy as TilePolicy };
  });
}

export const TILE_LAYERS: readonly TileLayer[] = parseLayers(table);

const SLOT = /\{([a-z]+)\}/g;

export function tileLayer(id: TileLayerId): TileLayer {
  const layer = TILE_LAYERS.find((row) => row.id === id);
  if (!layer) throw new Error(`unknown tile layer ${id}`);
  return layer;
}

export function tileTemplate(id: TileLayerId): string {
  return tileLayer(id).upstream;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function templateAgrees(template: string, upstream: string): boolean {
  if (upstream === template) return true;
  const pattern = template.split(SLOT).map((part, index) => {
    if (index % 2 === 0) return escapeRegExp(part);
    if (part === 'z' || part === 'x' || part === 'y') return `\\{${part}\\}`;
    return '[^/&#?{}]+';
  }).join('');
  return new RegExp(`^${pattern}$`).test(upstream);
}

export function catalogueTileUrl(id: TileLayerId, upstream: string): string {
  if (!templateAgrees(tileTemplate(id), upstream)) {
    throw new Error(`tile template for ${id} is outside the catalogue`);
  }
  return upstream;
}
