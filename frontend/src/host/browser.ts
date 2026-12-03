import { probeConnectivity } from '../network-probe';
import type { CalibPayload } from '../types';
import type { HostPort } from './facade';
import { drainOutbox, enqueue, enqueueIn, count, list } from './outbox-store';
import { clearSnapshot, readSnapshot, writeSnapshot } from './snapshot-store';
import { cacheAdmissionOn, catalogueTileUrl, layerEnabledOn, prefetchAllowedOn, tileLayer } from './tiles';
import type { TileLayerId } from './types';

export const browserHost: HostPort = {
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
    enqueue(payload: CalibPayload, scope?: { key: string; profile?: string }): Promise<void> {
      if (scope) enqueueIn(payload, scope);
      else enqueue(payload);
      return Promise.resolve();
    },
    count,
    drain: (baseUrl?: string) => drainOutbox(baseUrl),
    list,
  },
  tileUrl(layer: TileLayerId, upstream: string): string {
    return catalogueTileUrl(layer, upstream);
  },
  layerEnabled(layer: TileLayerId): boolean {
    return layerEnabledOn('browser', tileLayer(layer));
  },
  prefetchAllowed(layer: TileLayerId): boolean {
    return prefetchAllowedOn('browser', tileLayer(layer));
  },
  cacheAdmission(layer: TileLayerId): boolean {
    return cacheAdmissionOn('browser', tileLayer(layer));
  },
};
