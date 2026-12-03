import {
  clearSnapshot as clearStoredSnapshot,
  readSnapshot as readStoredSnapshot,
  SNAPSHOT_KEY,
  writeSnapshot,
} from './host/snapshot-store';

export type { Snapshot } from './host/snapshot-store';
export { SNAPSHOT_KEY };

import type { Snapshot } from './host/snapshot-store';

export function saveSnapshot(snapshot: Snapshot): boolean {
  return writeSnapshot(snapshot);
}

export function readSnapshot(): Snapshot | null {
  return readStoredSnapshot();
}

export function snapshotAgeMinutes(nowMs: number = Date.now()): number {
  const snap = readSnapshot();
  if (!snap) return Infinity;
  return (nowMs - snap.savedAt) / 60_000;
}

export function clearSnapshot(): void {
  clearStoredSnapshot();
}

export const _clearSnapshotForTests = clearSnapshot;
