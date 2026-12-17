import type { CalibPayload } from '../types';
import type { Host, HostStartup, TileLayerId } from './types';

export type HostRequestInit = RequestInit;

export type StringFetch = (input: string, init?: HostRequestInit) => Promise<Response>;

/** The only surface shared callers use. The browser and iOS adapters are installed at startup. */
export interface HostPort {
  readonly fileExport?: Host['fileExport'];
  startup?(): Promise<HostStartup>;
  readonly capabilities: ReadonlySet<string>;
  request(path: string, init?: HostRequestInit): Promise<Response>;
  online(): boolean;
  probe(): Promise<boolean>;
  snapshot: Host['snapshot'];
  outbox: {
    enqueue(payload: CalibPayload): Promise<void>;
    submit(payload: CalibPayload, baseUrl?: string): Promise<{ ok: true } | { ok: false; reason: string }>;
    count(): number;
    drain(baseUrl?: string): Promise<number>;
    list(): CalibPayload[];
  };
  tileUrl(layer: TileLayerId, upstream: string): string;
  on(event: 'plan-installed' | 'connectivity' | 'foreground' | 'memory-warning', cb: () => void): () => void;
}

const HOST_FACTORY = '__opdHostFactory';

type GlobalHost = typeof globalThis & { __opdHostFactory?: () => HostPort };

let port: HostPort | null = null;

export function installHost(next: Host): void {
  port = next;
  (globalThis as GlobalHost)[HOST_FACTORY] = () => next;
}

const PORT_FIELDS = new Set<string>(['capabilities', 'fileExport', 'startup', 'request', 'online', 'probe', 'snapshot', 'outbox', 'tileUrl', 'on']);

function seamHost(host: Host | HostPort): HostPort {
  return new Proxy(host, {
    get(target, prop, receiver) {
      if (prop === 'kind') throw new Error('host.kind is read outside the seam');
      if (typeof prop === 'symbol' || !PORT_FIELDS.has(prop)) return undefined;
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      return typeof prop === 'string' && (prop === 'kind' || PORT_FIELDS.has(prop)) && prop in target;
    },
  }) as HostPort;
}

export function installedHost(): HostPort {
  const fromFactory = (globalThis as GlobalHost)[HOST_FACTORY]?.();
  if (fromFactory) port = fromFactory;
  if (!port) throw new Error('host is not installed');
  return seamHost(port);
}

export function hasMapSatellites(): boolean {
  return installedHost().capabilities.has('map-satellites.v1');
}

export function hostRequest(path: string, init?: HostRequestInit): Promise<Response> {
  return installedHost().request(path, init);
}

export function hostTileUrl(layer: TileLayerId, upstream: string): string {
  return installedHost().tileUrl(layer, upstream);
}

export function sameOriginFetch(input: string, init?: HostRequestInit): Promise<Response> {
  if (typeof input !== 'string') throw new TypeError('sameOriginFetch accepts a string URL');
  return hostRequest(input, init);
}
