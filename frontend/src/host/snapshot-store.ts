import { getAccountProfile } from '../profile-session';
import type { Manifest, PassEntry, Status, Track } from '../types';

export const SNAPSHOT_KEY = 'opd-snapshot';

export interface Snapshot {
  manifest: Manifest;
  top5: PassEntry[];
  top_24h: PassEntry[];
  track: Track;
  status: Status | null;
  savedAt: number;
}

function snapshotKey(): string {
  const account = getAccountProfile();
  return account ? `${SNAPSHOT_KEY}:${account.name}` : SNAPSHOT_KEY;
}

export function writeSnapshot(snapshot: Snapshot): boolean {
  try {
    localStorage.setItem(snapshotKey(), JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

export function readSnapshot(): Snapshot | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(snapshotKey());
    if (raw === null && getAccountProfile()?.name === 'anil') {
      raw = localStorage.getItem(SNAPSHOT_KEY);
    }
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Snapshot;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.manifest || typeof parsed.manifest !== 'object') return null;
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null;
    if (!parsed.track || typeof parsed.track !== 'object') return null;
    if (!Array.isArray(parsed.top5) || !Array.isArray(parsed.top_24h)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearSnapshot(): void {
  try {
    const key = snapshotKey();
    if (key === SNAPSHOT_KEY) localStorage.removeItem(key);
    else localStorage.setItem(key, 'null');
  } catch {
    // Storage can throw in private mode. A failed clear leaves the old bytes.
  }
}
