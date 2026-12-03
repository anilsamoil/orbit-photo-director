import type { CalibPayload } from './types';
import { clearToken, getToken, setToken } from './host/calib-token';
import { installedHost } from './host/facade';
import { buildPayload, postCalib, shouldQueueOnStatus } from './host/outbox-replay';
import { clearQueue as clearStoredQueue, writeFor, currentContext } from './host/outbox-store';

export { buildPayload, postCalib, shouldQueueOnStatus, clearToken, getToken, setToken };

export function enqueue(p: CalibPayload): void {
  void installedHost().outbox.enqueue(p);
}

export function readQueue(): CalibPayload[] {
  return installedHost().outbox.list();
}

export function writeQueue(q: CalibPayload[]): void {
  writeFor(q, currentContext());
}

export function clearQueue(): void {
  clearStoredQueue();
}

export function queuedCalibCount(): number {
  return installedHost().outbox.count();
}

export function drainQueue(baseUrl = ''): Promise<number> {
  return installedHost().outbox.drain(baseUrl);
}

export function makeDedupeKey(p: CalibPayload): string {
  return `${p.target_id}|${p.pass_time}|${p.action}|${p.rating ?? ''}`;
}
