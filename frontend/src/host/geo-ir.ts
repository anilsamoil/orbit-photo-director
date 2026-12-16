import { hostKind, iosMapRequest, iosTileRequest, productEnabled, readSessionTile } from './catalogue';
import { tileTemplate } from './tiles';
import {
  GEO_IR_SOURCES,
  GIBS_IR_PROBE_QUERY,
  fillTileUrl,
  floorTo10MinIso,
  gibsGeoIRProbeTile,
  gibsGeoIRUrl,
} from '../tile-precache';

const GIBS = tileTemplate('gibs-geo-ir').split('{layer}')[0]!;
const IMAGE = tileTemplate('realearth-geo-ir').split('{product}')[0]!;
const LATEST = 'https://realearth.ssec.wisc.edu/api/latest?products=';

function isIosProbe(url: string): boolean {
  const time = /\/default\/([^/]+)\//.exec(url)?.[1];
  if (!time || !Number.isFinite(Date.parse(time)) || floorTo10MinIso(Date.parse(time)) !== time) return false;
  return GEO_IR_SOURCES.some((source) => {
    if (source.feed !== 'gibs' || !productEnabled(source.layer, 'ios')) return false;
    const { z, x, y } = gibsGeoIRProbeTile(source.subLon);
    const tile = fillTileUrl(gibsGeoIRUrl(source.layer, time), z, x, y);
    return url === tile + '?' + GIBS_IR_PROBE_QUERY && iosTileRequest(tile, 'ios') !== null;
  });
}

/** Probe URLs have a query marker that is never admitted for painted imagery. */
export const fetchGeoIR: typeof fetch = (input, init) => {
  if (typeof input !== 'string' || ![GIBS, LATEST].some((prefix) => input.startsWith(prefix))) {
    throw new Error('unknown geo-ir provider');
  }
  if (hostKind() === 'ios') {
    if (init?.cache !== 'no-store' || !isIosProbe(input)) throw new Error('geo-ir probe not admitted');
    return fetch(input, { cache: 'no-store', signal: init.signal });
  }
  return fetch(input, init);
};

/** Admission happens on the concrete owner URL, after coordinate substitution. */
export const fetchGeoIRTile: typeof fetch = async (input, init) => {
  if (typeof input !== 'string' || !(input.startsWith(GIBS) || input.startsWith(IMAGE))) {
    throw new Error('unknown geo-ir provider');
  }
  if (hostKind() !== 'ios') return fetch(input, init);
  const request = await iosMapRequest(input, 'Tile', 'ios');
  if (!request.url.startsWith('opdtile://')) throw new Error('expected geo-ir session product');
  let failed: Response | undefined;
  try {
    const data = await readSessionTile(request.url, init?.signal ?? undefined, async (url, options) => {
      const response = await fetch(url, options);
      if (!response.ok) failed = response;
      return response;
    });
    return new Response(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (failed && !init?.signal?.aborted) return failed;
    throw error;
  }
};
