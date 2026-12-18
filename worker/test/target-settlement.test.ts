import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TargetSettlement, type TargetAccess } from '../src/target-settlement';
import { Bucket } from './monthly-sqlite-entry';

const scope = { actorGeneration: 'a', profileGeneration: 'p', currentRevision: 'd1', profile: 'sample' };
const source = '11111111-1111-4111-8111-111111111111';
const update = '22222222-2222-4222-8222-222222222222';
const time = '2026-12-15T03:00:00Z';
const first = {
  targets: [{ id: 'personal:sample:a', name: 'Île 🛰', lat: 2, lon: -1, priority: 2, createdAt: time }],
  removed: { ids: ['island'], updatedAt: time },
};
const second = {
  targets: [{ ...first.targets[0]!, name: 'Bay' }],
  removed: { ids: ['coast'], updatedAt: '2026-12-16T03:00:00Z' },
};
const before = { status: 200, revision: 1, provenance: source, ...first };
const after = { status: 200, revision: 2, provenance: update, ...second };

class Store {
  rows = new Map<string, unknown>();
  get<T>(key: string) { return structuredClone(this.rows.get(key)) as T | undefined; }
  put<T>(key: string, value: T) { this.rows.set(key, structuredClone(value)); }
  delete(key: string) { this.rows.delete(key); }
  list<T>(prefix: string) {
    return [...this.rows.keys()].filter(key => key.startsWith(prefix)).map(key => this.get<T>(key)!);
  }
  onCommit = () => {};
  transactionSync<T>(fn: () => T) {
    const old = new Map(this.rows);
    try {
      const result = fn();
      this.onCommit();
      return result;
    } catch (error) { this.rows = old; throw error; }
  }
  async sync() {}
}

function pause() {
  let announce!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold() { announce(); return wait; } };
}

async function setup() {
  const store = new Store(), bucket = new Bucket();
  const gate: TargetAccess = {
    admitted: s => s.actorGeneration === 'a' && s.currentRevision === 'd1',
    approved: (_, binding) => binding.provenance === (binding.mode === 'seed' ? source : update),
  };
  const restart = () => new TargetSettlement(store, bucket, gate);
  const writer = restart();
  expect(await writer.seed(scope, first, source)).toEqual(before);
  expect(bucket.files.size).toBe(2);
  bucket.calls.length = 0;
  const replace = () => writer.replace(scope, '"1"', second, update);
  return { store, bucket, gate, writer, restart, replace };
}

