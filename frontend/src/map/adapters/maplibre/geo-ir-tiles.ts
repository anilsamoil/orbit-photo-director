import { addProtocol, AJAXError } from 'maplibre-gl';

import { GEO_IR_SOURCES, GEO_IR_TILE_PROTOCOL, beginGeoIRAttempt, completeGeoIRAttempt, geoIRTileOwner } from '../../../tile-precache';

const TRANSPARENT_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
  137, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1, 122, 94, 171, 63, 0, 0, 0, 0, 73, 69, 78,
  68, 174, 66, 96, 130,
]);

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
    const owner = geoIRTileOwner(request.z, canonicalX);
    if (owner?.id !== request.sourceId) {
      return { data: TRANSPARENT_PNG.buffer.slice(0) };
    }
    const upstream = fillGeoIRUpstream(request.upstream, String(request.z), String(canonicalX), String(canonicalY));
    const named = GEO_IR_SOURCES.find((item) => item.id === request.sourceId);
    const attempt = named ? beginGeoIRAttempt(named.sourceId, request.z, canonicalX, canonicalY, upstream) : 0;
    const response = await fetchImpl(upstream, { signal: abortController.signal });
    if (!response.ok) {
      if (response.status === 404) completeGeoIRAttempt(attempt, 'missing');
      const failure = new AJAXError(response.status, response.statusText || 'geo-ir upstream failed', upstream, new Blob());
      (failure as AJAXError & { opdAttempt?: number }).opdAttempt = attempt;
      throw failure;
    }
    const data = await response.arrayBuffer();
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
