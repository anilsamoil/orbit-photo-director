import { addProtocol, AJAXError } from 'maplibre-gl';

import { fetchGeoIRTile } from '../../../host/geo-ir';
import { assertCatalogueTiles } from '../../../host/tiles';
import {
  GEO_IR_SOURCES,
  GEO_IR_TILE_PROTOCOL,
  GIBS_GEO_IR_MAX_ZOOM,
  geoIROwnedTileUrl,
  geoIRSourceForCoveringTile,
  realEarthStampToIso,
  type GeoIRSource,
} from '../../../tile-precache';

type ActiveTemplate = (id: GeoIRSource['sourceId']) => string | undefined;

/** Rebuild the wrapper from the trusted source and one canonical UTC frame. */
function canonicalTemplate(source: GeoIRSource, upstream: string): string {
  const stamp = source.feed === 'realearth'
    ? /_(\d{8})_(\d{6})&x=/.exec(upstream)
    : /\/default\/(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})Z\//.exec(upstream);
  if (!stamp) throw new Error('missing geo-ir frame');
  const frame = realEarthStampToIso((stamp[1] + '.' + stamp[2]).replace(/[-:]/g, ''));
  if (!frame) throw new Error('invalid geo-ir frame');
  const template = geoIROwnedTileUrl(source, frame);
  if (!template) throw new Error('unavailable geo-ir product');
  return template;
}

export function assertRasterTiles(id: string, tiles: readonly string[]): void {
  const source = GEO_IR_SOURCES.find((item) => item.sourceId === id);
  if (!source) {
    if (tiles.some((tile) => /^geo-ir:/i.test(tile))) throw new Error('unexpected geo-ir source');
    return assertCatalogueTiles(tiles, 'direct');
  }
  const [tile] = tiles;
  if (tiles.length !== 1 || !tile) throw new Error('expected one geo-ir template');
  const upstream = new URLSearchParams(tile.slice(tile.indexOf('?') + 1)).get('u');
  if (!upstream || tile !== canonicalTemplate(source, upstream)) throw new Error('invalid geo-ir template');
  assertCatalogueTiles([upstream], 'geo-ir');
}

export function fillGeoIRUpstream(template: string, z: string, x: string, y: string): string {
  return template.replaceAll('{z}', z).replaceAll('{x}', x).replaceAll('{y}', y);
}

const RAW_GEO_IR_TILE = /^geo-ir:\/\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\?([^#]*)$/;

function safeTileInteger(text: string, negative: boolean): number | null {
  if (!(negative ? /^-?\d+$/ : /^\d+$/).test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

export function readGeoIRTileRequest(url: string): { sourceId: string; z: number; x: number; y: number; upstream: string } | null {
  const match = RAW_GEO_IR_TILE.exec(url);
  if (!match) return null;
  const [, sourceId, zText, xText, yText, query] = match;
  const z = safeTileInteger(zText ?? '', false);
  const x = safeTileInteger(xText ?? '', true);
  const y = safeTileInteger(yText ?? '', false);
  if (!sourceId || z === null || x === null || y === null) return null;
  if (z > GIBS_GEO_IR_MAX_ZOOM) return null;
  const n = 2 ** z;
  if (y >= n) return null;
  const upstream = new URLSearchParams(query ?? '').get('u');
  if (!upstream) return null;
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstream);
  } catch {
    return null;
  }
  if (upstreamUrl.protocol !== 'https:' && upstreamUrl.protocol !== 'http:') return null;
  return { sourceId, z, x, y, upstream };
}

export function createGeoIRTileHandler(fetchImpl: typeof fetch, activeTemplate?: ActiveTemplate): (
  params: { url: string },
  abortController: AbortController,
) => Promise<{ data: ArrayBuffer; cacheControl?: string | null; expires?: string | null }> {
  return async (params, abortController) => {
    if (abortController.signal.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    const request = readGeoIRTileRequest(params.url);
    if (!request) throw new Error('geo-ir tile url is missing its source or upstream');
    const named = GEO_IR_SOURCES.find((source) => source.id === request.sourceId);
    if (!named) throw new Error(`unknown geo-ir source ${request.sourceId}`);
    const n = 2 ** request.z;
    const canonicalX = ((request.x % n) + n) % n;
    const owner = geoIRSourceForCoveringTile({ z: request.z, x: canonicalX, y: request.y });
    if (!owner) throw new Error('geo-ir tile is outside the disk');
    if (owner.id !== request.sourceId) {
      throw new AJAXError(404, 'geo-ir tile belongs to another satellite', params.url, new Blob());
    }
    const template = canonicalTemplate(named, request.upstream);
    if (activeTemplate && activeTemplate(named.sourceId) !== template) throw new Error('inactive geo-ir frame');
    if (params.url !== fillGeoIRUpstream(template, String(request.z), String(request.x), String(request.y))) {
      throw new Error('invalid geo-ir request');
    }
    const upstream = fillGeoIRUpstream(request.upstream, String(request.z), String(canonicalX), String(request.y));
    const response = await fetchImpl(upstream, { signal: abortController.signal });
    if (!response.ok) {
      throw new AJAXError(response.status, response.statusText || 'geo-ir upstream failed', upstream, new Blob());
    }
    return {
      data: await response.arrayBuffer(),
      cacheControl: response.headers.get('Cache-Control'),
      expires: response.headers.get('Expires'),
    };
  };
}

export function registerGeoIRTileProtocol(activeTemplate: ActiveTemplate): void {
  addProtocol(GEO_IR_TILE_PROTOCOL, createGeoIRTileHandler(fetchGeoIRTile, activeTemplate));
}
