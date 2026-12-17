import { describe, expect, it } from 'vitest';
import { MonthlyAuthority } from '../src/monthly-authority';
import { MonthlySources, type VerifiedPass } from '../src/monthly-sources';
import { Bucket } from './monthly-sqlite-entry';

const when = new Date('2026-05-01T00:00:00Z');
const artifact = 'a'.repeat(64), row = 'b'.repeat(64), orbit = 'c'.repeat(64), inputs = 'd'.repeat(64);

class Ledger {
  rows = new Map<string, string>();
  sync = async () => {};
  receipts = new Set<string>();
  closed(key: string) { return this.receipts.has(key); }
  recordClosure(key: string) { this.receipts.add(key); }
  forgetClosure(key: string) { this.receipts.delete(key); }
  get<T>(key: string): T | undefined {
    const value = this.rows.get(key);
    return value === undefined ? undefined : JSON.parse(value);
  }
  put<T>(key: string, value: T) { this.rows.set(key, JSON.stringify(value)); }
  delete(key: string) { this.rows.delete(key); }
  list<T>(prefix: string): T[] {
    return [...this.rows].filter(([key]) => key.startsWith(prefix)).map(([, value]) => JSON.parse(value));
  }
  transactionSync<T>(run: () => T) {
    const before = new Map(this.rows), receipts = new Set(this.receipts);
    try { return run(); } catch (error) {
      this.rows = before;
      this.receipts = receipts;
      throw error;
    }
  }
}

function setup() {
  const store = new Ledger();
  const bucket = new Bucket();
  const proofs = new Map<string, VerifiedPass>();
  const inactive = new Set<string>();
  const guard = {
    now: when.getTime(), granted: true, ready: true,
    active: (id: string) => !inactive.has(id), canWrite: () => guard.granted, targetsClean: () => guard.ready,
  };
  const sources = () => new MonthlySources(store, guard, (_scope, ref) => proofs.get(ref), () => guard.now);
  const restart = () => new MonthlyAuthority(store, bucket, { ...guard, resolveSource: sources().resolveSource }, () => guard.now);
  const register = (actor: string) => ({
    actorGeneration: actor, profileGeneration: 'p' + actor, profile: 'sample',
    currentRevision: restart().register('p' + actor, actor, 'sample'),
  });
  const a = register('a'), b = register('b'), c = register('c');
  const fromC = { ...b, actorGeneration: 'c' };
  function produce(overrides: Partial<VerifiedPass> = {}): VerifiedPass {
    const proof: VerifiedPass = {
      reference: crypto.randomUUID(), actorGeneration: 'c', profileGeneration: 'pb',
      revision: b.currentRevision, expiresAt: guard.now + 1000,
      effective: { origin: 'override', id: 'catalog-1', name: 'private-override', lat: 0.4, lon: 15.5,
        contributions: [{ actorGeneration: 'a', version: 'private-v1' }] },
      pass: { targetId: 'catalog-1', passTime: '2026-05-01T11:33:00Z', score: 62 },
      evidence: { kind: 'computed', orbitSha256: orbit, targetInputsSha256: inputs },
      ...overrides,
    };
    proofs.set(proof.reference, proof);
    return proof;
  }
  const submit = (ref: string, source: 'device' | 'website', key?: string) => restart().submit(fromC, {
    source, revision: fromC.currentRevision, appendToken: source === 'device' && !key ? 'queued' : undefined,
    payload: { action: key ? 'shoot' : 'skip', dedupe_key: key, source_ref: ref, target_name: 'untrusted' },
  }, when);
  const saved = () => JSON.stringify([...store.rows]);
  return { store, bucket, proofs, inactive, guard, sources, restart, a, b, c, fromC, produce, submit, saved };
}

