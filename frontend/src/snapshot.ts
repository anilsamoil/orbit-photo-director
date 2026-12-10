import { hostKind, ingestPasses, presentStatus } from './host/catalogue';
import type { Manifest, PassEntry, Status, Track } from './types';
import { getAccountProfile } from './profile-session';

export const SNAPSHOT_KEY = 'opd-snapshot';

function snapshotKey(): string {
  const account = getAccountProfile();
  return account ? `${SNAPSHOT_KEY}:${account.name}` : SNAPSHOT_KEY;
}

/** Everything the app needs to boot a usable UI without the network.
 *  Persisted as one localStorage key so reads are O(1) and writes are atomic
 *  (the whole bundle goes in or none of it does — no torn writes between
 *  manifest and the artifacts it points at). */
export interface Snapshot {
  manifest: Manifest;
  top5: PassEntry[];
  top_24h: PassEntry[];
  track: Track;
  status: Status | null;
  ios_passes?: PassEntry[];
  /** Wall-clock ms when this snapshot was written. Drives the offline-age
   *  banner escalation (yellow >1h, orange >3h, red >12h). Never used to
   *  invalidate the snapshot — staleness is a UX signal, not a discard rule. */
  savedAt: number;
}

/** Persist the snapshot. Returns true on success, false on quota / write error.
 *  Callers should NOT block UI on the result — a failed snapshot is recoverable
 *  next tick; a thrown exception isn't. */
export function saveSnapshot(snapshot: Snapshot): boolean {
  try {
    localStorage.setItem(snapshotKey(), JSON.stringify(snapshot));
    return true;
  } catch {
    // QuotaExceededError, SecurityError (private browsing), JSON.stringify
    // throwing on cycles. None should crash the live UI.
    return false;
  }
}

/** Read the snapshot. Returns null on missing, corrupted, or schema-shape failure.
 *  Never throws — a corrupted snapshot is treated identically to no snapshot.
 *  Validates the load-bearing fields (manifest, track, top5, top_24h, savedAt)
 *  so downstream consumers like renderOfflineBanner can deref snap.track.X
 *  without needing their own null guards. */
export function readSnapshot(): Snapshot | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(snapshotKey());
    // Only the server-verified legacy owner may resume the pre-account cache.
    // Keep it intact; subsequent saves use the account's own namespace.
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
    if (hostKind() !== 'ios') return parsed;
    const sanitized: Snapshot = {
      ...parsed,
      top5: ingestPasses(parsed.top5),
      top_24h: ingestPasses(parsed.top_24h),
      status: presentStatus(parsed.status),
      ios_passes: parsed.ios_passes ? ingestPasses(parsed.ios_passes) : parsed.ios_passes,
    };
    if (JSON.stringify(sanitized) !== JSON.stringify(parsed)) saveSnapshot(sanitized);
    return sanitized;
  } catch {
    return null;
  }
}

/** Minutes since the snapshot was written. Returns Infinity if nothing saved
 *  (so callers can treat "no snapshot" as "infinitely old" in age comparisons). */
export function snapshotAgeMinutes(nowMs: number = Date.now()): number {
  const snap = readSnapshot();
  if (!snap) return Infinity;
  return (nowMs - snap.savedAt) / 60_000;
}

/** Discard the snapshot. Used as a recovery path when boot detects a
 *  corrupted snapshot AT THE CONSUMER LEVEL (e.g., readSnapshot's shape
 *  check passed but a nested field is bad). The never-discard rule
 *  applies to STALENESS — old snapshots are valuable. Corruption is a
 *  different category: an unparseable snapshot is worse than no snapshot
 *  because it can permanently brick boot.
 */
export function clearSnapshot(): void {
  try {
    const key = snapshotKey();
    if (key === SNAPSHOT_KEY) localStorage.removeItem(key);
    else localStorage.setItem(key, 'null'); // Do not resurrect a legacy cache.
  } catch {
    // ignore
  }
}

/** @deprecated use clearSnapshot — kept for the existing test imports. */
export const _clearSnapshotForTests = clearSnapshot;
