import { tileTemplate } from './tiles';

const GIBS = tileTemplate('gibs-geo-ir').split('{layer}')[0]!;
const IMAGE = tileTemplate('realearth-geo-ir').split('{product}')[0]!;
const LATEST = 'https://realearth.ssec.wisc.edu/api/latest?products=';

/** Only the two external IR providers may bypass same-origin Host requests. */
export const fetchGeoIR: typeof fetch = (input, init) => {
  if (typeof input !== 'string' || ![GIBS, IMAGE, LATEST].some((prefix) => input.startsWith(prefix))) {
    throw new Error('unknown geo-ir provider');
  }
  return fetch(input, init);
};
