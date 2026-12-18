import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { handleProfilesRequest } from '../src/profiles';
import { TargetBootstrap, type BootstrapApproval } from '../src/target-bootstrap';
import { TargetSettlement } from '../src/target-settlement';
import type { Env } from '../src/index';
import { Bucket } from './monthly-sqlite-entry';

vi.mock('../src/calibration-auth', () => ({
  authenticateCalibration: async () => ({ principal: { kind: 'machine' } }),
}));

const origin = 'https://example.invalid';
const scope = { profile: 'sample', profileGeneration: 'p1', actorGeneration: 'machine', currentRevision: 'd1' };
const target = {
  createdAt: '2026-12-15T13:01:02Z', id: 'personal:sample:one', lat: 1, lon: 4, name: 'Île 🛰', priority: 1,
};
const view = {
  dataRevision: 'd1', profile: 'sample', profileGeneration: 'p1', removedCuratedIds: ['ridge'],
  removedCuratedUpdatedAt: '2026-12-14T13:01:02Z', revision: 1, targets: [],
};
const input = {
  dataRevision: 'd1', profileGeneration: 'p1', replacement: { targets: [target] },
  sourceApproval: '11111111-1111-4111-8111-111111111111', sourceSHA256: 'a'.repeat(64),
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const reviewed: BootstrapApproval = {
  profile: 'sample', origin, profileGeneration: 'p1', dataRevision: 'd1', revision: 1,
  sourceApproval: input.sourceApproval, sourceSHA256: input.sourceSHA256,
  payloadSHA256: createHash('sha256').update(bytes(input)).digest('hex'),
  provenance: '22222222-2222-4222-8222-222222222222', sourceVersion: 'v1', contributors: ['actor'],
};

async function fixture() {
  const rows = new Map<string, unknown>();
  const store = {
    get<T>(key: string) { return structuredClone(rows.get(key)) as T | undefined; },
    put<T>(key: string, value: T) { rows.set(key, structuredClone(value)); },
    delete(key: string) { rows.delete(key); },
    list<T>(prefix: string) {
      return [...rows].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v) as T);
    },
    transactionSync<T>(fn: () => T) { return fn(); },
    async sync() {},
  };
  const bucket = new Bucket();
  const writer = new TargetSettlement(store, bucket, { admitted: () => true, approved: () => true });
  const seed = await writer.seed(scope, {
    targets: [], removed: { ids: view.removedCuratedIds, updatedAt: view.removedCuratedUpdatedAt },
  }, '33333333-3333-4333-8333-333333333333');
  expect(seed.status).toBe(200);
  const registry: { active?: BootstrapApproval } = { active: structuredClone(reviewed) };
  const service = new TargetBootstrap(writer, id => id === input.sourceApproval ? registry.active : undefined);
  const apply = () => service.replace(scope, origin, '"1"', bytes(input));
  bucket.calls.length = 0;
  return { apply, service, registry, bucket, store };
}

it('applies exactly the approved targets, carries hides forward and rejects stale replay', async () => {
  const { apply, service, bucket } = await fixture();
  expect(await service.read(scope)).toEqual({ status: 200, etag: '"1"', body: view });
  const next = { status: 200, etag: '"2"', body: { ...view, revision: 2, targets: [target] } };
  expect(await apply()).toEqual(next);
  expect(await service.read(scope)).toEqual(next);
  expect(await apply()).toEqual({ status: 412 });
  expect(bucket.starts).toHaveLength(4);
});

it('keeps new writes incompatible with the legacy path in both directions', async () => {
  const { service, bucket } = await fixture();
  const old = { targets: [target] };
  const write = vi.fn();
  const env = { CALIB: { put: write } } as unknown as Env;
  const send = (body: unknown) => handleProfilesRequest(new Request(origin + '/api/profiles/sample/targets', {
    method: 'PUT', headers: { 'content-type': 'application/json', 'if-match': '"1"' }, body: JSON.stringify(body),
  }), env);
  expect((await send(input)).status).toBe(400);
  expect(write).not.toHaveBeenCalled();
  expect((await send(old)).status).toBe(200);
  expect(write).toHaveBeenCalledTimes(1);
  expect(await service.replace(scope, origin, '"1"', bytes(old))).toEqual({ status: 400 });
  expect(bucket.calls).toEqual([]);
});

