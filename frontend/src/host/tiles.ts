import table from './browser-tile-templates.json' with { type: 'json' };
import type { TileLayerId, TilePolicy } from './types';

export type BrowserTileTemplate = {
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

export function parseBrowserTemplates(raw: unknown): BrowserTileTemplate[] {
  if (!raw || typeof raw !== 'object' || !('layers' in raw) || !Array.isArray(raw.layers)) {
    throw new Error('browser-tile-templates.json');
  }
  const missing = new Set(IDS);
  const templates = raw.layers.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('browser-tile-templates.json row');
    const record = row as Record<string, unknown>;
    if ('enabled_on_ios' in record || 'bundling_allowed' in record || 'storage_policy' in record) {
      throw new Error('product rights in browser-tile-templates.json');
    }
    const id = record.id;
    const upstream = record.upstream;
    const attribution = record.attribution;
    const maxzoom = record.maxzoom;
    const policy = record.policy;
    if (typeof id !== 'string' || !missing.delete(id as TileLayerId)) throw new Error(`browser-tile-templates.json id ${String(id)}`);
    if (typeof upstream !== 'string' || typeof attribution !== 'string') throw new Error('browser-tile-templates.json upstream');
    if (typeof maxzoom !== 'number' || typeof policy !== 'string' || !POLICIES.has(policy as TilePolicy)) {
      throw new Error('browser-tile-templates.json policy');
    }
    return { id: id as TileLayerId, upstream, attribution, maxzoom, policy: policy as TilePolicy };
  });
  if (missing.size) throw new Error(`browser-tile-templates.json missing ${[...missing].join(', ')}`);
  return templates;
}

export const TILE_LAYERS: readonly BrowserTileTemplate[] = parseBrowserTemplates(table);

const SLOT = /\{([a-z]+)\}/g;

export function tileLayer(id: TileLayerId): BrowserTileTemplate {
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

function tilePattern(template: string, mode: 'template' | 'filled'): RegExp {
  const pattern = template.split(SLOT).map((part, index) => {
    if (index % 2 === 0) return escapeRegExp(part);
    const slot = `\\{${part}\\}`;
    if (part === 'z' || part === 'x' || part === 'y') {
      return mode === 'filled' ? '-?[0-9]+' : slot;
    }
    return '[^/&#?{}]+';
  }).join('');
  return new RegExp(`^${pattern}$`);
}

export function templateAgrees(template: string, upstream: string): boolean {
  return upstream === template || tilePattern(template, 'template').test(upstream);
}

const VENDOR_TILE_TOKEN = /\{(?:prefix|z|x|y|ratio|quadkey|bbox-epsg-3857)\}/;

const RASTER_CATALOGUE = TILE_LAYERS.map(({ id, upstream }) => ({
  kind: id === 'gibs-geo-ir' || id === 'realearth-geo-ir' ? 'geo-ir' : 'direct',
  upstream,
  template: tilePattern(upstream, 'template'),
  filled: tilePattern(upstream, 'filled'),
}));

function withoutVendorScheme(tile: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(tile);
  if (!scheme || /^https?$/i.test(scheme[1] ?? '')) return tile;
  return tile.slice(scheme[0].length);
}

export function assertCatalogueTiles(tiles: readonly string[], kind: 'direct' | 'geo-ir'): void {
  for (const tile of tiles) {
    const raw = withoutVendorScheme(tile);
    const query = raw.indexOf('?');
    const body = query === -1 || VENDOR_TILE_TOKEN.test(raw.slice(query)) ? raw : raw.slice(0, query);
    const known = RASTER_CATALOGUE.some((layer) => layer.kind === kind && (
      layer.upstream === body || layer.template.test(body) || (kind === 'direct' && layer.filled.test(body))
    ));
    if (!known) throw new Error('tile template outside the catalogue for this source (direct or geo-ir)');
  }
}

export function catalogueTileUrl(id: TileLayerId, upstream: string): string {
  if (!templateAgrees(tileTemplate(id), upstream)) {
    throw new Error(`tile template for ${id} is outside the catalogue`);
  }
  return upstream;
}
