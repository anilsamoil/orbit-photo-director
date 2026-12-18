import type { StringFetch } from './host/facade';
import type { PersonalTarget } from './profile';

type Scope = { profile: string; profileGeneration: string; dataRevision: string; origin: string };
export type ReviewedApproval = Scope & {
  revision: number;
  sourceApproval: string;
  sourceSHA256: string;
  payloadSHA256: string;
};

type Documents = { targets: PersonalTarget[]; removedCuratedIds: string[]; removedCuratedUpdatedAt: string };
type Pair = Omit<Scope, 'origin'> & Documents & { revision: number };
type View = {
  status: 'ready' | 'submitting' | 'saved' | 'rejected' | 'unconfirmed' | 'conflict' | 'unavailable' | 'closed';
  pair: Pair | null;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function date(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

function documents(data: Record<string, unknown>, profile: string): Documents | null {
  const { targets, removedCuratedIds, removedCuratedUpdatedAt } = data;
  if (!Array.isArray(targets) || targets.length > 500 || !Array.isArray(removedCuratedIds)
    || removedCuratedIds.length > 200 || new Set(removedCuratedIds).size !== removedCuratedIds.length
    || !removedCuratedIds.every(id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    || typeof removedCuratedUpdatedAt !== 'string' || !date(removedCuratedUpdatedAt)) return null;
  const ids = new Set<string>();
  for (const row of targets) {
    if (!record(row) || Object.keys(row).length !== 6
      || typeof row.id !== 'string' || !row.id.startsWith('personal:' + profile + ':')
      || !/^personal:[a-z0-9-]+:[a-zA-Z0-9_-]{1,128}$/.test(row.id) || ids.has(row.id)
      || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200
      || typeof row.lat !== 'number' || !Number.isFinite(row.lat) || Math.abs(row.lat) > 90
      || typeof row.lon !== 'number' || !Number.isFinite(row.lon) || Math.abs(row.lon) > 180
      || typeof row.priority !== 'number' || !Number.isInteger(row.priority) || row.priority < 1 || row.priority > 10
      || !date(row.createdAt)) return null;
    ids.add(row.id);
  }
  return { targets, removedCuratedIds, removedCuratedUpdatedAt };
}

function same(a: Documents, b: Documents) {
  const fields = (docs: Documents) => JSON.stringify([
    docs.targets.map(t => [t.id, t.name, t.lat, t.lon, t.priority, t.createdAt]),
    docs.removedCuratedIds, docs.removedCuratedUpdatedAt,
  ]);
  return fields(a) === fields(b);
}

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function destination(scope: Scope, data: Record<string, unknown>) {
  return data.profile === scope.profile && data.profileGeneration === scope.profileGeneration
    && data.dataRevision === scope.dataRevision;
}

async function prepare(scope: Scope, revision: number, approval: ReviewedApproval, source: Uint8Array) {
  const { origin, sourceApproval, sourceSHA256, payloadSHA256 } = approval;
  if (origin !== scope.origin || !destination(scope, approval) || approval.revision !== revision
    || !Number.isSafeInteger(revision + 1) || typeof sourceApproval !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sourceApproval)) return;
  const bytes = new Uint8Array(source);
  if (await digest(bytes) !== sourceSHA256) return;
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!record(data) || Object.keys(data).length !== 3) return;
  const replacement = documents(data, scope.profile);
  if (!replacement) return;
  // Nest both lists. A legacy handler cannot interpret this as an unconditional PUT.
  const { dataRevision, profileGeneration } = scope;
  const body = JSON.stringify({ dataRevision, profileGeneration, replacement, sourceApproval, sourceSHA256 });
  if (await digest(new TextEncoder().encode(body)) === payloadSHA256) return { body, replacement };
}

/** One reviewed import per canonical read. The session owner supplies its own
 * origin and aborts the signal on any account, grant or data revision change. */
export async function openReviewedReplace(input: Scope, signal: AbortSignal, request: StringFetch) {
  const scope = { ...input };
  const path = '/api/browser/profiles/' + scope.profile + '/targets';
  let state: View = { status: 'unavailable', pair: null };
  const close = () => { state = { status: 'closed', pair: null }; };
  const active = () => !signal.aborted && state.status !== 'closed';
  function publish(status: View['status'], pair: Pair | null) {
    if (active()) state = { status, pair };
  }

  async function send(init: RequestInit) {
    if (!active()) return;
    const response = await request(path, {
      ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal,
    });
    if (response.redirected || response.type === 'opaqueredirect' || (response.url && response.url !== scope.origin + path)
      || (response.status >= 300 && response.status < 400) || [401, 403, 404].includes(response.status)) close();
    if (active()) return response;
  }

  async function readPair(response?: Response): Promise<Pair | null> {
    if (response?.status !== 200) return null;
    const data: unknown = await response.json();
    if (!record(data)) return null;
    if (['profile', 'profileGeneration', 'dataRevision'].some(key => key in data && data[key] !== scope[key as keyof Scope])) {
      close();
      return null;
    }
    const revision = data.revision;
    if (!destination(scope, data) || Object.keys(data).length !== 7 || typeof revision !== 'number'
      || !Number.isSafeInteger(revision) || revision < 1 || response.headers.get('ETag') !== '"' + revision + '"') return null;
    const docs = documents(data, scope.profile);
    const { profile, profileGeneration, dataRevision } = scope;
    return docs && { profile, profileGeneration, dataRevision, revision, ...docs };
  }

  async function load() {
    try { return await readPair(await send({ method: 'GET' })); }
    catch { return null; }
  }

  async function apply(approval: ReviewedApproval, source: Uint8Array) {
    if (!active() || state.status !== 'ready' || !state.pair) return;
    const before = state.pair;
    publish('submitting', before);
    const draft = await prepare(scope, before.revision, approval, source).catch(() => undefined);
    if (!active()) return;
    if (!draft) return publish('rejected', before);

    let status: number | undefined;
    try {
      const response = await send({
        method: 'PUT', body: draft.body,
        headers: { 'Content-Type': 'application/json', 'If-Match': '"' + before.revision + '"' },
      });
      status = response?.status;
      if (status === 400 || status === 428) return publish('rejected', before);
      const confirmed = await readPair(response);
      if (confirmed && confirmed.revision === before.revision + 1 && same(confirmed, draft.replacement)) {
        return publish('saved', confirmed);
      }
    } catch {
      // A lost response may follow a successful commit. Only reload, never replay.
    }
    if (!active()) return;
    const outcome = status === 412 || status === 409 ? 'conflict' : 'unconfirmed';
    publish(outcome, null);
    const latest = await load();
    const usable = latest && (latest.revision > before.revision ||
      (status !== 412 && latest.revision === before.revision && same(latest, before)));
    publish(outcome, usable ? latest : null);
  }

  if (!active() || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(scope.profile)
    || !scope.profileGeneration.trim() || !scope.dataRevision.trim()
    || !URL.canParse(scope.origin) || !scope.origin.startsWith('https://') || new URL(scope.origin).origin !== scope.origin) {
    close();
  } else {
    signal.addEventListener('abort', close, { once: true });
    const current = await load();
    if (current) publish('ready', current);
  }
  return { get view() { return structuredClone(state); }, apply };
}