describe('conditional target pairs', () => {
  it('retains immutable opaque destinations and verifies both documents on every read', async () => {
    const { writer, store, bucket } = await setup();
    const [[a, op1], [b, op2]] = bucket.starts as [[string, string], [string, string]];
    expect(op1).toBe(op2);
    expect(a).toMatch(/^profiles\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/targets\.json$/);
    expect(a.split('/')[2]).toBe(op1);
    expect(b).toBe(a.replace('targets.json', 'removed-curated.json'));
    expect(JSON.stringify([...store.rows])).not.toContain('Île');
    for (const key of [a, b]) {
      const original = bucket.files.get(key)!;
      bucket.files.set(key, original + ' ');
      expect(await writer.read(scope)).toEqual({ status: 503 });
      bucket.files.delete(key);
      expect(await writer.read(scope)).toEqual({ status: 503 });
      bucket.files.set(key, original);
    }
    expect(await writer.read(scope)).toEqual(before);
  });

  it('rejects missing, stale, weak and multiple preconditions before I/O and never reseeds', async () => {
    const { writer, bucket } = await setup();
    expect(await writer.seed(scope, second, source)).toEqual({ status: 409 });
    expect(await writer.replace(scope, null, second, update)).toEqual({ status: 428 });
    for (const tag of ['"0"', '"2"', '', '*', 'W/"1"', '1', '"1", "2"', '"1"\r\n']) {
      expect(await writer.replace(scope, tag, second, update)).toEqual({ status: 412 });
    }
    expect(bucket.calls).toEqual([]);
  });

  it('carries forward the untouched document and validates the entire approved pair', async () => {
    const { writer, bucket, gate } = await setup();
    let observed = '';
    gate.approved = (_, binding) => {
      observed = JSON.stringify(binding);
      return binding.baseRevision === 1 && binding.baseProvenance === source;
    };
    expect(await writer.replace(scope, '"1"', { removed: second.removed }, update)).toEqual({
      ...after, targets: first.targets,
    });
    expect(JSON.parse(observed)).toEqual({
      mode: 'replace', baseRevision: 1, baseProvenance: source, provenance: update,
      targetsSHA256: createHash('sha256').update(JSON.stringify(first.targets)).digest('hex'),
      removedSHA256: createHash('sha256').update(JSON.stringify(second.removed)).digest('hex'),
    });
    expect(bucket.files.size).toBe(2);
    gate.approved = () => true;
    expect(await writer.replace(scope, '"2"', { targets: second.targets }, source)).toEqual({
      ...after, revision: 3, provenance: source,
    });
    expect(await writer.read(scope)).toEqual({ ...after, revision: 3, provenance: source });
  });

  it('rejects malformed, duplicate and cross-profile rows before dispatch', async () => {
    const { writer, bucket } = await setup();
    const target = first.targets[0]!;
    for (const docs of [
      {}, { removed: undefined }, { ...second, unrelated: [] }, { targets: {} }, { targets: null },
      { targets: [target, target] }, { targets: [{ ...target, id: 'personal:other:b' }] },
      { targets: [{ ...target, extra: 'data' }] }, { targets: [{ ...target, lat: Infinity }] },
      { targets: [{ ...target, createdAt: '2026-02-31T08:00:00Z' }] }, { targets: [null] },
      { targets: Array.from({ length: 501 }, (_, i) => ({ ...target, id: 'personal:sample:' + i })) },
      { removed: { ids: ['dup', 'dup'], updatedAt: time } }, { removed: null },
      { removed: { ids: ['invalid id'], updatedAt: time } }, { removed: { ids: [], updatedAt: 'bad' } },
      { removed: { ids: [], updatedAt: time, extra: 'data' } },
    ]) expect(await writer.replace(scope, '"1"', docs, update)).toEqual({ status: 400 });
    expect(await writer.replace(scope, '"1"', second, 'unverified')).toEqual({ status: 400 });
    expect(await writer.replace(scope, '"1"', second, source)).toEqual({ status: 403 });
    expect(bucket.starts).toHaveLength(2);
    expect(await writer.read(scope)).toEqual(before);
  });

  it('rechecks the base after obtaining the writer slot', async () => {
    const { writer, replace, bucket } = await setup();
    const gate = pause();
    bucket.before = async step => { if (step === 'read') await gate.hold(); };
    const stale = replace();
    await gate.entered;
    bucket.before = async () => {};
    expect(await writer.replace(scope, '"1"', { removed: second.removed }, update)).toEqual({
      ...after, targets: first.targets,
    });
    gate.release();
    expect(await stale).toEqual({ status: 412 });
    expect(bucket.starts.length).toBe(4);
    expect(await writer.read(scope)).toEqual({ ...after, targets: first.targets });
  });

  it('binds the profile and data revision and isolates a caller-mutated proposal', async () => {
    const { writer, bucket, gate, store } = await setup();
    gate.admitted = s => s.actorGeneration === 'a';
    for (const change of [{ currentRevision: 'd2' }, { actorGeneration: 'b' }, { profile: 'other' }]) {
      expect(await writer.read({ ...scope, ...change })).toEqual({ status: 403 });
      expect(await writer.replace({ ...scope, ...change }, '"1"', second, update)).toEqual({ status: 403 });
    }
    expect(bucket.calls).toEqual([]);
    const proposal = structuredClone(second);
    const actor = { ...scope, extra: 'not-for-storage' };
    const pending = writer.replace(actor, '"1"', proposal, update);
    actor.profile = 'other';
    proposal.removed.ids.length = 0;
    expect(await pending).toEqual(after);
    expect(JSON.stringify([...store.rows])).not.toContain('not-for-storage');
  });

  it('keeps the old revision while staging and excludes a concurrent writer', async () => {
    const { writer, replace, bucket } = await setup();
    const gate = pause();
    bucket.before = async step => { if (step === 'create' && bucket.starts.length === 4) await gate.hold(); };
    const active = replace();
    await gate.entered;
    expect(bucket.files.size).toBe(3);
    expect(await writer.read(scope)).toEqual(before);
    expect(await replace()).toEqual({ status: 409 });
    gate.release();
    expect(await active).toEqual(after);
    expect(await replace()).toEqual({ status: 412 });
    expect(bucket.files.size).toBe(2);
  });

  it('pins the superseded pair until the last admitted read ends', async () => {
    const { writer, replace, bucket } = await setup();
    const gate = pause();
    bucket.before = async step => { if (step === 'read') await gate.hold(); };
    const read = writer.read(scope);
    await gate.entered;
    bucket.before = async () => {};
    expect(await replace()).toEqual(after);
    expect(bucket.files.size).toBe(4);
    gate.release();
    expect(await read).toEqual(before);
    expect(bucket.files.size).toBe(2);
  });
});

