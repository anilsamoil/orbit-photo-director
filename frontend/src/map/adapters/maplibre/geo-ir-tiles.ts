import { addProtocol, AJAXError } from 'maplibre-gl';

import { GEO_IR_SOURCES, GEO_IR_TILE_PROTOCOL, GIBS_GEO_IR_MAX_ZOOM, geoIRSourceForCoveringTile } from '../../../tile-precache';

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

export function createGeoIRTileHandler(fetchImpl: typeof fetch = fetch): (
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

export function registerGeoIRTileProtocol(): void {
  addProtocol(GEO_IR_TILE_PROTOCOL, createGeoIRTileHandler());
}
