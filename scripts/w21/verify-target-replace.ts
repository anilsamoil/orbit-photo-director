// Run from the repository root with the Worker's locked dependencies installed.
// Exercise the real browser client and Worker adapter with synthetic data only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openReviewedReplace } from '../../frontend/src/profile-reviewed-replace';
import { TargetBootstrap } from '../../worker/src/target-bootstrap';
import { TargetSettlement } from '../../worker/src/target-settlement';
import { Bucket } from '../../worker/test/monthly-sqlite-entry';

const scope = { profile: 'demo', profileGeneration: 'p1', dataRevision: 'd1', origin: 'https://example.invalid' };
const actor = { profile: scope.profile, profileGeneration: 'p1', currentRevision: 'd1', actorGeneration: 'a' };
const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function pair(name: string, revision: number) {
  const stamp = '2026-12-05T00:0' + revision + ':00Z';
  return {
    profile: 'demo', profileGeneration: 'p1', dataRevision: 'd1', revision,
    targets: [{
      id: 'personal:demo:' + name, name: 'Île 🛰 ' + name, createdAt: stamp, lat: 0.1, lon: 22, priority: 1,
    }],
    removedCuratedIds: [name], removedCuratedUpdatedAt: stamp,
  };
}

type Pair = ReturnType<typeof pair>;
const old = pair('old', 1);
const approved = pair('approved', 2);
const newer = pair('newer', 2);

function documents(p: Pair) {
  return { targets: p.targets, removed: { ids: p.removedCuratedIds, updatedAt: p.removedCuratedUpdatedAt } };
}

// Independent wire fixture. The approved source includes whitespace and non-ASCII text.
const { targets, removedCuratedIds, removedCuratedUpdatedAt } = approved;
const replacement = { targets, removedCuratedIds, removedCuratedUpdatedAt };
const source = JSON.stringify(replacement, null, 2);
const sourceApproval = '11111111-1111-4111-8111-111111111111';
const sourceSHA256 = sha(source);
const payload = JSON.stringify({ dataRevision: 'd1', profileGeneration: 'p1', replacement, sourceApproval, sourceSHA256 });
const approval = { ...scope, sourceApproval, sourceSHA256, revision: 1, payloadSHA256: sha(payload) };
const record = { ...approval, provenance: crypto.randomUUID(), sourceVersion: 'v1', contributors: ['a'] };

function fixture() {
  const rows = new Map<string, unknown>();
  const store = {
    get<T>(key: string) { return structuredClone(rows.get(key)) as T | undefined; },
    put<T>(key: string, value: T) { rows.set(key, structuredClone(value)); },
    delete(key: string) { rows.delete(key); },
    list<T>(prefix: string) {
      return [...rows].filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value) as T);
    },
    transactionSync<T>(run: () => T) { return run(); },
    async sync() {},
  };
  const bucket = new Bucket();
  const writer = new TargetSettlement(store, bucket, { admitted: () => true, approved: () => true });
  const registry = new Map([[sourceApproval, record]]);
  const adapter = new TargetBootstrap(writer, id => registry.get(id));
  return { writer, registry, bucket, rows, adapter };
}

const scenarios = [
  { name: 'success',       code: 200, status: 'saved',       stored: approved, visible: approved, reload: false },
  { name: 'stale',         code: 412, status: 'conflict',    stored: newer,    visible: newer,    reload: true },
  { name: 'lost-reply',    code: 200, status: 'unconfirmed', stored: approved, visible: approved, reload: true },
  { name: 'rollback',      code: 503, status: 'unconfirmed', stored: old,      visible: old,      reload: true },
  { name: 'retired',       code: 403, status: 'closed',      stored: old,      visible: null,     reload: false },
  { name: 'closed',        code: 200, status: 'closed',      stored: approved, visible: null,     reload: false },
  { name: 'lost-readback', code: 200, status: 'unconfirmed', stored: approved, visible: null,     reload: true },
] as const;

async function verify(test: typeof scenarios[number]) {
  const { name } = test;
  const { writer, registry, bucket, rows, adapter } = fixture();
  assert.equal((await writer.seed(actor, documents(old), crypto.randomUUID())).status, 200);
  const controller = new AbortController();
  const requests: { path: string; init: RequestInit }[] = [];
  const codes: number[] = [];
  const client = await openReviewedReplace(scope, controller.signal, async (path, init = {}) => {
    requests.push({ path, init });
    if (name === 'lost-readback' && requests.length === 3) throw new Error('Readback unavailable');
    const put = init.method === 'PUT';
    const result = put
      ? await adapter.replacePair(actor, scope.origin, new Headers(init.headers).get('If-Match'), bytes(String(init.body)))
      : await adapter.read(actor);
    if (put) {
      codes.push(result.status);
      if (name === 'closed') controller.abort();
      if (name === 'lost-reply' || name === 'lost-readback') throw new Error('Reply lost');
    }
    return result.status === 200
      ? Response.json(result.body, { headers: { ETag: result.etag } })
      : new Response(null, { status: result.status });
  });
  assert.deepEqual(client.view, { status: 'ready', pair: old });

  if (name === 'stale') {
    const concurrent = await writer.replace(actor, '"1"', documents(newer), crypto.randomUUID());
    assert.equal(concurrent.status, 200);
  }
  if (name === 'retired') registry.clear();
  if (name === 'rollback') {
    bucket.before = async step => {
      // The first two uploads seeded the profile. Fail completion of the second candidate object.
      if (step === 'complete' && bucket.starts.length === 4) throw new Error('Write failed');
    };
  }
  await client.apply(approval, bytes(source));
  await client.apply(approval, bytes(source)); // A repeated action must be inert.

  // Check outside the transport so a failed assertion cannot look like a lost reply.
  const methods = requests.map(({ init }) => init.method);
  for (const { path, init } of requests) {
    assert.equal(path, '/api/browser/profiles/demo/targets');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.signal, controller.signal);
  }
  assert.equal(methods[1], 'PUT');
  const put = requests[1]!.init;
  const headers = new Headers(put.headers);
  assert.equal(headers.get('If-Match'), '"1"');
  assert.equal(headers.get('Content-Type'), 'application/json');
  assert.equal(put.body, payload);
  assert.deepEqual(methods, test.reload ? ['GET', 'PUT', 'GET'] : ['GET', 'PUT']);
  assert.deepEqual(codes, [test.code]);
  assert.equal(client.view.status, test.status);
  assert.deepEqual(client.view.pair, test.visible);
  const outcome = await adapter.read(actor);
  assert.equal(outcome.status, 200);
  assert.deepEqual(outcome.body, test.stored);
  assert.equal(bucket.files.size, 2);
  assert.equal(bucket.uploads.size, 0);
  assert.equal(rows.size, 1);
}

for (const test of scenarios) {
  console.log('Checking', test.name);
  await verify(test);
}
console.log('Passed all seven reviewed replacement scenarios.');