it('rejects corrupt, unversioned and mixed requests before storage', async () => {
  const { service, bucket } = await fixture();
  expect(await service.replace(scope, origin, null, bytes(input))).toEqual({ status: 428 });
  for (const tag of ['W/"1"', '*', '"2"', '"01"', '"1","2"']) {
    expect(await service.replace(scope, origin, tag, bytes(input))).toEqual({ status: 412 });
  }
  for (const body of [
    new Uint8Array([0xff]), bytes(null), bytes({ ...input, targets: [] }),
    bytes({ ...input, replacement: { targets: [], removed: {} } }),
    bytes({ ...input, sourceSHA256: 'bad' }), bytes({ ...input, sourceApproval: 'bad' }),
  ]) expect(await service.replace(scope, origin, '"1"', body)).toEqual({ status: 400 });
  for (const address of ['https://alias.invalid', origin + '/', 'http://example.invalid', 'bad']) {
    expect(await service.replace(scope, address, '"1"', bytes(input))).toEqual({ status: 403 });
  }
  for (const body of [
    bytes({ ...input, profileGeneration: 'p2' }), bytes({ ...input, dataRevision: 'd2' }),
    bytes({ ...input, replacement: { targets: [] } }), new Uint8Array([...bytes(input), 32]),
  ]) expect(await service.replace(scope, origin, '"1"', body)).toEqual({ status: 403 });
  expect(bucket.calls).toEqual([]);
});

it('requires matching approval fields and attributable source evidence', async () => {
  const { apply, registry, bucket } = await fixture();
  for (const change of [
    { profile: 'other' }, { origin: 'https://alias.invalid' }, { profileGeneration: 'p2' }, { dataRevision: 'd2' },
    { sourceSHA256: 'b'.repeat(64) }, { payloadSHA256: 'c'.repeat(64) }, { sourceApproval: 'other' },
    { contributors: [] }, { contributors: [''] }, { sourceVersion: '' }, { contributors: undefined },
    { sourceVersion: undefined },
  ]) {
    registry.active = { ...reviewed, ...change } as BootstrapApproval;
    expect(await apply()).toEqual({ status: 403 });
  }
  delete registry.active;
  expect(await apply()).toEqual({ status: 403 });
  expect(bucket.calls).toEqual([]);
});

it('closes an in-flight replacement when its reviewed source is retired or changes', async () => {
  for (const active of [
    undefined, { ...reviewed, sourceVersion: 'v2' }, { ...reviewed, contributors: ['replacement'] },
    { ...reviewed, provenance: '44444444-4444-4444-8444-444444444444' },
  ]) {
    const { apply, service, registry, bucket } = await fixture();
    bucket.before = async step => { if (step === 'reply' && bucket.starts.length === 4) registry.active = active; };
    expect(await apply()).toEqual({ status: 503 });
    expect(bucket.starts).toHaveLength(4);
    expect(bucket.files.size).toBe(2);
    expect(await service.read(scope)).toEqual({ status: 200, etag: '"1"', body: view });
  }
});

it('withholds an acknowledgement if approval closes just after the pointer commits', async () => {
  const { apply, service, registry, store } = await fixture();
  store.sync = async () => {
    if (store.get<{ revision: number }>('targets:current:p1')?.revision === 2) delete registry.active;
  };
  expect(await apply()).toEqual({ status: 403 });
  expect(await service.read(scope)).toEqual({
    status: 200, etag: '"2"', body: { ...view, revision: 2, targets: [target] },
  });
});

