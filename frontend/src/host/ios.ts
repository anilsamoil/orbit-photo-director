import { nearCatalogUrl, townCatalogUrl } from '../iss-view/catalog-urls';
import { installHost } from './facade';
import { baselineUrl, readMap } from './ios-map';
import type { Host, HostStartup } from './types';

interface Pin {
  bytes: number;
  sha256: string;
}

declare const __IOS_PUBLIC__: {
  startup: Extract<HostStartup, { kind: 'public' }>;
  snapshot: Pin;
  routes: Record<string, Pin>;
  labels: [Pin, Pin];
};

interface PublicBridge {
  startup(): Promise<HostStartup>;
  snapshot(): Promise<string>;
  read(path: string): Promise<string>;
  mapAsset?(path: string): Promise<string>;
}

function unavailable(): never {
  throw new Error('Unavailable in this document');
}

async function verified(text: string, pin: Pin) {
  if (typeof text !== 'string' || text.length > pin.bytes) unavailable();
  const bytes = new TextEncoder().encode(text);
  if (bytes.length !== pin.bytes) unavailable();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
  if (hex !== pin.sha256) unavailable();
  return text;
}

export async function installPublicHost(): Promise<void> {
  const bridge = (globalThis as typeof globalThis & { __opdIOS?: PublicBridge }).__opdIOS;
  if (!bridge) unavailable();
  const startup = await bridge.startup();
  const index = __IOS_PUBLIC__;
  if (startup.kind !== 'public' || startup.snapshotVersion !== index.startup.snapshotVersion ||
    Object.keys(startup).length !== 2) unavailable();
  const snapshot = await verified(await bridge.snapshot(), index.snapshot);
  const allowed = new Map(Object.entries(index.routes));
  allowed.set(nearCatalogUrl, index.labels[0]);
  allowed.set(townCatalogUrl, index.labels[1]);
  const mapAsset = typeof bridge.mapAsset === 'function' ? bridge.mapAsset.bind(bridge) : undefined;
  const capabilities = new Set(['startup.v1']);
  if (mapAsset) capabilities.add('baseline-map.v1');
  const host: Host = {
    kind: 'ios', capabilities,
    startup: async () => ({ ...index.startup }),
    online: () => false, probe: async () => false,
    async request(path, init = {}) {
      const pin = allowed.get(path);
      if ((init.method ?? 'GET') !== 'GET' ||
          Object.keys(init).some(key => key !== 'method' && key !== 'cache')) unavailable();
      if (!pin) return mapAsset ? readMap(path, mapAsset) : unavailable();
      const body = await verified(await bridge.read(path), pin);
      return new Response(body, { headers: { 'Content-Type': 'application/json' } });
    },
    snapshot: {
      read: () => JSON.parse(snapshot), write: () => false, clear: unavailable,
      readIosPool: unavailable, writeIosPool: unavailable,
    },
    outbox: { enqueue: unavailable, submit: unavailable, count: unavailable, list: unavailable, drain: unavailable },
    tileUrl: mapAsset ? baselineUrl : unavailable, on: unavailable,
  };
  installHost(host);
}
