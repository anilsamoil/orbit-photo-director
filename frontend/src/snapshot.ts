import { installedHost } from './host/facade';
import { SNAPSHOT_KEY, type IosPoolRecord, type Snapshot } from './host/snapshot-store';

export type { IosPoolRecord, Snapshot };
export { SNAPSHOT_KEY };
export { IOS_POOL_KEY } from './host/snapshot-store';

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

export function saveIosPool(record: IosPoolRecord): boolean {
  return installedHost().snapshot.writeIosPool(record);
}

export function readIosPool(): IosPoolRecord | null {
  return installedHost().snapshot.readIosPool();
}

/** A stored pool is usable only for this account, and only when it is not
 *  older than the manifest being restored. */
export function applicableIosPool(manifestVersion: string, account: string, profile = account): IosPoolRecord | null {
  const pool = readIosPool();
  if (!pool || pool.account !== account || (pool.profile ?? pool.account) !== profile) return null;
  if (pool.version < manifestVersion || (!pool.manifest && pool.version !== manifestVersion)) return null;
  return pool;
}
