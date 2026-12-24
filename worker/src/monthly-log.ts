import { isValidProfileName } from './shared';

type Scope = Readonly<{
  actorGeneration: string;
  profileGeneration: string;
  profile: string;
  currentRevision: string;
}>;

type Attempt = Readonly<{
  source: 'website' | 'device';
  revision: string;
  appendToken?: string;
  payload: Readonly<Record<string, unknown>>;
}>;

export type MonthlyLog = Readonly<{
  identity: string | null;
  profileGeneration: string;
  actorGeneration: string | null;
  revision: string | null;
  receivedAt: string;
  destination: string;
  body: string;
}>;

function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('missing log scope');
  return value;
}

function originalKey(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 200) throw new Error('invalid dedupe key');
  return value;
}

function dedupeIdentity(generation: string, key: string): string {
  return JSON.stringify(['dedupe', generation, key]);
}

// Neither the identity nor the logical destination is a physical storage key.
export function reservationIdentity(scope: Scope, attempt: Attempt): string | null {
  required(scope.actorGeneration);
  required(scope.profileGeneration);
  if (!isValidProfileName(scope.profile)) throw new Error('invalid profile');
  if (required(attempt.revision) !== scope.currentRevision) throw new Error('stale revision');
  if (attempt.source !== 'website' && attempt.source !== 'device') throw new Error('invalid source');
  const key = originalKey(attempt.payload.dedupe_key);
  if (key || attempt.source === 'website') {
    if (attempt.appendToken !== undefined) throw new Error('unexpected append token');
    return key ? dedupeIdentity(scope.profileGeneration, key) : null;
  }
  const token = attempt.appendToken;
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('invalid append token');
  return JSON.stringify(['append', scope.actorGeneration, scope.profileGeneration, attempt.revision, token]);
}

function encodedKey(key: string): string {
  let bytes = '';
  for (let i = 0; i < key.length; i++) {
    const unit = key.charCodeAt(i);
    bytes += String.fromCharCode(unit >>> 8, unit & 255);
  }
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// The caller must atomically reserve a new proposal or reread the winner before dispatch.
export function selectMonthlyLog(
  scope: Scope, attempt: Attempt, arrival: Date, reservations: ReadonlyMap<string, MonthlyLog>,
): MonthlyLog {
  const identity = reservationIdentity(scope, attempt);
  if (identity !== null) {
    const winner = reservations.get(identity);
    if (winner) {
      if (winner.identity !== identity || winner.profileGeneration !== scope.profileGeneration) {
        throw new Error('mismatched reservation');
      }
      return winner;
    }
  }
  const receivedAt = arrival.toISOString().replace(/\.\d+Z$/, 'Z');
  const month = receivedAt.slice(0, 7).replace('-', '');
  const key = originalKey(attempt.payload.dedupe_key);
  const suffix = key ? 'd~' + encodedKey(key) : 'a~' + crypto.randomUUID();
  const { score_provenance: _droppedProvenance, ...storedPayload } = attempt.payload;
  return Object.freeze({
    identity, profileGeneration: scope.profileGeneration, actorGeneration: scope.actorGeneration,
    revision: attempt.revision, receivedAt, destination: 'log/' + month + '/~v2~' + scope.profile + '~' + suffix + '.json',
    body: JSON.stringify({ ...storedPayload, profile: scope.profile, received_at: receivedAt }),
  });
}

export type LegacyObject = Readonly<{ path: string; body: string }>;

export function legacyLogPath(path: string) {
  return typeof path === 'string' && /^log\/[0-9]{4}(?:0[1-9]|1[0-2])\/[a-zA-Z0-9_|-]{1,161}\.json$/.test(path);
}

export function indexLegacyLogs(
  objects: Iterable<LegacyObject>,
  resolveGeneration: (storedProfile: string | undefined) => string | undefined,
): { records: readonly MonthlyLog[]; reservations: ReadonlyMap<string, MonthlyLog> } {
  const records: MonthlyLog[] = [];
  const reservations = new Map<string, MonthlyLog>();
  const paths = new Set<string>();
  for (const { path, body } of objects) {
    if (paths.has(path) || !legacyLogPath(path)) {
      throw new Error('invalid legacy path');
    }
    paths.add(path);
    const payload = JSON.parse(body);
    const receivedAt = required(payload.received_at);
    const canonical = new Date(receivedAt).toISOString();
    if (canonical !== receivedAt && canonical.replace('.000Z', 'Z') !== receivedAt) {
      throw new Error('invalid legacy receipt');
    }
    if (payload.profile !== undefined && !isValidProfileName(payload.profile)) throw new Error('invalid legacy profile');
    const profileGeneration = required(resolveGeneration(payload.profile));
    const key = originalKey(payload.dedupe_key);
    const identity = key ? dedupeIdentity(profileGeneration, key) : null;
    const record = Object.freeze({
      identity, profileGeneration, actorGeneration: null, revision: null, receivedAt, destination: path, body,
    });
    records.push(record);
    if (identity === null) continue;
    const prior = reservations.get(identity);
    if (!prior || Date.parse(receivedAt) < Date.parse(prior.receivedAt)
      || (Date.parse(receivedAt) === Date.parse(prior.receivedAt) && path < prior.destination)) {
      reservations.set(identity, record);
    }
  }
  return { records, reservations };
}
