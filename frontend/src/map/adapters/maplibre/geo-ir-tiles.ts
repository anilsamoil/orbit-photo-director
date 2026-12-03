import { addProtocol, AJAXError } from 'maplibre-gl';

import {
  GEO_IR_SOURCES,
  GEO_IR_TILE_PROTOCOL,
  beginGeoIRAttempt,
  completeGeoIRAttempt,
  geoIRSourceForCoveringTile,
} from '../../../tile-precache';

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
  const [sourceId, z, x, y] = parsed.pathname.split('/').filter((part) => part.length > 0);
  const upstream = parsed.searchParams.get('u');
  if (!sourceId || z === undefined || x === undefined || y === undefined || !upstream) return null;
  if (!/^\d+$/.test(z) || !/^-?\d+$/.test(x) || !/^-?\d+$/.test(y)) return null;
  return { sourceId, z: Number(z), x: Number(x), y: Number(y), upstream };
}

export function createGeoIRTileHandler(fetchImpl: typeof fetch = fetch): (
  params: { url: string },
  abortController: AbortController,
) => Promise<{ data: ArrayBuffer; cacheControl?: string | null; expires?: string | null }> {
  return async (params, abortController) => {
    const request = readGeoIRTileRequest(params.url);
    if (!request) throw new Error('geo-ir tile url is missing its source or upstream');
    const n = 2 ** request.z;
    const canonicalX = ((request.x % n) + n) % n;
    const canonicalY = ((request.y % n) + n) % n;
    const owner = geoIRSourceForCoveringTile({ z: request.z, x: canonicalX, y: canonicalY });
    if (owner?.id !== request.sourceId) {
      throw new AJAXError(404, 'geo-ir tile belongs to another satellite', params.url, new Blob());
    }
    const upstream = fillGeoIRUpstream(request.upstream, String(request.z), String(canonicalX), String(canonicalY));
    const named = GEO_IR_SOURCES.find((item) => item.id === request.sourceId);
    const attempt = named
      ? beginGeoIRAttempt(named.sourceId, request.z, canonicalX, canonicalY, null, upstream)
      : 0;
    let response: Response;
    try {
      response = await fetchImpl(upstream, { signal: abortController.signal });
    } catch (error) {
      completeGeoIRAttempt(attempt, 'failed');
      throw error;
    }
    if (!response.ok) {
      completeGeoIRAttempt(attempt, response.status === 404 ? 'missing' : 'failed');
      const failure = new AJAXError(response.status, response.statusText || 'geo-ir upstream failed', upstream, new Blob());
      (failure as AJAXError & { opdAttempt?: number }).opdAttempt = attempt;
      throw failure;
    }
    let data: ArrayBuffer;
    try {
      data = await response.arrayBuffer();
    } catch (error) {
      completeGeoIRAttempt(attempt, 'failed');
      throw error;
    }
    if (data.byteLength === 0 || response.status === 204) completeGeoIRAttempt(attempt, 'empty');
    return {
      data,
      cacheControl: response.headers.get('Cache-Control'),
      expires: response.headers.get('Expires'),
    };
  };
}

export function registerGeoIRTileProtocol(): void {
  addProtocol(GEO_IR_TILE_PROTOCOL, createGeoIRTileHandler());
}
