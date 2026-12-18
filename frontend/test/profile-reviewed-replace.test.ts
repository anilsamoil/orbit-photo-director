import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { openReviewedReplace } from '../src/profile-reviewed-replace';

const scope = { origin: 'https://example.invalid', profile: 'demo', profileGeneration: 'p1', dataRevision: 'd1' };
const stamp = '2026-12-16T13:00:00Z';
const original = {
  profile: 'demo', profileGeneration: 'p1', dataRevision: 'd1', revision: 1,
  targets: [], removedCuratedIds: ['island'], removedCuratedUpdatedAt: stamp,
};
const pair = {
  targets: [{ id: 'personal:demo:one', name: 'Île 🛰', lat: 1, lon: 2, priority: 5, createdAt: stamp }],
  removedCuratedIds: ['ridge'], removedCuratedUpdatedAt: '2026-12-16T14:00:00Z',
};
const next = { ...original, ...pair, revision: 2 };
const other = { ...original, revision: 3, removedCuratedIds: ['mountain'] };
const approvalId = '11111111-1111-4111-8111-111111111111';
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

function draft(replacement: unknown = pair) {
  const text = JSON.stringify(replacement, null, 2);
  const sourceSHA256 = sha(text);
  const payload = JSON.stringify({
    dataRevision: 'd1', profileGeneration: 'p1', replacement, sourceApproval: approvalId, sourceSHA256,
  });
  return {
    source: new TextEncoder().encode(text), payload,
    approval: { ...scope, revision: 1, sourceApproval: approvalId, sourceSHA256, payloadSHA256: sha(payload) },
  };
}
const { source, payload, approval } = draft();
const reply = <T extends { revision: number }>(data: T, tag = '"' + data.revision + '"') =>
  new Response(JSON.stringify(data), { status: 200, headers: { ETag: tag, 'Content-Type': 'application/json' } });
const failure = (status: number) => new Response(null, { status });
type Step = () => Response | Promise<Response>;

async function setup(...steps: Step[]) {
  const controller = new AbortController();
  const request = vi.fn(async (_url: string, _init?: RequestInit) => steps.shift()!());
  const client = await openReviewedReplace(scope, controller.signal, request);
  const methods = () => request.mock.calls.map(([, init]) => init?.method);
  const submit = () => client.apply(approval, source);
  return { controller, client, request, methods, submit };
}

it('keeps one draft private until the committed pair is confirmed, without concurrent or repeated PUTs', async () => {
  let finish!: (r: Response) => void;
  const held = new Promise<Response>(resolve => { finish = resolve; });
  const { client, request, controller, methods, submit } = await setup(() => reply(original), () => held);
  expect(client.view).toEqual({ status: 'ready', pair: original });
  const attempt = submit();
  await submit();
  await vi.waitFor(() => expect(methods()).toEqual(['GET', 'PUT']));
  expect(client.view).toEqual({ status: 'submitting', pair: original });
  for (const [path, init] of request.mock.calls) {
    expect(path).toBe('/api/browser/profiles/demo/targets');
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'manual', cache: 'no-store' });
    expect(init?.signal).toBe(controller.signal);
  }
  expect(request.mock.calls[1]![1]).toMatchObject({
    headers: { 'Content-Type': 'application/json', 'If-Match': '"1"' }, body: payload,
  });
  finish(reply(next));
  await attempt;
  expect(client.view).toEqual({ status: 'saved', pair: next });
  await submit();
  expect(methods()).toEqual(['GET', 'PUT']);
  controller.abort();
  expect(client.view).toEqual({ status: 'closed', pair: null });
});

it('rejects moved approvals, changed bytes, malformed documents and incomplete pairs before PUT', async () => {
  const bad = [
    ...[{ origin: 'https://other.invalid' }, { profile: 'other' }, { profileGeneration: 'p2' },
      { dataRevision: 'd2' }, { revision: 2 }, { sourceApproval: 'other' }, { payloadSHA256: '0'.repeat(64) }]
      .map(change => ({ approval: { ...approval, ...change }, source })),
    { approval, source: new Uint8Array([...source, 32]) },
    draft({ targets: [] }), draft({ ...pair, extra: 1 }), draft({ ...pair, removedCuratedIds: ['a', 'a'] }),
    draft({ ...pair, targets: [...pair.targets, ...pair.targets] }),
    draft({ ...pair, targets: [{ ...pair.targets[0], id: 'personal:other:one' }] }),
    draft({ ...pair, removedCuratedUpdatedAt: '2026-02-31T00:00:00Z' }),
  ];
  for (const edit of bad) {
    const { client, methods } = await setup(() => reply(original));
    await client.apply(edit.approval, edit.source);
    expect(client.view).toEqual({ status: 'rejected', pair: original });
    expect(methods()).toEqual(['GET']);
  }
});