const browser = {
  ...input,
  replacement: {
    targets: [target], removedCuratedIds: ['coast', 'peak'], removedCuratedUpdatedAt: '2026-12-17T10:00:00Z',
  },
};
const browserApproval = {
  ...reviewed,
  payloadSHA256: createHash('sha256').update(bytes(browser)).digest('hex'),
};

it('replaces the complete reviewed browser pair and rejects a stale conditional replay', async () => {
  const { service, registry, bucket } = await fixture();
  registry.active = browserApproval;
  const put = () => service.replacePair(scope, origin, '"1"', bytes(browser));
  const next = { status: 200, etag: '"2"', body: { ...view, ...browser.replacement, revision: 2 } };
  expect(await put()).toEqual(next);
  expect(await service.read(scope)).toEqual(next);
  expect(await put()).toEqual({ status: 412 });
  expect(bucket.starts).toHaveLength(4);
});

it('rejects missing halves, mixed or legacy imports and per-document digest drift', async () => {
  const { service, registry, bucket } = await fixture();
  registry.active = browserApproval;
  const submit = (value: unknown) => service.replacePair(scope, origin, '"1"', bytes(value));
  expect(await service.replace(scope, origin, '"1"', bytes(browser))).toEqual({ status: 400 });
  expect(await service.replacePair(scope, origin, null, bytes(browser))).toEqual({ status: 428 });
  for (const value of [
    input, browser.replacement, { ...browser, targets: [] },
    { ...browser, replacement: { targets: [], removedCuratedIds: [] } },
    { ...browser, replacement: { targets: [], removedCuratedUpdatedAt: view.removedCuratedUpdatedAt } },
    { ...browser, replacement: { ...browser.replacement, targets: undefined } },
    { ...browser, replacement: { ...browser.replacement, extra: [] } },
  ]) expect(await submit(value)).toEqual({ status: 400 });
  for (const change of [
    { targets: [] }, { removedCuratedIds: [] }, { removedCuratedUpdatedAt: view.removedCuratedUpdatedAt },
  ]) expect(await submit({ ...browser, replacement: { ...browser.replacement, ...change } })).toEqual({ status: 403 });
  expect(bucket.calls).toEqual([]);
});

it('aborts both staged browser documents if source eligibility closes during replacement', async () => {
  const { service, registry, bucket } = await fixture();
  registry.active = browserApproval;
  bucket.before = async step => {
    if (step === 'reply' && bucket.starts.length === 4) delete registry.active;
  };
  expect(await service.replacePair(scope, origin, '"1"', bytes(browser))).toEqual({ status: 503 });
  expect(bucket.files.size).toBe(2);
  expect(await service.read(scope)).toEqual({ status: 200, etag: '"1"', body: view });
});

it('keeps nested browser JSON inert on a rolled-back legacy handler', async () => {
  const put = vi.fn();
  const env = { CALIB: { put } } as unknown as Env;
  const response = await handleProfilesRequest(new Request(origin + '/api/browser/profiles/sample/targets', {
    method: 'PUT', headers: { 'content-type': 'application/json', 'if-match': '"1"' }, body: JSON.stringify(browser),
  }), env);
  expect(response.status).toBe(400);
  expect(put).not.toHaveBeenCalled();
});

it('validates approved hide entries and distinguishes an intentional empty pair from missing documents', async () => {
  const { service, registry, bucket } = await fixture();
  const replace = (ids: string[]) => {
    const body = bytes({ ...browser, replacement: { ...browser.replacement, targets: [], removedCuratedIds: ids } });
    registry.active = { ...reviewed, payloadSHA256: createHash('sha256').update(body).digest('hex') };
    return service.replacePair(scope, origin, '"1"', body);
  };
  expect(await replace(['duplicate', 'duplicate'])).toEqual({ status: 400 });
  expect(bucket.starts.length).toBe(2);
  expect(await replace([])).toEqual({
    status: 200, etag: '"2"', body: {
      ...view, revision: 2, removedCuratedIds: [], removedCuratedUpdatedAt: browser.replacement.removedCuratedUpdatedAt,
    },
  });
});
