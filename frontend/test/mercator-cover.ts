import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type CoverTile = { z: number; x: number; y: number; wrap: number };

const script = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/cover-dump.mjs');
const cache = new Map<string, CoverTile[]>();

/** MapLibre coveringTiles for a camera, run outside this TypeScript program. */
export function mercatorCoveringTiles(args: {
  width: number;
  height: number;
  lng: number;
  lat: number;
  zoom: number;
}): CoverTile[] {
  const width = Math.max(1, Math.round(args.width));
  const height = Math.max(1, Math.round(args.height));
  const key = [width, height, args.lng, args.lat, args.zoom].join(',');
  const cached = cache.get(key);
  if (cached) return cached;
  const out = execFileSync(process.env.BUN_BIN ?? 'bun', [
    script,
    String(width),
    String(height),
    String(args.lng),
    String(args.lat),
    String(args.zoom),
  ], { encoding: 'utf8' });
  const tiles = JSON.parse(out) as CoverTile[];
  cache.set(key, tiles);
  return tiles;
}
