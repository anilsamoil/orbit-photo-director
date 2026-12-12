import { installedHost } from './host/facade';
import { SNAPSHOT_KEY } from './host/snapshot-store';

export type { Snapshot } from './host/snapshot-store';
export { SNAPSHOT_KEY };

import type { Snapshot } from './host/snapshot-store';

export function saveSnapshot(snapshot: Snapshot): boolean {
  return installedHost().snapshot.write(snapshot);
}

export function readSnapshot(): Snapshot | null {
  return installedHost().snapshot.read();
}

export function snapshotAgeMinutes(nowMs: number = Date.now()): number {
  const snap = readSnapshot();
  if (!snap) return Infinity;
  return (nowMs - snap.savedAt) / 60_000;
}

export function clearSnapshot(): void {
  installedHost().snapshot.clear();
}

export const _clearSnapshotForTests = clearSnapshot;
