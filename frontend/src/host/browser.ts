import { probeConnectivity } from '../network-probe';
import type { CalibPayload } from '../types';
import { drainOutbox, enqueue, count, list } from './outbox-store';
import { clearSnapshot, readSnapshot, writeSnapshot } from './snapshot-store';
import { catalogueTileUrl } from './tiles';
import type { Host, TileLayerId } from './types';

export const browserHost: Host = {
  kind: 'browser',
  capabilities: new Set(['plans.v1', 'tiles.v1']),
  request(path, init) {
    return fetch(path, init);
  },
  online(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  },
  probe(): Promise<boolean> {
    return probeConnectivity();
  },
  on(event, cb) {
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
    drain: (baseUrl?: string) => drainOutbox(baseUrl),
    list,
  },
  tileUrl(layer: TileLayerId, upstream: string): string {
    return catalogueTileUrl(layer, upstream);
  },
};
