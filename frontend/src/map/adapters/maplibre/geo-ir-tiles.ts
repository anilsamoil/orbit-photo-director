import { addProtocol, AJAXError } from 'maplibre-gl';

import { GEO_IR_SOURCES, GEO_IR_TILE_PROTOCOL, geoIRSourceForCoveringTile } from '../../../tile-precache';

export function fillGeoIRUpstream(template: string, z: string, x: string, y: string): string {
  return template.replaceAll('{z}', z).replaceAll('{x}', x).replaceAll('{y}', y);
}

export function readGeoIRTileRequest(url: string): { sourceId: string; z: number; x: number; y: number; upstream: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url.replace(`${GEO_IR_TILE_PROTOCOL}://`, 'http://geo-ir.invalid/'));
  } catch {
    return null;
  }
  const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
  if (parts.length !== 4) return null;
  const [sourceId, z, x, y] = parts;
  const upstream = parsed.searchParams.get('u');
  if (!sourceId || z === undefined || x === undefined || y === undefined || !upstream) return null;
  if (!/^\d+$/.test(z) || !/^-?\d+$/.test(x) || !/^-?\d+$/.test(y)) return null;
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstream);
  } catch {
    return null;
  }
  if (upstreamUrl.protocol !== 'https:' && upstreamUrl.protocol !== 'http:') return null;
  return { sourceId, z: Number(z), x: Number(x), y: Number(y), upstream };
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
    const canonicalY = ((request.y % n) + n) % n;
    const owner = geoIRSourceForCoveringTile({ z: request.z, x: canonicalX, y: canonicalY });
    if (!owner) throw new Error('geo-ir tile is outside the disk');
    if (owner.id !== request.sourceId) {
      throw new AJAXError(404, 'geo-ir tile belongs to another satellite', params.url, new Blob());
    }
    const upstream = fillGeoIRUpstream(request.upstream, String(request.z), String(canonicalX), String(canonicalY));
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
