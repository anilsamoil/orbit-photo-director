import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { MonthlyAuthority } from '../src/monthly-authority';
import type { ReviewedImport } from '../src/target-approvals';
import { TargetSettlement } from '../src/target-settlement';
import { Bucket } from './monthly-sqlite-entry';

class Ledger {
  rows = new Map<string, string>();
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
    const before = new Map(this.rows);
    try { return run(); } catch (error) { this.rows = before; throw error; }
  }
  async sync() {}
}

const origin = 'https://example.invalid';
const stamp = '2026-12-16T13:01:02Z';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const record = { id: 'personal:demo:one', name: 'Island', lat: 1, lon: -2, priority: 3, createdAt: stamp };

async function fixture() {
  const store = new Ledger(), bucket = new Bucket();
  const producer = new Map<string, ReviewedImport>();
  const inactive = new Set<string>();
  const access = {
    granted: true, clean: false,
    active: (id: string) => !inactive.has(id), canWrite: () => access.granted, targetsClean: () => access.clean,
  };
  const restart = () => {
    const authority = new MonthlyAuthority(store, new Bucket(), access);
    const imports = authority.targetImports(bucket, id => producer.get(id));
    return { authority, imports, service: imports.bootstrap };
  };
  const { authority, imports, service } = restart();
  const home = (id: string) => ({
    actorGeneration: id, profileGeneration: 'p-' + id, profile: 'demo',
    currentRevision: authority.register('p-' + id, id, 'demo'),
  });
  const contributor = home('author'), owner = home('owner'), editor = home('editor'), unrelated = home('other');
  const scope = { ...owner, actorGeneration: editor.actorGeneration };
  const seed = new TargetSettlement(store, bucket, {
    admitted: (_, mode) => mode === 'seed', approved: (_, binding) => binding.mode === 'seed',
  });
  const old = { targets: [], removed: { ids: ['coast'], updatedAt: stamp } };
  expect((await seed.seed(owner, old, crypto.randomUUID())).status).toBe(200);
  bucket.calls.length = 0;
  const seedOther = () => seed.seed(unrelated, old, crypto.randomUUID());
  function review(machine = false, overrides: Partial<ReviewedImport> = {}) {
    const replacement = machine ? { targets: [record] }
      : { targets: [record], removedCuratedIds: ['ridge'], removedCuratedUpdatedAt: stamp };
    const sourceApproval = overrides.sourceApproval ?? crypto.randomUUID();
    const sourceSHA256 = hash(JSON.stringify(replacement, null, 2));
    const body = JSON.stringify({
      dataRevision: overrides.dataRevision ?? scope.currentRevision,
      profileGeneration: overrides.profileGeneration ?? scope.profileGeneration,
      replacement, sourceApproval, sourceSHA256,
    });
    const proof = {
      sourceApproval, sourceSHA256, payloadSHA256: hash(body), sourceVersion: crypto.randomUUID(),
      actorGeneration: scope.actorGeneration, profile: scope.profile, profileGeneration: scope.profileGeneration,
      revision: 1, dataRevision: scope.currentRevision, provenance: crypto.randomUUID(),
      contributors: [contributor.actorGeneration], origin, ...overrides,
    };
    producer.set(sourceApproval, proof);
    const bytes = new TextEncoder().encode(body);
    const apply = (target = service, acting = scope) => machine
      ? target.replace(acting, origin, '"1"', bytes) : target.replacePair(acting, origin, '"1"', bytes);
    return { proof, apply, id: sourceApproval };
  }
  return { store, bucket, producer, access, inactive, restart, authority, imports, service, review,
    scope, owner, contributor, editor, unrelated, seedOther };
}

it.each([true, false])('applies an immutable registered approval after restart (machine %s)', async machine => {
  const { review, imports, service, scope, restart, producer, store } = await fixture();
  const { id, proof, apply } = review(machine);
  expect(await apply()).toEqual({ status: 403 });
  expect(await imports.register(id)).toBe(true);
  expect(await imports.register(id)).toBe(true);
  producer.set(id, { ...proof, payloadSHA256: 'b'.repeat(64) });
  expect(await imports.register(id)).toBe(false);
  producer.clear();
  const fresh = restart();
  expect(await fresh.imports.recover()).toBe(true);
  const result = await apply(fresh.service);
  expect(result).toMatchObject({ status: 200, etag: '"2"', body: {
    targets: [record], removedCuratedIds: [machine ? 'coast' : 'ridge'],
  } });
  expect(await service.read(scope)).toEqual(result);
  expect(await apply()).toEqual({ status: 412 });
  expect(JSON.stringify([...store.rows])).not.toContain(record.name);
});

it('requires a reviewed version, valid digests, canonical scope and distinct contributors', async () => {
  const { review, imports, store, producer } = await fixture();
  const before = new Map(store.rows);
  for (const changes of [
    { contributors: [] }, { contributors: ['author', 'author'] }, { contributors: [''] },
    { profile: 'other' }, { profileGeneration: 'bad' }, { dataRevision: 'bad' }, { revision: 0 },
    { sourceVersion: 'bad' }, { sourceSHA256: 'bad' }, { provenance: 'bad' }, { payloadSHA256: 'bad' },
    { origin: origin + '/' }, { actorGeneration: '' },
  ]) {
    const { id } = review(false, changes);
    expect(await imports.register(id)).toBe(false);
  }
  const { id } = review();
  producer.delete(id);
  expect(await imports.register(id)).toBe(false);
  expect(store.rows).toEqual(before);
});