describe('guarded pass sources', () => {
  it('keeps verified published and computed inputs through replacement and pruning for offline first arrival', async () => {
    const { sources, fromC, proofs, produce, submit, saved, bucket } = setup();
    const computed = produce();
    const published = produce({
      effective: { ...computed.effective, name: 'private-published', origin: 'personal' },
      evidence: { kind: 'published', artifactSha256: artifact, rowIndex: 0, rowSha256: row },
    });
    for (const proof of [published, computed]) {
      Object.assign(proof, { irrelevant: 'never-persist' });
      Object.assign(proof.effective, { metadata: 'never-persist' });
      expect(await sources().register(fromC, proof.reference)).toBe(proof.reference);
      expect(await sources().register(fromC, proof.reference)).toBe(proof.reference);
    }
    for (const digest of [artifact, row, orbit, inputs]) expect(saved()).toContain(digest);
    expect(saved()).not.toContain('never-persist');
    proofs.clear();
    produce({ effective: { ...computed.effective, name: 'replacement' } });
    expect(await submit(published.reference, 'website', 'shot')).toBe('committed');
    expect(await submit(computed.reference, 'device')).toBe('committed');
    expect([...bucket.files.values()].map(body => JSON.parse(body))).toEqual([
      { target_name: 'private-published', action: 'shoot', dedupe_key: 'shot' },
      { target_name: 'private-override', action: 'skip' },
    ].map(fields => ({ ...fields, target_id: 'catalog-1', score_at_time: 62,
      pass_time: computed.pass.passTime, profile: 'sample', received_at: when.toISOString().replace('.000', '') })));
    expect(sources().resolveSource(fromC, computed.reference)?.visibility).toBe('private');
    expect(sources().resolveSource(fromC, computed.reference)?.contributions).toEqual(computed.effective.contributions);
    expect(saved()).not.toContain('untrusted');
  });

  it('admits empty lineage only for a verified catalog input and never rebinds an issued reference', async () => {
    const { produce, sources, fromC, submit, bucket } = setup();
    const original = produce();
    const reference = original.reference;
    expect(await sources().register(fromC, reference)).toBe(reference);
    const catalog = produce({ effective: { ...original.effective, origin: 'catalog', name: 'public', contributions: [] } });
    expect(await sources().register(fromC, catalog.reference)).toBe(catalog.reference);
    expect(sources().resolveSource(fromC, catalog.reference)?.visibility).toBe('public');
    produce({ ...catalog, reference });
    expect(await sources().register(fromC, reference)).toBeUndefined();
    expect(await submit(reference, 'device', 'old')).toBe('committed');
    expect(JSON.parse([...bucket.files.values()][0]!).target_name).toBe('private-override');
  });

  it('does not register client fields, unresolved proof, mismatched scopes, malformed inputs or broken lineage', async () => {
    const { sources, proofs, fromC, produce, saved, bucket, submit } = setup();
    const base = produce();
    const { effective, pass } = base;
    const invalid: Partial<VerifiedPass>[] = [
      { actorGeneration: 'b' }, { profileGeneration: 'pc' }, { revision: 'stale' }, { expiresAt: when.getTime() },
      { pass: { ...pass, targetId: 'other' } }, { pass: { ...pass, passTime: 'bad' } },
      { pass: { ...pass, passTime: '2026-02-30T10:00:00Z' } }, { pass: { ...pass, passTime: '2026-05-01' } },
      { effective: { ...effective, name: 'x'.repeat(201) } },
      { pass: { ...pass, score: NaN } }, { effective: { ...effective, lat: 98 } },
      { effective: { ...effective, contributions: [] } }, { effective: { ...effective, origin: 'catalog' } },
      { effective: { ...effective, contributions: [...effective.contributions, ...effective.contributions] } },
      { effective: { ...effective, contributions: [{ actorGeneration: 'a', version: ' ' }] } },
      { evidence: { kind: 'computed', orbitSha256: '', targetInputsSha256: inputs } },
      { evidence: { kind: 'computed', orbitSha256: orbit, targetInputsSha256: 'wrong' } },
      { evidence: { kind: 'published', artifactSha256: artifact, rowIndex: -1, rowSha256: row } },
      { evidence: { kind: 'published', artifactSha256: artifact, rowIndex: 1, rowSha256: 'missing' } },
    ];
    const before = saved();
    expect(await sources().register(fromC, base as unknown as string)).toBeUndefined();
    expect(await sources().register(fromC, crypto.randomUUID())).toBeUndefined();
    const wrongRef = crypto.randomUUID();
    proofs.set(wrongRef, base);
    expect(await sources().register(fromC, wrongRef)).toBeUndefined();
    for (const bad of invalid) {
      const { reference } = produce(bad);
      expect(await sources().register(fromC, reference)).toBeUndefined();
      expect(await submit(reference, 'device')).toBe('closed');
      expect(await submit(reference, 'website', 'shot')).toBe('closed');
    }
    expect(saved()).toBe(before);
    expect(bucket.calls).toEqual([]);
  });

  it('requires current grants, actor, owner, input contributors and profile revision at issue and lookup', async () => {
    const { sources, fromC, b, c, produce, inactive, guard, submit, bucket } = setup();
    const { reference } = produce();
    expect(await sources().register(fromC, reference)).toBe(reference);
    for (const scope of [c, b, { ...fromC, currentRevision: 'stale' }, { ...fromC, profile: 'different' }]) {
      expect(await sources().register(scope, reference)).toBeUndefined();
      expect(sources().resolveSource(scope, reference)).toBeUndefined();
    }
    for (const id of ['a', 'b', 'c']) {
      inactive.add(id);
      expect(await sources().register(fromC, produce().reference)).toBeUndefined();
      expect(sources().resolveSource(fromC, reference)).toBeUndefined();
      inactive.delete(id);
    }
    guard.granted = false;
    expect(await sources().register(fromC, produce().reference)).toBeUndefined();
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    expect(await submit(reference, 'device')).toBe('closed');
    expect(bucket.calls).toEqual([]);
  });

  it('rolls back the whole registration and keeps a failed cleanup retryable', async () => {
    const { sources, fromC, produce, guard, store, saved } = setup();
    const { reference } = produce();
    const before = saved();
    const put = store.put.bind(store);
    store.put = (key, value) => {
      put(key, value);
      if (key.startsWith('monthly:source:live:')) throw new Error('interrupted');
    };
    await expect(sources().register(fromC, reference)).rejects.toThrow('interrupted');
    expect(saved()).toBe(before);
    store.put = put;
    expect(await sources().register(fromC, reference)).toBe(reference);
    const registered = saved();
    guard.now += 1000;
    const remove = store.delete.bind(store);
    store.delete = key => { remove(key); throw new Error('interrupted'); };
    await expect(sources().sweep()).rejects.toThrow('interrupted');
    expect(saved()).toBe(registered);
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    store.delete = remove;
    await sources().sweep();
    expect(saved()).not.toContain('private-');
    guard.now -= 1000;
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    expect(await sources().register(fromC, reference)).toBeUndefined();
  });

  it('cannot return a registration raced by revocation and never reinstates that proof after a restart', async () => {
    const { sources, fromC, produce, store, saved, submit } = setup();
    const { reference } = produce();
    store.sync = async () => {
      store.sync = async () => {};
      await sources().revoke(reference);
    };
    expect(await sources().register(fromC, reference)).toBeUndefined();
    expect(await sources().register(fromC, reference)).toBeUndefined();
    expect(await submit(reference, 'website')).toBe('closed');
    expect(saved()).not.toContain('private-');
    const future = produce();
    await sources().revoke(future.reference);
    expect(await sources().register(fromC, future.reference)).toBeUndefined();
  });

  it.each(['a', 'b', 'c', 'expiry'])('cleans up an unused input on %s even without a log reservation', async id => {
    const { sources, fromC, produce, guard, saved, a, b, c, restart, submit, bucket } = setup();
    const { reference } = produce();
    const independent = { ...b, profileGeneration: 'independent',
      currentRevision: restart().register('independent', 'b', 'sample') };
    const peer = produce({ actorGeneration: 'b', expiresAt: guard.now + 5000,
      effective: { id: 'public', name: 'other', lat: 0, lon: 0, contributions: [], origin: 'catalog' },
      pass: { targetId: 'public', passTime: '2026-06-01T00:00:00Z' } });
    expect(await sources().register(fromC, reference)).toBe(reference);
    const control = produce({ ...peer, reference: crypto.randomUUID(),
      profileGeneration: independent.profileGeneration, revision: independent.currentRevision });
    expect(await sources().register(b, peer.reference)).toBe(peer.reference);
    expect(await sources().register(independent, control.reference)).toBe(control.reference);
    if (id === 'expiry') guard.now += 1000;
    else expect(await restart().acceptDeletion(id === 'a' ? a : id === 'b' ? b : c)).toBe(true);
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    expect(await submit(reference, 'device')).toBe('closed');
    await sources().sweep();
    await sources().sweep();
    expect(saved()).not.toContain('private-');
    expect(saved()).not.toContain('catalog-1');
    expect(saved()).not.toContain('2026-05-01T11:33:00Z');
    expect(await sources().register(fromC, reference)).toBeUndefined();
    expect(!!sources().resolveSource(independent, control.reference)).toBe(id !== 'b');
    expect(!!sources().resolveSource(b, peer.reference)).toBe(id === 'expiry');
    if (id === 'a' || id === 'c') {
      const current = { ...b, currentRevision: restart().revision('pb')! };
      expect(current.currentRevision).not.toBe(b.currentRevision);
      expect(await restart().resume(id)).toBe(true);
      expect(sources().resolveSource(current, peer.reference)).toBeUndefined();
      expect(await sources().register(current, peer.reference)).toBeUndefined();
    }
    expect(bucket.calls).toEqual([]);
  });

  it('erases the source and writer copies after a contributor deletion, blocks stale replay and preserves the action', async () => {
    const { sources, fromC, a, b, restart, produce, saved, submit, bucket, guard } = setup();
    const { reference } = produce();
    const second = produce({ effective: { id: 'unrelated', name: 'unrelated', lat: 1, lon: 5,
      origin: 'catalog', contributions: [] }, pass: { targetId: 'unrelated', passTime: '2026-05-01T13:15:00Z' } });
    expect(await sources().register(fromC, reference)).toBe(reference);
    expect(await sources().register(fromC, second.reference)).toBe(second.reference);
    expect(await submit(reference, 'device', 'private-key')).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    const fresh = { ...b, currentRevision: restart().revision('pb')! };
    expect(fresh.currentRevision).not.toBe(b.currentRevision);
    expect(sources().resolveSource(fromC, second.reference)).toBeUndefined();
    expect(sources().resolveSource({ ...fresh, actorGeneration: 'c' }, second.reference)).toBeUndefined();
    guard.ready = false;
    await sources().sweep();
    expect(await restart().resume('a')).toBe(false);
    expect(restart().survivors(fresh)).toBeUndefined();
    guard.ready = true;
    expect(await restart().resume('a')).toBe(true);
    expect(restart().survivors(fresh)).toEqual([
      { id: expect.any(String), action: 'shoot', receivedAt: '2026-05-01T00:00:00Z' },
    ]);
    expect(await submit(reference, 'website', 'private-key')).toBe('closed');
    expect(bucket.files.size).toBe(0);
    for (const erased of ['private-', 'catalog-1', 'unrelated', orbit, inputs]) expect(saved()).not.toContain(erased);
  });
});

