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