it('prevents another editor using the same approval or another review reusing its provenance', async () => {
  const { review, imports, owner, service, bucket } = await fixture();
  const { id, apply, proof } = review();
  expect(await imports.register(id)).toBe(true);
  expect(await imports.register(review(false, { provenance: proof.provenance }).id)).toBe(false);
  expect(await apply(service, owner)).toEqual({ status: 403 });
  expect(bucket.starts).toHaveLength(2);
});

it('closes a retired version across approvals, restarts and newly issued references', async () => {
  const { review, imports, restart, store } = await fixture();
  const { id, proof, apply } = review();
  const same = review(false, { sourceVersion: proof.sourceVersion });
  expect(await imports.register(id)).toBe(true);
  expect(await imports.register(same.id)).toBe(true);
  await imports.retire(proof.sourceVersion);
  const fresh = restart();
  expect(await apply(fresh.service)).toEqual({ status: 403 });
  expect(await same.apply(fresh.service)).toEqual({ status: 403 });
  expect(await fresh.imports.register(id)).toBe(false);
  expect(await fresh.imports.register(review(false, { sourceVersion: proof.sourceVersion }).id)).toBe(false);
  expect(JSON.stringify([...store.rows])).not.toContain(proof.payloadSHA256);
  expect(JSON.stringify([...store.rows])).not.toContain(proof.sourceSHA256);
});

it.each(['grant', 'owner', 'editor', 'author', 'retire'])('rechecks %s before the second upload', async fault => {
  const { bucket, inactive, access, review, imports, store } = await fixture();
  const { id, apply, proof } = review();
  expect(await imports.register(id)).toBe(true);
  const old = new Map(bucket.files);
  bucket.before = async step => {
    if (step !== 'reply' || bucket.starts.length !== 3) return;
    if (fault === 'grant') access.granted = false;
    else if (fault === 'retire') await imports.retire(proof.sourceVersion);
    else inactive.add(fault);
  };
  expect(await apply()).toEqual({ status: 503 });
  expect(bucket.starts).toHaveLength(3);
  expect(bucket.files).toEqual(old);
  expect(bucket.uploads.size).toBe(0);
  expect(store.list('targets:pending:')).toEqual([]);
});