describe('source-aware cleanup', () => {
  it.each(['a', 'c'])('advances and holds a shared profile for an unused source tied to %s', async actor => {
    const { a, b, c, guard, restart, sources, fromC, produce, saved, bucket } = setup();
    const { reference } = produce();
    expect(await sources().register(fromC, reference)).toBe(reference);
    guard.ready = false;
    expect(await restart().acceptDeletion(actor === 'a' ? a : c)).toBe(true);
    const current = { ...b, currentRevision: restart().revision('pb')! };
    expect(current.currentRevision).not.toBe(b.currentRevision);
    expect(restart().supersededAt('pb', b.currentRevision)).toBe(guard.now);
    expect(restart().survivors(current)).toBeUndefined();
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    expect(await restart().resume(actor)).toBe(false);
    expect(saved()).not.toContain('private-override');
    expect(restart().pending()).toEqual([actor]);
    guard.ready = true;
    expect(await restart().resume(actor)).toBe(true);
    expect(restart().survivors(current)).toEqual([]);
    expect(restart().survivors(b)).toBeUndefined();
    expect(await sources().register(fromC, reference)).toBeUndefined();
    expect(bucket.calls).toEqual([]);
  });

  it('cannot release holds after a missing deletion or a lost sweep sync, even without a resolver', async () => {
    const { a, b, guard, sources, restart, fromC, produce, saved, store, bucket } = setup();
    const { reference } = produce();
    expect(await sources().register(fromC, reference)).toBe(reference);
    expect(await restart().acceptDeletion(a)).toBe(true);
    const current = { ...b, currentRevision: restart().revision('pb')! };
    const unbound = () => new MonthlyAuthority(store, bucket, guard);
    const remove = store.delete.bind(store);
    store.delete = () => {};
    await expect(unbound().resume('a')).rejects.toThrow('source cleanup');
    expect(saved()).toContain('private-override');
    expect(unbound().pending()).toEqual(['a']);
    store.delete = remove;
    store.sync = async () => {
      if (!saved().includes('private-override')) throw new Error('lost sync');
    };
    await expect(unbound().resume('a')).rejects.toThrow('lost sync');
    expect(unbound().pending()).toEqual(['a']);
    expect(unbound().survivors(current)).toBeUndefined();
    store.sync = async () => {};
    expect(await unbound().resume('a')).toBe(true);
    expect(saved()).not.toContain('private-override');
    expect(unbound().survivors(current)).toEqual([]);
  });

  it('rolls back source-only invalidation if acceptance fails before recording the job', async () => {
    const { a, b, sources, restart, fromC, produce, store, saved } = setup();
    const { reference } = produce();
    expect(await sources().register(fromC, reference)).toBe(reference);
    const before = saved();
    const put = store.put.bind(store);
    store.put = (key, value) => {
      put(key, value);
      if (key === 'monthly:authority:job:a') throw new Error('interrupted');
    };
    await expect(restart().acceptDeletion(a)).rejects.toThrow('interrupted');
    expect(saved()).toBe(before);
    expect(restart().revision('pb')).toBe(b.currentRevision);
    expect(sources().resolveSource(fromC, reference)?.reference).toBe(reference);
    store.put = put;
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(restart().revision('pb')).not.toBe(b.currentRevision);
  });

  it('leaves a deletion accepted during the sweep pending until its own sweep', async () => {
    const { a, b, sources, restart, fromC, produce, store, saved } = setup();
    const { reference } = produce();
    expect(await sources().register(fromC, reference)).toBe(reference);
    store.sync = async () => {
      store.sync = async () => {};
      expect(await restart().acceptDeletion(a)).toBe(true);
    };
    expect((await restart().recover()).pending).toEqual(['a']);
    const current = { ...b, currentRevision: restart().revision('pb')! };
    expect(restart().survivors(current)).toBeUndefined();
    expect(sources().resolveSource(fromC, reference)).toBeUndefined();
    expect((await restart().recover()).pending).toEqual([]);
    expect(saved()).not.toContain('private-override');
    expect(restart().survivors(current)).toEqual([]);
  });

  it('recovers concurrent holds and expires independent sources without any pending monthly job', async () => {
    const { a, b, c, guard, sources, restart, fromC, produce, store, bucket } = setup();
    const other = { ...b, profileGeneration: 'other', currentRevision: restart().register('other', 'b', 'sample') };
    const proof = produce();
    const issue = async (expiresAt: number) => {
      const value = produce({ actorGeneration: 'b', profileGeneration: 'other', revision: other.currentRevision,
        effective: { ...proof.effective, origin: 'catalog', contributions: [] }, expiresAt });
      expect(await sources().register(other, value.reference)).toBe(value.reference);
      return value.reference;
    };
    const one = await issue(guard.now + 2000), two = await issue(guard.now + 3000);
    expect(await sources().register(fromC, proof.reference)).toBe(proof.reference);
    expect(await restart().acceptDeletion(a)).toBe(true);
    const afterA = restart().revision('pb')!;
    expect(await restart().acceptDeletion(c)).toBe(true);
    const current = { ...b, currentRevision: restart().revision('pb')! };
    expect(current.currentRevision).not.toBe(afterA);
    guard.ready = false;
    const recover = () => new MonthlyAuthority(store, bucket, guard, () => guard.now).recover();
    expect(await recover()).toEqual({ pending: ['a', 'c'], nextSourceExpiry: guard.now + 2000 });
    expect(restart().survivors(current)).toBeUndefined();
    guard.ready = true;
    expect(await restart().resume('a')).toBe(true);
    expect(restart().survivors(current)).toBeUndefined();
    expect(await recover()).toEqual({ pending: [], nextSourceExpiry: guard.now + 2000 });
    expect(restart().survivors(current)).toEqual([]);
    guard.now += 2000;
    expect(await recover()).toEqual({ pending: [], nextSourceExpiry: guard.now + 1000 });
    expect(sources().resolveSource(other, one)).toBeUndefined();
    expect(sources().resolveSource(other, two)?.reference).toBe(two);
    guard.now += 1000;
    expect((await recover()).nextSourceExpiry).toBeUndefined();
    guard.now -= 3000;
    expect(await sources().register(other, one)).toBeUndefined();
    expect(await sources().register(other, two)).toBeUndefined();
    expect(restart().revision('other')).toBe(other.currentRevision);
    expect(bucket.calls).toEqual([]);
  });
});