describe('target pair settlement', () => {
  it('restores the old pair on a permanent second failure or a failed pointer transaction', async () => {
    for (const step of ['complete', 'transaction', 'hash']) {
      const { replace, bucket, restart, store } = await setup();
      const snapshot = new Map(bucket.files);
      const rows = new Map(store.rows);
      bucket.before = async action => {
        if (bucket.starts.length !== 4) return;
        if (step === 'complete' && action === 'complete') throw new Error('second failed');
        if (step === 'hash' && action === 'reply') bucket.files.set(bucket.starts[3]![0], '{}');
      };
      store.onCommit = () => {
        if (step === 'transaction' && store.get<{ revision: number }>('targets:current:p')?.revision === 2) {
          throw new Error('transaction rolled back');
        }
      };
      expect(await replace()).toEqual({ status: 503 });
      expect(bucket.files).toEqual(snapshot);
      expect(store.rows).toEqual(rows);
      expect(bucket.uploads.size).toBe(0);
      expect(await restart().read(scope)).toEqual(before);
    }
  });

  it('holds the slot until both tracked uploads settle and staged cleanup is verified', async () => {
    const { replace, bucket, restart, store } = await setup();
    const snapshot = new Map(bucket.files);
    const rows = new Map(store.rows);
    bucket.before = async step => {
      if (bucket.starts.length === 4 && ['complete', 'abort'].includes(step)) throw new Error('unconfirmed');
    };
    expect(await replace()).toEqual({ status: 503 });
    expect(bucket.uploads.size).toBe(1);
    expect(bucket.files.size).toBe(3);
    expect(bucket.calls).not.toContain('remove');
    expect(await replace()).toEqual({ status: 409 });
    bucket.before = async step => { if (step === 'remove') throw new Error('unconfirmed'); };
    expect(await restart().recover()).toBe(false);
    expect(await replace()).toEqual({ status: 409 });
    bucket.before = async () => {};
    expect(await restart().recover()).toBe(true);
    expect(store.rows).toEqual(rows);
    expect(bucket.files).toEqual(snapshot);
    expect(bucket.uploads.size).toBe(0);
    expect(await restart().read(scope)).toEqual(before);
  });

  it.each(['create', 'putPart', 'complete', 'reply'])('fences a delayed second %s after restart', async step => {
    const { replace, bucket, restart } = await setup();
    const gate = pause();
    bucket.before = async action => {
      if (bucket.starts.length === 4 && action === step) await gate.hold();
    };
    const old = replace();
    await gate.entered;
    const fresh = restart();
    expect(await fresh.recover()).toBe(true);
    expect(await fresh.read(scope)).toEqual(before);
    bucket.before = async () => {};
    expect(await fresh.replace(scope, '"1"', second, update)).toEqual(after);
    gate.release();
    expect(await old).toEqual({ status: 503 });
    expect(await fresh.read(scope)).toEqual(after);
    expect(bucket.files.size).toBe(2);
    expect(bucket.uploads.size).toBe(0);
  });

  it('rechecks admission at dispatch, pointer commit and acknowledgement', async () => {
    for (const at of ['create', 'putPart', 'reply', 'read', 'ack']) {
      const { gate, replace, bucket, restart, store } = await setup();
      let open = true;
      gate.approved = () => open;
      bucket.before = async step => {
        if (bucket.starts.length === 4 && step === at) open = false;
      };
      store.sync = async () => {
        if (at === 'ack' && store.get<{ revision: number }>('targets:current:p')?.revision === 2) open = false;
      };
      expect((await replace()).status).not.toBe(200);
      if (at === 'create') expect(bucket.calls.filter(step => step === 'putPart')).toHaveLength(1);
      if (at === 'putPart') expect(bucket.calls.filter(step => step === 'complete')).toHaveLength(1);
      expect(await restart().read(scope)).toEqual(at === 'ack' ? after : before);
      expect(bucket.files.size).toBe(2);
      expect(bucket.uploads.size).toBe(0);
    }
  });

  it('does not return a pair if read admission closes mid-read', async () => {
    const { writer, bucket, gate } = await setup();
    bucket.before = async step => { if (step === 'read') gate.admitted = () => false; };
    expect(await writer.read(scope)).toEqual({ status: 403 });
    expect(bucket.calls).toEqual(['read']);
  });
});

it('requires both profile authority and any additional source approval through commit', async () => {
  const { writer, bucket } = await setup();
  expect(await writer.replace(scope, '"1"', second, source, () => true)).toEqual({ status: 403 });
  expect(await writer.replace(scope, '"1"', second, update, () => false)).toEqual({ status: 403 });
  expect(bucket.starts.length).toBe(2);
  let eligible = true;
  bucket.before = async step => { if (step === 'reply' && bucket.starts.length === 4) eligible = false; };
  expect(await writer.replace(scope, '"1"', second, update, () => eligible)).toEqual({ status: 503 });
  expect(await writer.read(scope)).toEqual(before);
  expect(bucket.files.size).toBe(2);
});
