import type { TileLayerId } from './types';

export const products = {
  'gibs-blue-marble': 'blue-marble-baseline',
  'gibs-black-marble': 'black-marble-2016-baseline',
  'natural-earth-coastline': 'natural-earth-lines-labels',
} as const;

export type BaselineLayer = keyof typeof products;
declare const __IOS_BASEMAP__: {
  templates: Record<BaselineLayer, string>;
  credit: string;
  blueCredit: string;
};

export const mapProtocol = 'snap-map';
const prefix = mapProtocol + '://';
const vector = products['natural-earth-coastline'] + '.geojson';
const image = /^(blue-marble-baseline|black-marble-2016-baseline)\/([0-5])\/(0|[1-9]\d?)\/(0|[1-9]\d?)\.png$/;

export function baselineMap() {
  return __IOS_BASEMAP__;
}

export function tileTemplate(layer: 'gibs-blue-marble' | 'gibs-black-marble') {
  return baselineMap().templates[layer];
}

/** Only reviewed, off-line templates become routes. MapLibre supplies XYZ. */
export function baselineUrl(layer: TileLayerId, upstream: string) {
  if (!Object.hasOwn(products, layer) || baselineMap().templates[layer as BaselineLayer] !== upstream) {
    throw new Error('Unavailable map layer');
  }
  return prefix + (layer === 'natural-earth-coastline' ? vector : products[layer as BaselineLayer] + '/{z}/{x}/{y}.png');
}

export async function readMap(url: string, read: (path: string) => Promise<string>) {
  if (typeof url !== 'string' || !url.startsWith(prefix)) throw new Error('Unavailable map path');
  const path = url.slice(prefix.length);
  if (path === vector) return new Response(await read(path), { headers: { 'Content-Type': 'application/geo+json' } });
  const match = image.exec(path);
  if (!match || Number(match[3]) >= 2 ** Number(match[2]) || Number(match[4]) >= 2 ** Number(match[2])) {
    throw new Error('Unavailable map tile');
  }
  const bytes = Uint8Array.from(atob(await read(path)), c => c.charCodeAt(0));
  if (bytes.length < 24 || new DataView(bytes.buffer).getUint32(0) !== 0x89504e47) throw new Error('Invalid map tile');
  return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
}