it('advances contributor-only destinations and holds new reviews until cleanup', async () => {
  const { authority, contributor, review, imports, restart, scope, unrelated, access, store } = await fixture();
  const { id, apply, proof } = review();
  expect(await imports.register(id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  const fresh = restart();
  const revision = fresh.authority.revision(scope.profileGeneration)!;
  expect(revision).not.toBe(scope.currentRevision);
  expect(fresh.authority.revision(unrelated.profileGeneration)).toBe(unrelated.currentRevision);
  expect(await apply(fresh.service)).toEqual({ status: 403 });
  expect(await fresh.service.read(scope)).toEqual({ status: 403 });
  // Model target cleanup finishing before the deletion coordinator releases its hold.
  const pointer = 'targets:current:' + scope.profileGeneration;
  const pair = store.get<{ scope: typeof scope }>(pointer)!;
  pair.scope.currentRevision = revision;
  store.put(pointer, pair);
  const clean = review(false, { contributors: ['other'], dataRevision: revision });
  expect(await fresh.imports.register(clean.id)).toBe(false);
  expect(await fresh.authority.resume(contributor.actorGeneration)).toBe(false);
  access.clean = true;
  expect(await fresh.authority.resume(contributor.actorGeneration)).toBe(true);
  expect(await fresh.imports.register(clean.id)).toBe(true);
  const retired = review(false, { dataRevision: revision, sourceVersion: proof.sourceVersion, contributors: ['other'] });
  expect(await fresh.imports.register(retired.id)).toBe(false);
  expect(await fresh.imports.register(review(false, { dataRevision: revision }).id)).toBe(false);
});

it('retains committed contributor links after retirement and removes them on deletion', async () => {
  const { review, imports, restart, contributor, scope, store } = await fixture();
  const { id, proof, apply } = review();
  expect(await imports.register(id)).toBe(true);
  expect((await apply()).status).toBe(200);
  await imports.retire(proof.sourceVersion);
  const fresh = restart();
  expect(await fresh.authority.acceptDeletion(contributor)).toBe(true);
  expect(await fresh.authority.resume(contributor.actorGeneration)).toBe(false);
  expect(fresh.authority.revision(scope.profileGeneration)).not.toBe(scope.currentRevision);
  expect(JSON.stringify(store.list('target-import:'))).not.toContain(contributor.actorGeneration);
});

it('does not issue a review in advance for an uncommitted revision', async () => {
  const { imports, review, store } = await fixture();
  expect(await imports.register(review(false, { revision: 2 }).id)).toBe(false);
  expect(store.list('target-import:live:')).toHaveLength(0);
});

it('cannot replace the reviewed bytes or contributors under the same source version', async () => {
  const { imports, review } = await fixture();
  const { id, proof: { sourceVersion } } = review();
  expect(await imports.register(id)).toBe(true);
  expect(await imports.register(review(true, { sourceVersion }).id)).toBe(false);
  expect(await imports.register(review(false, { sourceVersion, contributors: ['other'] }).id)).toBe(false);
});

it('does not confirm a review retired during the registration sync', async () => {
  const { imports, store, review } = await fixture();
  const { id, proof, apply } = review();
  store.sync = async () => {
    store.sync = async () => {};
    await imports.retire(proof.sourceVersion);
  };
  expect(await imports.register(id)).toBe(false);
  expect(await apply()).toEqual({ status: 403 });
});

it('rolls back import closure with a failed contributor deletion transaction', async () => {
  const { authority, store, contributor, imports, review } = await fixture();
  const { id, apply } = review();
  expect(await imports.register(id)).toBe(true);
  const rows = new Map(store.rows);
  const put = store.put.bind(store);
  store.put = (key, value) => {
    put(key, value);
    if (key.startsWith('monthly:authority:job:')) throw new Error('interrupted');
  };
  await expect(authority.acceptDeletion(contributor)).rejects.toThrow('interrupted');
  expect(store.rows).toEqual(rows);
  expect((await apply()).status).toBe(200);
});

it('holds the old pointer if contributor indexing fails in the commit transaction', async () => {
  const { store, imports, review, bucket } = await fixture();
  const { id, apply } = review();
  expect(await imports.register(id)).toBe(true);
  const rows = new Map(store.rows), files = new Map(bucket.files);
  const put = store.put.bind(store);
  store.put = (key, value) => {
    put(key, value);
    if (key.startsWith('target-import:link:')) throw new Error('interrupted');
  };
  expect(await apply()).toEqual({ status: 503 });
  expect(store.rows).toEqual(rows);
  expect(bucket.files).toEqual(files);
});

it('suppresses the next upload on deletion and keeps an unrelated generation available', async () => {
  const { authority, contributor, review, scope, imports, bucket, unrelated, service } = await fixture();
  const { id, apply } = review();
  expect(await imports.register(id)).toBe(true);
  bucket.before = async step => {
    if (step === 'reply' && bucket.starts.length === 3) await authority.acceptDeletion(contributor);
  };
  expect(await apply()).toEqual({ status: 503 });
  expect(bucket.starts).toHaveLength(3);
  expect(bucket.files.size).toBe(2);
  expect(await service.read(scope)).toEqual({ status: 403 });
  expect(await service.read(unrelated)).toEqual({ status: 404 });
});

it('withholds a successful write response when its approval closes after commit', async () => {
  const { imports, review, scope, service, store } = await fixture();
  const { id, proof, apply } = review();
  expect(await imports.register(id)).toBe(true);
  store.sync = async () => {
    if (store.list<{ revision: number }>('targets:current:')[0]?.revision !== 2) return;
    store.sync = async () => {};
    await imports.retire(proof.sourceVersion);
  };
  expect(await apply()).toEqual({ status: 403 });
  expect(await service.read(scope)).toMatchObject({ status: 200, etag: '"2"' });
});

it.each(['owner', 'hold'])('retires the last version reference when a destination closes (%s)', async mode => {
  const { authority, imports, review, owner, contributor, unrelated, seedOther, restart, store } = await fixture();
  expect((await seedOther()).status).toBe(200);
  // Neither account being deleted supplied the reviewed bytes.
  const { id, proof } = review(false, { contributors: ['editor'] });
  expect(await imports.register(id)).toBe(true);
  if (mode === 'hold') expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(mode === 'owner' ? owner : contributor)).toBe(true);
  expect(JSON.stringify(store.list('target-import:'))).not.toContain(proof.payloadSHA256);
  const other = { profileGeneration: unrelated.profileGeneration, dataRevision: unrelated.currentRevision };
  const fresh = restart();
  const reused = { ...other, sourceVersion: proof.sourceVersion };
  expect(await fresh.imports.register(review(true, { ...reused, contributors: ['editor'] }).id)).toBe(false);
  expect(await fresh.imports.register(review(false, { ...reused, contributors: ['other'] }).id)).toBe(false);
  expect(await fresh.imports.register(review(false, { ...other, contributors: ['editor'] }).id)).toBe(true);
});

it('preserves another live destination while enforcing immutable version metadata', async () => {
  const { authority, imports, review, owner, unrelated, seedOther, scope } = await fixture();
  expect((await seedOther()).status).toBe(200);
  const { id, proof } = review();
  const other = { profileGeneration: unrelated.profileGeneration, dataRevision: unrelated.currentRevision };
  const shared = { ...other, sourceVersion: proof.sourceVersion };
  const second = review(false, shared);
  expect(await imports.register(id)).toBe(true);
  expect(await imports.register(second.id)).toBe(true);
  expect(await authority.acceptDeletion(owner)).toBe(true);
  expect(await imports.register(review(true, shared).id)).toBe(false);
  const acting = { ...unrelated, actorGeneration: scope.actorGeneration };
  expect((await second.apply(imports.bootstrap, acting)).status).toBe(200);
});

it('does not confirm a review if a newer pair commits during registration sync', async () => {
  const { imports, store, review } = await fixture();
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  store.sync = async () => {
    store.sync = async () => {};
    expect((await first.apply()).status).toBe(200);
  };
  expect(await imports.register(review().id)).toBe(false);
});

function pauseOnce(bucket: Bucket, step: string, starts: number) {
  let announce!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  bucket.before = async action => {
    if (action !== step || bucket.starts.length !== starts) return;
    bucket.before = async () => {};
    announce();
    await waiting;
  };
  return { entered, release };
}

it('owner deletion retires every owned generation without closing an unrelated live write', async () => {
  const { authority, owner, store, bucket, seedOther, unrelated, imports, review, service, scope } = await fixture();
  const second = { ...owner, profileGeneration: 'second', currentRevision: authority.register('second', 'owner', 'demo') };
  const seed = new TargetSettlement(store, bucket, { admitted: (_, mode) => mode === 'seed', approved: () => true });
  expect((await seed.seed(second, { targets: [], removed: { ids: [], updatedAt: stamp } }, crypto.randomUUID())).status)
    .toBe(200);
  const owned = [...bucket.files.keys()];
  expect(owned).toHaveLength(4);
  expect((await seedOther()).status).toBe(200);
  const other = { ...unrelated, actorGeneration: scope.actorGeneration };
  const write = review(false, { profileGeneration: other.profileGeneration, dataRevision: other.currentRevision });
  expect(await imports.register(write.id)).toBe(true);
  const gate = pauseOnce(bucket, 'putPart', 7);
  const active = write.apply(service, other);
  await gate.entered;
  try {
    expect(await authority.acceptDeletion(owner)).toBe(true);
    expect(store.list('targets:current:')).toHaveLength(1);
    expect(store.list('targets:retired:')).toHaveLength(2);
    expect(owned.every(key => bucket.files.has(key))).toBe(true);
    expect(await service.read(owner)).toEqual({ status: 403 });
    expect(await authority.resume(owner.actorGeneration)).toBe(true);
    expect(owned.some(key => bucket.files.has(key))).toBe(false);
    expect(store.list('targets:retired:')).toEqual([]);
    expect(bucket.uploads.size).toBe(1);
    expect(await service.read(other)).toMatchObject({ status: 200, etag: '"1"' });
  } finally {
    gate.release();
  }
  expect(await active).toMatchObject({ status: 200, etag: '"2"' });
  expect(bucket.files.size).toBe(2);
});

it('overlapping owner and contributor deletions wait for the last pinned superseded pair', async () => {
  const { authority, owner, bucket, store, contributor, imports, review, service, scope, access } = await fixture();
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  const pinned = new Map(bucket.files);
  const gate = pauseOnce(bucket, 'read', 2);
  const read = service.read(scope);
  await gate.entered;
  try {
    expect((await write.apply()).status).toBe(200);
    expect(bucket.files.size).toBe(4);
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    expect(await authority.acceptDeletion({ ...owner, currentRevision: authority.revision(owner.profileGeneration)! }))
      .toBe(true);
    access.clean = true;
    expect(await authority.resume('owner')).toBe(false);
    expect(await authority.resume('author')).toBe(false);
    expect(authority.pending().sort()).toEqual(['author', 'owner']);
    expect(bucket.files).toEqual(pinned);
    expect(store.list('targets:retired:')).toHaveLength(1);
  } finally {
    gate.release();
  }
  expect(await read).toEqual({ status: 403 });
  expect((await authority.recover()).pending).toEqual([]);
  expect(bucket.files.size).toBe(0);
  expect(store.list('targets:')).toEqual([]);
});

it('owner deletion fences a delayed second part and cannot settle an unresolved upload', async () => {
  const { authority, imports, review, store, bucket, owner } = await fixture();
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  const gate = pauseOnce(bucket, 'putPart', 4);
  const active = write.apply();
  await gate.entered;
  bucket.before = async step => { if (step === 'abort') throw new Error('unconfirmed'); };
  try {
    expect(bucket.files.size).toBe(3);
    expect(bucket.starts).toHaveLength(4);
    // The fixture clears its call log after seeding. Only the first staged
    // document can reach completion before the second part is released.
    expect(bucket.calls.filter(step => step === 'complete')).toEqual(['complete']);
    expect(await authority.acceptDeletion(owner)).toBe(true);
    expect(store.get('targets:current:p-owner')).toBeUndefined();
    expect(store.get('targets:pending:p-owner')).toMatchObject({ closing: true });
    expect(await authority.resume('owner')).toBe(false);
    expect(bucket.uploads.size).toBe(1);
  } finally {
    gate.release();
  }
  expect(await active).toEqual({ status: 503 });
  expect(bucket.calls.filter(step => step === 'complete')).toEqual(['complete']);
  expect(authority.pending()).toEqual(['owner']);
  bucket.before = async () => {};
  expect(await authority.resume('owner')).toBe(true);
  expect(bucket.files.size + bucket.uploads.size).toBe(0);
  expect(store.list('targets:')).toEqual([]);
});

it('rolls back the owner pointer and retirement if accepting deletion fails', async () => {
  const { owner, store, authority, service } = await fixture();
  const before = new Map(store.rows);
  const put = store.put.bind(store);
  store.put = (key, value) => {
    put(key, value);
    if (key === 'monthly:authority:job:owner') throw new Error('interrupted');
  };
  await expect(authority.acceptDeletion(owner)).rejects.toThrow('interrupted');
  expect(store.rows).toEqual(before);
  expect(await service.read(owner)).toMatchObject({ status: 200, etag: '"1"' });
});

it.each([true, false])('keeps the author and editor behind an owner-first purge (withdrawn %s)', async withdrawn => {
  const { authority, imports, review, bucket, store, owner, contributor, editor, unrelated } = await fixture();
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  expect((await write.apply()).status).toBe(200);
  if (withdrawn) await imports.retire(write.proof.sourceVersion);
  expect(await authority.acceptDeletion(owner)).toBe(true);
  expect(store.list('target-import:live:')).toEqual([]);
  expect(store.list('target-import:link:')).toEqual([]);
  bucket.before = async step => { if (step === 'remove') throw new Error('unconfirmed'); };
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  expect(await authority.acceptDeletion(editor)).toBe(true);
  expect(await authority.acceptDeletion(unrelated)).toBe(true);
  expect(await authority.resume('other')).toBe(true);
  expect(await authority.resume('author')).toBe(false);
  expect(await authority.resume('editor')).toBe(false);
  expect(await authority.resume('owner')).toBe(false);
  expect(authority.pending().sort()).toEqual(['author', 'editor', 'owner']);
  expect(bucket.files.size).toBe(2);
  bucket.before = async () => {};
  expect((await authority.recover()).pending).toEqual([]);
  expect(bucket.files.size).toBe(0);
  expect(store.list('targets:')).toEqual([]);
});

it('retains withdrawn pending-only dependencies while the second part cannot be aborted', async () => {
  const { authority, imports, review, bucket, store, owner, contributor, editor } = await fixture();
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  const gate = pauseOnce(bucket, 'putPart', 4);
  const active = write.apply();
  await gate.entered;
  bucket.before = async step => { if (step === 'abort') throw new Error('unknown'); };
  try {
    await imports.retire(write.proof.sourceVersion);
    expect(await authority.acceptDeletion(owner)).toBe(true);
    expect(await authority.resume('owner')).toBe(false);
    expect(store.list('targets:retired:')).toEqual([]);
    expect(store.list('targets:pending:')).toHaveLength(1);
    expect(bucket.files.size).toBe(1);
    expect(await authority.acceptDeletion(editor)).toBe(true);
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    expect(await authority.resume('editor')).toBe(false);
    expect(await authority.resume('author')).toBe(false);
  } finally {
    gate.release();
  }
  expect(await active).toEqual({ status: 503 });
  expect(bucket.calls.filter(step => step === 'complete')).toEqual(['complete']);
  expect(authority.pending().sort()).toEqual(['author', 'editor', 'owner']);
  bucket.before = async () => {};
  expect((await authority.recover()).pending).toEqual([]);
  expect(store.list('targets:')).toEqual([]);
  expect(bucket.files.size + bucket.uploads.size).toBe(0);
});

it('joins only still-pinned contributors after the owner already purged a newer pair', async () => {
  const { authority, imports, service, scope, review, bucket, owner, contributor, unrelated } = await fixture();
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  expect((await first.apply()).status).toBe(200);
  await imports.retire(first.proof.sourceVersion);
  const old = new Map(bucket.files);
  const gate = pauseOnce(bucket, 'read', 4);
  const read = service.read(scope);
  await gate.entered;
  try {
    const next = review(false, { revision: 2, contributors: ['other'] });
    expect(await imports.register(next.id)).toBe(true);
    const body = new TextEncoder().encode(JSON.stringify({
      dataRevision: scope.currentRevision, profileGeneration: scope.profileGeneration,
      replacement: { targets: [record], removedCuratedIds: ['ridge'], removedCuratedUpdatedAt: stamp },
      sourceApproval: next.id, sourceSHA256: next.proof.sourceSHA256,
    }));
    expect((await service.replacePair(scope, origin, '"2"', body)).status).toBe(200);
    expect(bucket.files.size).toBe(4);
    expect(await authority.acceptDeletion(owner)).toBe(true);
    expect(await authority.resume('owner')).toBe(false);
    expect(bucket.files).toEqual(old);
    expect(await authority.acceptDeletion(unrelated)).toBe(true);
    expect(await authority.resume('other')).toBe(true);
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    expect(await authority.resume('author')).toBe(false);
  } finally {
    gate.release();
  }
  expect(await read).toEqual({ status: 403 });
  expect((await authority.recover()).pending).toEqual([]);
  expect(bucket.files.size).toBe(0);
});

type AccountFixture = Awaited<ReturnType<typeof fixture>>;

// A different editor and source replace the pair after the first reviewed import.
async function replaceRows(f: AccountFixture, revision: number, targets: typeof record[], ids?: string[]) {
  const replacement = ids ? { targets, removedCuratedIds: ids, removedCuratedUpdatedAt: '2026-12-17T10:00:00Z' }
    : { targets };
  const sourceApproval = crypto.randomUUID(), sourceSHA256 = hash(JSON.stringify(replacement));
  const { profile, profileGeneration, currentRevision: dataRevision, actorGeneration } = f.owner;
  const body = JSON.stringify({ dataRevision, profileGeneration, replacement, sourceApproval, sourceSHA256 });
  f.producer.set(sourceApproval, {
    actorGeneration, profile, profileGeneration, dataRevision, revision, origin,
    sourceApproval, sourceSHA256, sourceVersion: crypto.randomUUID(), payloadSHA256: hash(body),
    provenance: crypto.randomUUID(), contributors: [f.unrelated.actorGeneration],
  });
  expect(await f.imports.register(sourceApproval)).toBe(true);
  const args = [f.owner, origin, '"' + revision + '"', new TextEncoder().encode(body)] as const;
  return ids ? f.service.replacePair(...args) : f.service.replace(...args);
}

const secondRow = { ...record, id: 'personal:demo:two', name: 'Valley', lat: 56, lon: 3 };

it.each(['machine hide', 'browser hide', 'target', 'edited target', 'unrelated'])
('tracks only retained rows through replacements after pruning the original pair (%s)', async mode => {
  const f = await fixture();
  const { authority, owner, imports, review, store, bucket, contributor, editor } = f;
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  expect((await first.apply()).status).toBe(200);
  await imports.retire(first.proof.sourceVersion);

  if (mode === 'machine hide') {
    expect(await replaceRows(f, 2, [secondRow])).toMatchObject({ status: 200, body: {
      targets: [secondRow], removedCuratedIds: ['ridge'],
    } });
  } else if (mode === 'browser hide') {
    expect((await replaceRows(f, 2, [secondRow], ['bay', 'ridge'])).status).toBe(200);
    expect((await replaceRows(f, 3, [], ['ridge'])).status).toBe(200);
  } else {
    expect((await replaceRows(f, 2, [secondRow, record], ['bay'])).status).toBe(200);
    const next = mode === 'edited target' ? { ...record, priority: 2 } : record;
    expect((await replaceRows(f, 3, [next, secondRow])).status).toBe(200);
    const last = mode === 'unrelated' ? secondRow : next;
    expect(await replaceRows(f, 4, [last])).toMatchObject({ status: 200, body: {
      targets: [last], removedCuratedIds: ['bay'],
    } });
  }
  expect(store.list('targets:retired:')).toEqual([]);
  expect(bucket.files.size).toBe(2);
  const metadata = JSON.stringify(store.list('targets:'));
  for (const value of [record.id, record.name, secondRow.id, secondRow.name, 'ridge', 'bay', stamp]) {
    expect(metadata).not.toContain(value);
  }
  expect(await authority.acceptDeletion(owner)).toBe(true);
  bucket.before = async step => { if (step === 'remove') throw new Error('unconfirmed'); };
  expect(await authority.resume('owner')).toBe(false);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  expect(await authority.acceptDeletion(editor)).toBe(true);
  const fresh = f.restart().authority;
  expect(await fresh.resume('author')).toBe(mode === 'unrelated');
  expect(await fresh.resume('editor')).toBe(mode === 'unrelated');
  expect(bucket.files.size).toBe(2);
  bucket.before = async () => {};
  expect((await fresh.recover()).pending).toEqual([]);
  expect(store.list('targets:')).toEqual([]);
  expect(bucket.files.size).toBe(0);
});

it('rejects a raced base without attaching the losing author or editor to the winning pair', async () => {
  const f = await fixture();
  const { authority, owner, imports, review, bucket, contributor, editor } = f;
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  const gate = pauseOnce(bucket, 'read', 2);
  const losing = first.apply();
  await gate.entered;
  try {
    expect((await replaceRows(f, 1, [secondRow], ['bay'])).status).toBe(200);
  } finally {
    gate.release();
  }
  expect(await losing).toEqual({ status: 412 });
  expect(bucket.files.size).toBe(2);
  expect(await authority.acceptDeletion(owner)).toBe(true);
  bucket.before = async step => { if (step === 'remove') throw new Error('unconfirmed'); };
  expect(await authority.resume('owner')).toBe(false);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  expect(await authority.acceptDeletion(editor)).toBe(true);
  expect(await authority.resume('author')).toBe(true);
  expect(await authority.resume('editor')).toBe(true);
});

it('holds a withdrawn pending-only contributor before and after owner deletion despite a clean hook', async () => {
  const { authority, imports, review, bucket, store, owner, contributor, access } = await fixture();
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  const gate = pauseOnce(bucket, 'putPart', 4);
  const active = write.apply();
  await gate.entered;
  bucket.before = async step => { if (step === 'abort') throw new Error('unknown'); };
  try {
    await imports.retire(write.proof.sourceVersion);
    access.clean = true;
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    const currentRevision = authority.revision(owner.profileGeneration)!;
    expect(currentRevision).not.toBe(owner.currentRevision);
    expect(await authority.resume('author')).toBe(false);
    expect(await authority.acceptDeletion({ ...owner, currentRevision })).toBe(true);
    expect(await authority.resume('owner')).toBe(false);
    expect(store.list('targets:retired:')).toEqual([]);
    expect(store.list('targets:pending:')).toHaveLength(1);
    expect(bucket.files.size).toBe(1);
    expect(await authority.resume('author')).toBe(false);
  } finally {
    gate.release();
  }
  expect(await active).toEqual({ status: 503 });
  expect(authority.pending().sort()).toEqual(['author', 'owner']);
  bucket.before = async () => {};
  expect((await authority.recover()).pending).toEqual([]);
  expect(store.list('targets:')).toEqual([]);
  expect(bucket.files.size + bucket.uploads.size).toBe(0);
});

it('retries an unresolved shared upload without removing the surviving committed pair', async () => {
  const { authority, imports, review, bucket, store, owner, contributor, access, restart } = await fixture();
  const before = new Map(bucket.files);
  const write = review();
  expect(await imports.register(write.id)).toBe(true);
  const gate = pauseOnce(bucket, 'putPart', 4);
  const active = write.apply();
  await gate.entered;
  bucket.before = async step => { if (step === 'abort') throw new Error('unknown'); };
  try {
    await imports.retire(write.proof.sourceVersion);
    access.clean = true;
    expect(await authority.acceptDeletion(contributor)).toBe(true);
  } finally {
    gate.release();
  }
  expect(await active).toEqual({ status: 503 });
  expect(await authority.resume('author')).toBe(false);
  expect(store.list('targets:pending:')).toHaveLength(1);
  expect(bucket.uploads.size).toBe(1);
  bucket.before = async () => {};
  expect(await authority.resume('author')).toBe(true);
  expect(store.list('targets:pending:')).toEqual([]);
  expect(bucket.uploads.size).toBe(0);
  expect(bucket.files).toEqual(before);
  expect(authority.revision(owner.profileGeneration)).not.toBe(owner.currentRevision);
  const fresh = restart();
  const currentRevision = fresh.authority.revision(owner.profileGeneration)!;
  const current = { ...owner, currentRevision };
  const expected = { status: 200, etag: '"2"', body: {
    dataRevision: currentRevision, targets: [], removedCuratedIds: ['coast'], removedCuratedUpdatedAt: stamp,
  } };
  expect(await imports.bootstrap.read(current)).toMatchObject(expected);
  expect(await fresh.service.read(current)).toMatchObject(expected);
  expect(await fresh.service.read(owner)).toEqual({ status: 403 });
  expect(await fresh.imports.register(write.id)).toBe(false);
  const clean = { contributors: ['other'], dataRevision: currentRevision };
  expect(await fresh.imports.register(review(false, clean).id)).toBe(false);
  expect(await fresh.imports.register(review(false, { ...clean, revision: 2 }).id)).toBe(true);
});

it('keeps a surviving current pair on hold while it still contains the deleted author’s hide', async () => {
  const f = await fixture();
  const { authority, owner, imports, review, bucket, contributor, access } = f;
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  expect((await first.apply()).status).toBe(200);
  expect((await replaceRows(f, 2, [secondRow])).status).toBe(200);
  const before = new Map(bucket.files);
  access.clean = true;
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  expect(await authority.resume('author')).toBe(false);
  expect(bucket.files).toEqual(before);
  const currentRevision = authority.revision(owner.profileGeneration)!;
  expect(await authority.acceptDeletion({ ...owner, currentRevision })).toBe(true);
  expect((await authority.recover()).pending).toEqual([]);
  expect(bucket.files.size).toBe(0);
});

it.each(['targets.json', 'removed-curated.json'])('holds an independent pair with changed %s until verified', async part => {
  const { authority, imports, review, contributor, owner, access, bucket, restart } = await fixture();
  expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  access.clean = true;
  const key = [...bucket.files.keys()].find(key => key.endsWith('/' + part))!;
  const saved = bucket.files.get(key)!;
  bucket.files.set(key, saved + ' ');
  const current = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
  expect(await authority.resume('author')).toBe(false);
  expect(await imports.bootstrap.read(current)).toEqual({ status: 403 });
  bucket.files.set(key, saved);
  const fresh = restart();
  expect(await fresh.authority.resume('author')).toBe(true);
  expect(await fresh.service.read(current)).toMatchObject({ status: 200, etag: '"2"' });
});

it('commits the surviving pair with the last hold and rolls both back on interruption', async () => {
  const { authority, store, imports, review, contributor, owner, access, restart } = await fixture();
  expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  const current = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
  access.clean = true;
  const put = store.put.bind(store);
  store.put = (key, value) => {
    if (key === 'monthly:authority:job:author' && value === 'settled') throw new Error('interruption');
    put(key, value);
  };
  const before = new Map(store.rows);
  await expect(authority.resume('author')).rejects.toThrow('interruption');
  expect(store.rows).toEqual(before);
  expect(await imports.bootstrap.read(current)).toEqual({ status: 403 });
  store.put = put;
  const fresh = restart();
  expect(await fresh.authority.resume('author')).toBe(true);
  expect(await fresh.authority.resume('author')).toBe(true);
  expect(await fresh.service.read(current)).toMatchObject({ status: 200, etag: '"2"' });
});

it('advances the original pair exactly once after overlapping contributor holds', async () => {
  const { authority, imports, review, contributor, owner, editor, scope, access, restart, bucket } = await fixture();
  expect(await authority.submit(scope, {
    source: 'device', revision: scope.currentRevision, payload: { action: 'shoot', dedupe_key: 'shared' },
  }, new Date(stamp))).toBe('committed');
  expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  const middle = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
  expect(await authority.acceptDeletion(editor)).toBe(true);
  const latest = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
  expect(latest.currentRevision).not.toBe(middle.currentRevision);
  access.clean = true;
  expect(await authority.resume('editor')).toBe(true);
  expect(await imports.bootstrap.read(latest)).toEqual({ status: 403 });
  expect(bucket.calls).not.toContain('read');
  const fresh = restart();
  expect(await fresh.authority.resume('author')).toBe(true);
  expect(await fresh.service.read(middle)).toEqual({ status: 403 });
  expect(await fresh.service.read(latest)).toMatchObject({ status: 200, etag: '"2"' });
});

it.each(['missing', 'different', 'old revision', 'lost confirmation'])(
  'keeps the hold when an independent pointer is %s during cleanup', async failure => {
    const { authority, imports, review, contributor, owner, access, store, bucket } = await fixture();
    expect(await imports.register(review().id)).toBe(true);
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    const key = 'targets:current:' + owner.profileGeneration;
    const original = store.get<{ id: string; scope: typeof owner }>(key)!;
    const current = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
    access.clean = true;
    if (failure === 'missing') store.delete(key);
    if (failure === 'different') store.put(key, { ...original, id: crypto.randomUUID() });
    if (failure === 'old revision') store.put(key, {
      ...original, scope: { ...original.scope, currentRevision: crypto.randomUUID() },
    });
    if (failure === 'lost confirmation') bucket.before = async action => {
      if (action === 'read') access.clean = false;
    };
    expect(await authority.resume('author')).toBe(false);
    expect(authority.pending()).toEqual(['author']);
    expect(await imports.bootstrap.read(current)).toEqual({ status: 403 });
    store.put(key, original);
    bucket.before = async () => {};
    access.clean = true;
    expect(await authority.resume('author')).toBe(true);
    expect(await imports.bootstrap.read(current)).toMatchObject({ status: 200, etag: '"2"' });
  });

it.each(['counter', 'binding'])('checks the same committed pointer after both reads (%s)', async field => {
  const { authority, imports, review, contributor, owner, access, store, bucket } = await fixture();
  expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  const key = 'targets:current:' + owner.profileGeneration;
  const original = store.get<{ revision: number; binding: { removedSHA256: string } }>(key)!;
  access.clean = true;
  bucket.before = async action => {
    if (action === 'read') store.put(key, field === 'counter' ? { ...original, revision: 99 } : {
      ...original, binding: { ...original.binding, removedSHA256: 'a'.repeat(64) },
    });
  };
  expect(await authority.resume('author')).toBe(false);
  expect(authority.pending()).toEqual(['author']);
  store.put(key, original);
  bucket.before = async () => {};
  expect(await authority.resume('author')).toBe(true);
});

it('pins both documents when owner retirement interrupts a surviving pair check', async () => {
  const { authority, imports, review, contributor, owner, access, bucket } = await fixture();
  expect(await imports.register(review().id)).toBe(true);
  expect(await authority.acceptDeletion(contributor)).toBe(true);
  const current = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
  access.clean = true;
  const gate = pauseOnce(bucket, 'read', 2);
  const checking = authority.resume('author');
  await gate.entered;
  try {
    expect(await authority.acceptDeletion(current)).toBe(true);
    expect(await authority.resume('owner')).toBe(false);
    expect(bucket.files.size).toBe(2);
  } finally {
    gate.release();
  }
  await checking;
  expect((await authority.recover()).pending).toEqual([]);
  expect(bucket.files.size).toBe(0);
  expect(await imports.bootstrap.read(current)).toEqual({ status: 403 });
});

it.each(['missing', 'empty', 'blank', 'duplicate'])(
  'keeps a reviewed pair with %s contributor evidence on hold across restarts', async fault => {
    const { authority, owner, imports, review, store, bucket, contributor, access, restart } = await fixture();
    const first = review();
    expect(await imports.register(first.id)).toBe(true);
    expect((await first.apply()).status).toBe(200);
    await imports.retire(first.proof.sourceVersion);
    const key = 'targets:current:' + owner.profileGeneration;
    const pair = store.get<{ contributors?: string[] }>(key)!;
    // Older imports persisted the source link separately from the pointer.
    if (fault === 'missing') delete pair.contributors;
    else pair.contributors = fault === 'empty' ? [] : fault === 'blank' ? [' '] : ['other', 'other'];
    store.put(key, pair);
    const before = new Map(bucket.files);
    access.clean = true;
    expect(await authority.acceptDeletion(contributor)).toBe(true);
    const current = { ...owner, currentRevision: authority.revision(owner.profileGeneration)! };
    for (let i = 0; i < 2; i++) {
      const fresh = restart();
      expect((await fresh.authority.recover()).pending).toEqual(['author']);
      expect(await fresh.service.read(current)).toEqual({ status: 403 });
      expect(bucket.files).toEqual(before);
    }
    const final = restart();
    expect(await final.authority.acceptDeletion(current)).toBe(true);
    expect((await final.authority.recover()).pending).toEqual([]);
    expect(bucket.files.size).toBe(0);
  },
);

it('cannot read or approve further edits from a replacement without its contributors', async () => {
  const { owner, imports, review, store, restart } = await fixture();
  const first = review();
  expect(await imports.register(first.id)).toBe(true);
  expect((await first.apply()).status).toBe(200);
  const key = 'targets:current:' + owner.profileGeneration;
  const original = store.get<{ contributors?: string[] }>(key)!;
  const damaged = { ...original };
  delete damaged.contributors;
  store.put(key, damaged);
  const next = review(false, { revision: 2 });
  const fresh = restart();
  expect(await fresh.service.read(owner)).toEqual({ status: 503 });
  expect(await fresh.imports.register(next.id)).toBe(false);
  store.put(key, original);
  expect((await fresh.service.read(owner)).status).toBe(200);
  expect(await fresh.imports.register(next.id)).toBe(true);
});
