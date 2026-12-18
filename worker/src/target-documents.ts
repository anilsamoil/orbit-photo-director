import {
  MAX_TARGETS_PER_PROFILE, parseRemovedCurated, validateTarget, type PersonalTarget, type RemovedCurated,
} from './profiles';

export type Documents = { targets: PersonalTarget[]; removed: RemovedCurated };
export type Binding = Readonly<{
  mode: 'seed' | 'replace';
  provenance: string;
  baseRevision: number;
  baseProvenance: string | null;
  targetsSHA256: string;
  removedSHA256: string;
}>;

function exactDate(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

function fields(value: unknown, count: number): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === count;
}

// Reuse the website limits. A reviewed pair must survive storage without
// discarding duplicate rows, unknown fields or invalid calendar dates.
export function documents(value: unknown, profile: string): value is Documents {
  if (!fields(value, 2)) return false;
  const { targets, removed } = value;
  if (!Array.isArray(targets) || targets.length > MAX_TARGETS_PER_PROFILE
    || !fields(removed, 2) || !Array.isArray(removed.ids)) return false;
  const parsed = parseRemovedCurated(removed.ids, removed.updatedAt);
  if ('error' in parsed || parsed.ids.length !== removed.ids.length || !exactDate(parsed.updatedAt)) return false;
  const ids = new Set<string>();
  for (const target of targets) {
    if (validateTarget(target, profile) !== null || Object.keys(target).length !== 6
      || !exactDate(target.createdAt) || ids.has(target.id)) return false;
    ids.add(target.id);
  }
  return true;
}

export async function sha256(body: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}
