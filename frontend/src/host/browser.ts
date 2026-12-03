import { probeConnectivity } from '../network-probe';
import { browserRequest } from './request';
import type { CalibPayload } from '../types';
import type { Host, HostEvent, HostRequestInit, TileLayerId } from './types';
import { drainOutbox, enqueue, count, list } from './outbox-store';
import { clearSnapshot, readSnapshot, writeSnapshot } from './snapshot-store';
import { catalogueTileUrl } from './tiles';

export const browserHost: Host = {
  kind: 'browser',
  capabilities: new Set(['plans.v1', 'tiles.v1']),
  request(path: string, init?: HostRequestInit): Promise<Response> {
    return browserRequest(path, init);
  },
  online(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  },
  probe(): Promise<boolean> {
    return probeConnectivity();
  },
  on(event: HostEvent, cb: () => void): () => void {
    if (event !== 'connectivity' || typeof window === 'undefined') return () => {};
    const listener = () => cb();
    window.addEventListener('online', listener);
    window.addEventListener('offline', listener);
    return () => {
      window.removeEventListener('online', listener);
      window.removeEventListener('offline', listener);
    };
  },
  snapshot: {
    read: () => readSnapshot(),
    write: (snapshot) => writeSnapshot(snapshot),
    clear: () => clearSnapshot(),
  },
  outbox: {
    enqueue(payload: CalibPayload): Promise<void> {
      enqueue(payload);
      return Promise.resolve();
    },
    count,
    drain: () => drainOutbox(),
    list,
  },
  tileUrl(layer: TileLayerId, upstream: string): string {
    return catalogueTileUrl(layer, upstream);
  },
};
