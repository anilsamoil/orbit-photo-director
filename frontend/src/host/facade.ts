import type { CalibPayload } from '../types';
import type { Snapshot } from './snapshot-store';
import type { TileLayerId } from './types';

export type HostRequestInit = RequestInit;

/** The only surface shared callers use. The browser and iOS adapters are installed at startup. */
export interface HostPort {
  request(path: string, init?: HostRequestInit): Promise<Response>;
  online(): boolean;
  probe(): Promise<boolean>;
  snapshot: { read(): Snapshot | null; write(snapshot: Snapshot): boolean; clear(): void };
  outbox: {
    enqueue(payload: CalibPayload, scope?: { key: string; profile?: string }): Promise<void>;
    count(): number;
    drain(baseUrl?: string): Promise<number>;
    list(): CalibPayload[];
  };
  tileUrl(layer: TileLayerId, upstream: string): string;
  layerEnabled(layer: TileLayerId): boolean;
  prefetchAllowed(layer: TileLayerId): boolean;
  cacheAdmission(layer: TileLayerId): boolean;
  on(event: 'plan-installed' | 'connectivity' | 'foreground' | 'memory-warning', cb: () => void): () => void;
}

const HOST_FACTORY = '__opdHostFactory';

type GlobalHost = typeof globalThis & { __opdHostFactory?: () => HostPort };

let port: HostPort | null = null;

export function installHost(next: HostPort): void {
  port = next;
  (globalThis as GlobalHost)[HOST_FACTORY] = () => next;
}

export function installedHost(): HostPort {
  if (!port) port = (globalThis as GlobalHost)[HOST_FACTORY]?.() ?? null;
  if (!port) throw new Error('host is not installed');
  return port;
}

export function hostRequest(path: string, init?: HostRequestInit): Promise<Response> {
  return installedHost().request(path, init);
}

export function hostTileUrl(layer: TileLayerId, upstream: string): string {
  return installedHost().tileUrl(layer, upstream);
}

export const sameOriginFetch: typeof fetch = (input, init) => {
  const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return hostRequest(path, init);
};
