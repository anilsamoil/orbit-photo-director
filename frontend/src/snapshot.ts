import { hostKind, ingestPasses, presentStatus } from './host/catalogue';
import type { Manifest, PassEntry, Status, Track } from './types';
import { getAccountProfile, getSignedInAccountProfile } from './profile-session';

export const SNAPSHOT_KEY = 'opd-snapshot';
export const IOS_POOL_KEY = 'opd-ios-pool';

export interface IosPoolRecord {
  version: string;
  account: string;
  profile?: string;
  manifest?: Manifest;
  state: 'ready' | 'empty' | 'unavailable';
  passes?: PassEntry[];
}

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
  ios_plan?: { version: string; account: string; state: 'ready' | 'empty' | 'unavailable' };
  /** Wall-clock ms when this snapshot was written. Drives the offline-age
   *  banner escalation (yellow >1h, orange >3h, red >12h). Never used to
   *  invalidate the snapshot — staleness is a UX signal, not a discard rule. */
  savedAt: number;
}

/** Persist the snapshot. Returns true on success, false on quota / write error.
 *  Callers should NOT block UI on the result — a failed snapshot is recoverable
 *  next tick; a thrown exception isn't. */
function sanitizeSnapshot(snapshot: Snapshot): Snapshot {
  return {
    ...snapshot,
    top5: ingestPasses(snapshot.top5),
    top_24h: ingestPasses(snapshot.top_24h),
    status: presentStatus(snapshot.status),
    ios_passes: snapshot.ios_passes ? ingestPasses(snapshot.ios_passes) : snapshot.ios_passes,
  };
}

export function takeLegacySnapshot(legacyKey: string, destinationKey: string): void {
  const raw = localStorage.getItem(legacyKey);
  if (!raw) return;
  const parsed = JSON.parse(raw) as Snapshot;
  const stored = hostKind() === 'ios' ? sanitizeSnapshot(parsed) : parsed;
  localStorage.setItem(destinationKey, JSON.stringify(stored));
  if (destinationKey !== legacyKey) localStorage.removeItem(legacyKey);
}

export function saveSnapshot(snapshot: Snapshot): boolean {
  try {
    const stored = hostKind() === 'ios' ? sanitizeSnapshot(snapshot) : snapshot;
    localStorage.setItem(snapshotKey(), JSON.stringify(stored));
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
function snapshotShape(parsed: Snapshot): boolean {
  return Boolean(parsed && typeof parsed === 'object'
    && parsed.manifest && typeof parsed.manifest === 'object'
    && typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt)
    && parsed.track && typeof parsed.track === 'object'
    && Array.isArray(parsed.top5) && Array.isArray(parsed.top_24h));
}

export function readSnapshot(): Snapshot | null {
  const destinationKey = snapshotKey();
  let sourceKey = destinationKey;
  let raw: string | null;
  try {
    raw = localStorage.getItem(sourceKey);
    if (raw === null && getAccountProfile()?.name === 'anil') {
      sourceKey = SNAPSHOT_KEY;
      raw = localStorage.getItem(sourceKey);
    }
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Snapshot;
    if (!snapshotShape(parsed)) return null;
    if (hostKind() !== 'ios') return parsed;
    const sanitized = sanitizeSnapshot(parsed);
    const text = JSON.stringify(sanitized);
    if (raw !== text) {
      try {
        localStorage.setItem(sourceKey, text);
      } catch {
        try { localStorage.removeItem(sourceKey); } catch { /* the sanitized view stays in memory */ }
        return sanitized;
      }
    }
    if (sourceKey !== destinationKey) {
      try {
        if (localStorage.getItem(destinationKey) !== text) localStorage.setItem(destinationKey, text);
        localStorage.removeItem(sourceKey);
      } catch {
        return sanitized;
      }
    }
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
    if (hostKind() === 'ios') localStorage.removeItem(poolKey());
    const key = snapshotKey();
    if (key === SNAPSHOT_KEY) localStorage.removeItem(key);
    else localStorage.setItem(key, 'null'); // Do not resurrect a legacy cache.
  } catch {
    // ignore
  }
}

/** @deprecated use clearSnapshot — kept for the existing test imports. */
export const _clearSnapshotForTests = clearSnapshot;

function poolKey(): string {
  const account = getAccountProfile();
  const owner = getSignedInAccountProfile();
  if (owner && account && owner.name !== account.name) return `${IOS_POOL_KEY}:${owner.name}:${account.name}`;
  return account ? `${IOS_POOL_KEY}:${account.name}` : IOS_POOL_KEY;
}

/** The pass pool is stored on its own, so a ranked-artifact failure cannot
 *  stamp an older track with the new manifest version. */
export function saveIosPool(record: IosPoolRecord): boolean {
  try {
    localStorage.setItem(poolKey(), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function readIosPool(): IosPoolRecord | null {
  try {
    const raw = localStorage.getItem(poolKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as IosPoolRecord;
    if (!parsed || typeof parsed.version !== 'string' || typeof parsed.account !== 'string') return null;
    if (parsed.state !== 'ready' && parsed.state !== 'empty' && parsed.state !== 'unavailable') return null;
    if (parsed.manifest && (parsed.manifest.version !== parsed.version || !parsed.manifest.freshness || !parsed.manifest.artifacts)) return null;
    if (parsed.state === 'ready' && (!Array.isArray(parsed.passes) || parsed.passes.length === 0)) return null;
    if (parsed.state !== 'ready' && parsed.passes?.length) return null;
    if (Array.isArray(parsed.passes) && parsed.passes.some((pass) => !pass || typeof pass.target_id !== 'string'
      || !Number.isFinite(Date.parse(pass.closest_approach)))) return null;
    if (parsed.state !== 'ready' && parsed.passes !== undefined && !Array.isArray(parsed.passes)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** A stored pool is usable only for this account, and only when it is not
 *  older than the manifest being restored. */
export function applicableIosPool(manifestVersion: string, account: string, profile = account): IosPoolRecord | null {
  const pool = readIosPool();
  if (!pool || pool.account !== account || (pool.profile ?? pool.account) !== profile) return null;
  if (pool.version < manifestVersion || (!pool.manifest && pool.version !== manifestVersion)) return null;
  return pool;
}