it('does not import without a verified current pair', async () => {
  for (const read of [() => reply(original, 'W/"1"'), () => reply(original, '"2"'), () => failure(503),
    () => reply({ ...original, dataRevision: 'd2' }), () => reply({ ...original, targets: [null] }),
    () => reply({ ...original, removedCuratedIds: null }), () => reply({ ...original, revision: 0 })]) {
    const { client, methods, submit } = await setup(read);
    await submit();
    expect(client.view.pair).toBeNull();
    expect(methods()).toEqual(['GET']);
  }
});

it.each([412, 409])('reloads the committed pair on %i and discards both stale lists', async status => {
  const { client, methods, submit } = await setup(() => reply(original), () => failure(status), () => reply(other));
  await submit();
  expect(client.view).toEqual({ status: 'conflict', pair: other });
  await submit();
  expect(methods()).toEqual(['GET', 'PUT', 'GET']);
});

it('keeps the last authorized pair on definitive rejection and reloads after storage failure', async () => {
  for (const status of [400, 428, 503]) {
    const { client, methods, submit } = await setup(() => reply(original), () => failure(status), () => reply(original));
    await submit();
    expect(client.view).toEqual({ status: status === 503 ? 'unconfirmed' : 'rejected', pair: original });
    expect(methods()).toEqual(status === 503 ? ['GET', 'PUT', 'GET'] : ['GET', 'PUT']);
  }
});

it('a lost or partial acknowledgement cannot confirm the draft even if the next read matches', async () => {
  for (const write of [() => { throw new Error('lost'); }, () => reply(next, '"1"'),
    () => reply({ ...next, targets: [] }), () => reply({ ...next, removedCuratedIds: [] }),
    () => reply({ ...next, removedCuratedUpdatedAt: stamp }), () => failure(503)]) {
    const { client, methods, submit } = await setup(() => reply(original), write, () => reply(next));
    await submit();
    expect(client.view).toEqual({ status: 'unconfirmed', pair: next });
    expect(methods()).toEqual(['GET', 'PUT', 'GET']);
  }
});

it('does not show stale rows when reconciliation fails or returns a contradictory pair', async () => {
  for (const read of [() => failure(503), () => { throw new Error('lost'); },
    () => reply({ ...next, revision: 1 }), () => reply(next, 'W/"2"')]) {
    const { client, methods, submit } = await setup(() => reply(original), () => failure(503), read);
    await submit();
    expect(client.view).toEqual({ status: 'unconfirmed', pair: null });
    expect(methods()).toEqual(['GET', 'PUT', 'GET']);
  }
});

it('closes on denial, redirect, profile drift and data revision advance', async () => {
  for (const denied of [() => failure(401), () => failure(403), () => failure(404), () => failure(307),
    () => reply({ ...next, profile: 'other' }), () => reply({ ...next, profileGeneration: 'p2' }),
    () => reply({ ...next, dataRevision: 'd2' })]) {
    for (const during of [[denied], [() => failure(503), denied]]) {
      const { client, methods, submit } = await setup(() => reply(original), ...during);
      await submit();
      expect(client.view).toEqual({ status: 'closed', pair: null });
      expect(methods()).toEqual(during.length === 1 ? ['GET', 'PUT'] : ['GET', 'PUT', 'GET']);
    }
  }
});

it('suppresses dispatch or a late reply when the owning session closes', async () => {
  for (const phase of ['digest', 'write', 'reload']) {
    let release!: (response: Response) => void;
    const wait = new Promise<Response>(resolve => { release = resolve; });
    const steps: Step[] = phase === 'reload' ? [() => failure(503), () => wait] : [() => wait];
    const { client, controller, methods, submit } = await setup(() => reply(original), ...steps);
    const pending = submit();
    const calls = phase === 'digest' ? ['GET'] : phase === 'write' ? ['GET', 'PUT'] : ['GET', 'PUT', 'GET'];
    if (phase !== 'digest') await vi.waitFor(() => expect(methods()).toEqual(calls));
    controller.abort();
    expect(client.view).toEqual({ status: 'closed', pair: null });
    release(reply(next));
    await pending;
    expect(client.view).toEqual({ status: 'closed', pair: null });
    expect(methods()).toEqual(calls);
  }
});
