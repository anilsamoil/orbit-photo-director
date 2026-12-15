import { describe, expect, it, vi } from 'vitest';
import { GrantOwner, SharingCoordinator, type Change, type Scope, type SharingStore, type Work } from '../src/sharing';

class Store implements SharingStore {
  private rows = new Map<string, unknown>();
  interrupt = false;
  get<T>(key: string) { return structuredClone(this.rows.get(key)) as T | undefined; }
  put<T>(key: string, value: T) { this.rows.set(key, structuredClone(value)); }
  transactionSync<T>(run: () => T): T {
    const before = new Map(this.rows);
    try {
      const result = run();
      if (this.interrupt) throw new Error('interrupted before commit');
      return result;
    } catch (error) {
      this.rows = before;
      throw error;
    }
  }
}

const scope = (id: string): Scope => ({ id, account: 3, profile: 5, revision: 8 });
const a = scope('a'), b = scope('b'), c = scope('c'), d = scope('d'), e = scope('e');
const grant = (id: string, owner = a, recipient = b, expectedGrant = 0) =>
  ({ id, digest: id + '-digest', owner, recipient, expectedGrant, action: 'grant', rights: 'read' } as const);
const withdraw = (id: string, owner = a, recipient = b, expectedGrant = 1): Change =>
  ({ id, digest: id + '-digest', owner, recipient, expectedGrant, action: 'withdraw' });
const erase = (owner = a) =>
  ({ id: 'erase', digest: 'erase-digest', owner, action: 'erase', receipt: 'receipt', job: 'job' } as const);
const confirmed = async () => true;

function fixture() {
  const central = new Store();
  const stores = new Map<string, Store>();
  // Recreate both endpoints from independent durable state on every call.
  const coordinator = () => new SharingCoordinator(central, 'fixture');
  const owner = (s: Scope) => new GrantOwner(stores.get(s.id)!, 'fixture', s.id);
  for (const s of [a, b, c, d, e]) {
    coordinator().register(s);
    stores.set(s.id, new Store());
    owner(s).register(s);
  }
  const reserve = (change: Change) => coordinator().reserve(change, coordinator().version());
  const deliver = (task: Work) => owner(task.participant.scope).handle(task, confirmed);
  async function step(id: string) {
    const tasks = coordinator().work(id);
    expect(tasks.length).toBeGreaterThan(0);
    for (const task of tasks.reverse()) expect(coordinator().acknowledge(await deliver(task))).toBe(true);
  }
  async function finish(id: string) {
    for (let i = 0; i < 3 && coordinator().work(id).length; i++) await step(id);
    expect(coordinator().phase(id)).toMatch(/^(committed|aborted)$/);
  }
  return { central, coordinator, stores, owner, reserve, deliver, step, finish };
}

describe('durable sharing transitions', () => {
  it('rejects foreign and mixed admission stamps before recording any dependency', () => {
    const { central, coordinator } = fixture();
    const production = new SharingCoordinator(central, 'production');
    production.register(a);
    production.register(b);
    const local = production.admit([a, b])!;
    const fixturePair = coordinator().admit([a, b])!;
    for (const pair of [fixturePair, [local[0]!, fixturePair[1]!]]) {
      expect(production.current(pair)).toBe(false);
      expect(() => production.indexWrite(pair, 'log')).toThrow('stale admission');
    }
    expect(production.version()).toBe(0);
    expect(production.current(local)).toBe(true);
    production.indexWrite(local, 'log');
    expect(production.version()).toBe(1);
    expect(coordinator().version()).toBe(0);
  });

  it('reserves receipt hashes and jobs across owners and keeps both spent after restart', async () => {
    const { coordinator, reserve, step, finish } = fixture();
    const before = coordinator().admit([b])!;
    const changed = { ...erase(b), id: 'other', digest: 'other-digest' };
    const assertConflict = () => {
      expect(() => reserve({ ...changed, job: 'other-job' })).toThrow('deletion binding claimed');
      expect(() => reserve({ ...changed, receipt: 'other-receipt' })).toThrow('deletion binding claimed');
      expect(coordinator().current(before)).toBe(true);
    };
    reserve(erase());
    assertConflict();
    await step('erase');
    assertConflict();
    await finish('erase');
    expect(reserve(erase())).toBe('committed');
    assertConflict();
    // Neither half of a failed competing reservation may leak into a later one.
    expect(reserve({ ...changed, receipt: 'other-receipt', job: 'other-job' })).toBe('prepare');
    await finish('other');
    expect(coordinator().retirement('other')).toEqual({ receipt: 'other-receipt', job: 'other-job', complete: true });
  });

  it('keeps provisional claims through interrupted acceptance until unanimous rollback', async () => {
    const { central, coordinator, reserve, deliver, finish } = fixture();
    const gate = coordinator();
    gate.indexWrite(gate.admit([a, c])!, 'target');
    reserve(erase());
    const [first, second] = gate.work('erase');
    gate.acknowledge(await deliver(first!));
    const ready = await deliver(second!);
    central.interrupt = true;
    expect(() => gate.acknowledge(ready)).toThrow('interrupted');
    central.interrupt = false;
    const retry = { ...erase(b), id: 'retry', digest: 'retry-digest' };
    expect(coordinator().retirement('erase')).toBeNull();
    expect(() => reserve({ ...retry, job: 'fresh' })).toThrow('deletion binding claimed');
    gate.abort('erase', 'erase-digest');
    gate.acknowledge(await deliver(gate.work('erase')[0]!));
    expect(() => reserve({ ...retry, receipt: 'fresh' })).toThrow('deletion binding claimed');
    expect(gate.admit([b])).toHaveLength(1);
    await finish('erase');
    expect(reserve(retry)).toBe('prepare');
    await finish('retry');
    expect(coordinator().retirement('retry')?.complete).toBe(true);
  });

  it('retries discovery and invalidates earlier handoffs without blocking unrelated profiles', async () => {
    const { coordinator, reserve, finish } = fixture();
    const gate = coordinator();
    const before = gate.version();
    const pair = gate.admit([a, b])!;
    const unrelated = gate.admit([e])!;
    gate.indexWrite(pair, 'target');
    expect(() => gate.reserve(erase(), before)).toThrow('membership changed');
    expect(gate.current(pair)).toBe(true);
    reserve(erase());
    expect(gate.work('erase').map(t => t.participant.scope.id)).toEqual(['a', 'b']);
    expect(gate.current(pair)).toBe(false);
    expect(gate.admit([b])).toBeNull();
    expect(() => gate.indexWrite(pair, 'log')).toThrow('stale admission');
    expect(gate.current(unrelated)).toBe(true);
    gate.abort('erase', 'erase-digest');
    await finish('erase');
    expect(gate.current(pair)).toBe(false);
    expect(gate.current(gate.admit([a, b])!)).toBe(true);
    expect(gate.current(unrelated)).toBe(true);
  });

  it('binds a retry and each reply to its operation, phase, realm, epoch and owner', async () => {
    const { coordinator, reserve, deliver } = fixture();
    const g = grant('g');
    const gate = coordinator();
    reserve(g);
    const [first, second] = gate.work('g');
    expect(gate.reserve(g, 0)).toBe('prepare');
    for (const changed of [{ ...g, digest: 'other' }, { ...g, rights: 'write' as const },
      { ...g, recipient: c }, { ...g, expectedGrant: 2 }, withdraw('g')]) {
      expect(() => reserve(changed)).toThrow('operation changed');
    }
    const ack = await deliver(first!);
    expect(() => gate.acknowledge({ ...ack, digest: 'other' })).toThrow('operation changed');
    expect(() => gate.acknowledge({ ...ack, realm: 'production' })).toThrow('operation changed');
    expect(gate.acknowledge({ ...ack, owner: 'c' })).toBe(false);
    expect(gate.acknowledge({ ...ack, epoch: 0 })).toBe(false);
    expect(gate.acknowledge({ ...ack, phase: 'apply' })).toBe(false);
    expect(gate.acknowledge(ack)).toBe(true);
    expect(gate.acknowledge(ack)).toBe(false);
    expect(gate.work('g')).toEqual([second]);
    await expect(deliver({ ...first!, change: { ...g, digest: 'other' } })).rejects.toThrow('operation changed');
    await expect(deliver({ ...first!, realm: 'production' })).rejects.toThrow('wrong owner');
    expect(() => gate.abort('g', 'other')).toThrow('operation changed');
  });

  it('waits for an unreachable owner and recovers from lost replies and interrupted local commits', async () => {
    const { coordinator, central, reserve, deliver, stores, owner, finish } = fixture();
    const gate = coordinator();
    reserve(grant('g'));
    const [first, second] = gate.work('g');
    const lost = await deliver(first!);
    expect(await deliver(first!)).toEqual(lost);
    gate.acknowledge(lost);
    const unavailable = new GrantOwner(new Store(), 'fixture', b.id);
    await expect(unavailable.handle(second!, confirmed)).rejects.toThrow('owner unavailable');
    expect(gate.phase('g')).toBe('prepare');
    expect(gate.admit([a, b])).toBeNull();
    await expect(owner(b).handle(second!, async () => false)).rejects.toThrow('incomplete');
    expect(owner(b).snapshot().fence).toBe('g');
    expect(gate.phase('g')).toBe('prepare');
    expect(gate.admit([a])).toBeNull();
    expect(gate.admit([b])).toBeNull();
    expect(gate.admit([c])).toHaveLength(1);
    const ready = await deliver(second!);
    central.interrupt = true;
    expect(() => gate.acknowledge(ready)).toThrow('interrupted');
    central.interrupt = false;
    expect(coordinator().work('g')).toEqual([second]);
    gate.acknowledge(ready);
    expect(gate.phase('g')).toBe('apply');
    expect(() => gate.abort('g', 'g-digest')).toThrow('already committed');
    const apply = coordinator().work('g')[0]!;
    const interrupted = owner(a);
    stores.get('a')!.interrupt = true;
    await expect(interrupted.handle(apply, confirmed)).rejects.toThrow('interrupted');
    stores.get('a')!.interrupt = false;
    expect(owner(a).snapshot().grants).toHaveLength(0);
    const applied = await deliver(apply);
    expect(await deliver(apply)).toEqual(applied);
    expect(gate.admit([b])).toBeNull();
    await finish('g');
    expect(owner(a).snapshot().grants).toHaveLength(1);
    expect(owner(a).holds(a, b, 1, 'read')).toBe(true);
    expect(gate.acknowledge(applied)).toBe(false);
    await expect(deliver(first!)).rejects.toThrow('decision recorded');
  });

  it('checks writer membership, local revisions and preparation before applying a decision', async () => {
    const { coordinator, reserve, deliver, owner, finish } = fixture();
    const gate = coordinator();
    gate.indexWrite(gate.admit([c, a])!, 'writer');
    reserve(grant('g'));
    const tasks = gate.work('g');
    expect(tasks.map(t => t.participant.scope.id)).toEqual(['a', 'b', 'c']);
    const first = tasks[0]!;
    await expect(deliver({ ...first, phase: 'apply' })).rejects.toThrow('prepare required');
    const stale = new GrantOwner(new Store(), 'fixture', a.id);
    stale.register({ ...a, revision: 9 });
    await expect(stale.handle(first, confirmed)).rejects.toThrow('stale owner');
    expect(owner(a).snapshot().grants).toEqual([]);
    expect(gate.admit([c])).toBeNull();
    await finish('g');
    expect(owner(a).holds(a, b, 1, 'read')).toBe(true);
    expect(gate.admit([c])).toHaveLength(1);
  });

  it('records abort before prepare and rejects a late settlement across rollback', async () => {
    const { coordinator, reserve, owner, deliver, finish } = fixture();
    const gate = coordinator();
    reserve(grant('g'));
    const [first, delayed] = gate.work('g');
    let release!: () => void;
    const paused = owner(a).handle(first!, () => new Promise(resolve => { release = () => resolve(true); }));
    expect(owner(a).snapshot().fence).toBe('g');
    gate.abort('g', 'g-digest');
    const rollback = gate.work('g')[0]!;
    gate.acknowledge(await deliver(rollback));
    gate.abort('g', 'g-digest');
    expect(gate.admit([a])).toBeNull();
    expect(gate.work('g')).toHaveLength(1);
    await finish('g');
    release();
    await expect(paused).rejects.toThrow('decision recorded');
    await expect(deliver(delayed!)).rejects.toThrow('decision recorded');
    expect(owner(a).snapshot().grants).toEqual([]);
    reserve(erase());
    expect(gate.work('erase').map(w => w.participant.scope.id)).toEqual(['a']);
  });

  it('orders conflicting withdrawals and grants and never revives an earlier generation', async () => {
    const { coordinator, reserve, owner, deliver, finish } = fixture();
    const gate = coordinator();
    reserve(grant('g'));
    await finish('g');
    reserve(withdraw('w'));
    reserve({ ...grant('conflict', a, b, 1), rights: 'write' });
    reserve(grant('fresh', a, b, 2));
    expect(gate.work('conflict')).toEqual([]);
    expect(gate.work('fresh')).toEqual([]);
    await finish('w');
    expect(owner(a).snapshot().grants[0]).toMatchObject({ generation: 2, rights: null });
    expect(gate.admit([a])).toBeNull();
    await expect(deliver(gate.work('conflict')[0]!)).rejects.toThrow('grant changed');
    gate.abort('conflict', 'conflict-digest');
    await finish('conflict');
    await finish('fresh');
    expect(owner(a).holds(a, b, 1, 'read')).toBe(false);
    expect(owner(a).holds(a, b, 3, 'read')).toBe(true);
    expect(owner(a).holds(a, { ...b, account: 4 }, 3, 'read')).toBe(false);
    expect(owner(a).holds({ ...a, profile: 6 }, b, 3, 'read')).toBe(false);
    expect(owner(a).holds(a, b, 3, 'write')).toBe(false);
    expect(gate.admit([{ ...a, account: 4 }])).toBeNull();
    expect(() => reserve(grant('stale', a, { ...b, revision: 7 }))).toThrow('stale recipient');
  });

  it('retains historical membership and fences inbound grants still awaiting a decision', async () => {
    const { coordinator, reserve, owner, finish } = fixture();
    const gate = coordinator();
    reserve(grant('old', a, c));
    await finish('old');
    reserve(withdraw('remove', a, c));
    await finish('remove');
    reserve(grant('pending', b, a));
    reserve(erase());
    expect(gate.work('erase')).toEqual([]);
    expect(gate.admit([c])).toBeNull();
    await finish('pending');
    expect(gate.work('erase').map(w => w.participant.scope.id).sort()).toEqual(['a', 'b', 'c']);
    await finish('erase');
    expect(owner(b).snapshot().grants[0]).toMatchObject({ generation: 2, rights: null });
    expect(owner(a).snapshot().grants[0]).toMatchObject({ generation: 2, rights: null });
    expect(gate.admit([b, c])).toHaveLength(2);
  });

  it('commits retirement once and waits for verified cleanup of every affected revision', async () => {
    const { coordinator, central, reserve, owner, deliver, step, finish } = fixture();
    const gate = coordinator();
    reserve(grant('survives', b, c));
    await finish('survives');
    const old = gate.admit([c, b])!;
    gate.indexWrite(gate.admit([a, b])!, 'log');
    gate.indexWrite(gate.admit([b, d])!, 'source');
    reserve(erase());
    expect(gate.retirement('erase')).toBeNull();
    const tasks = gate.work('erase');
    expect(tasks.map(t => t.participant.scope.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    const last = tasks.pop()!;
    for (const t of tasks) gate.acknowledge(await deliver(t));
    const reply = await deliver(last);
    central.interrupt = true;
    expect(() => gate.acknowledge(reply)).toThrow('interrupted');
    central.interrupt = false;
    expect(gate.retirement('erase')).toBeNull();
    gate.acknowledge(reply);
    expect(coordinator().retirement('erase')).toEqual({ receipt: 'receipt', job: 'job', complete: false });
    expect(() => reserve({ ...erase(), job: 'other' })).toThrow('operation changed');
    expect(() => gate.abort('erase', 'erase-digest')).toThrow('already committed');
    const apply = gate.work('erase')[0]!;
    const applied = await deliver(apply);
    await step('erase');
    expect(gate.phase('erase')).toBe('verify');
    const pending = gate.work('erase').find(t => t.participant.scope.id === 'b')!;
    for (const t of gate.work('erase')) if (t.participant.scope.id !== 'b') gate.acknowledge(await deliver(t));
    await expect(owner(b).handle(pending, async () => false)).rejects.toThrow('incomplete');
    expect(gate.admit([{ ...b, revision: 9 }])).toBeNull();
    expect(gate.admit([c])).toBeNull();
    expect(gate.admit([e])).toHaveLength(1);
    const verify = vi.fn(confirmed);
    const verified = await owner(b).handle(pending, verify);
    expect(await owner(b).handle(pending, verify)).toEqual(verified);
    expect(verify).toHaveBeenCalledTimes(1);
    gate.acknowledge(verified);
    expect(await deliver(apply)).toEqual(applied);
    expect(gate.retirement('erase')?.complete).toBe(true);
    expect(gate.current(old)).toBe(false);
    expect(() => gate.indexWrite(old, 'writer')).toThrow('stale admission');
    expect(gate.admit([b])).toBeNull();
    expect(gate.admit([d])).toBeNull();
    expect(gate.admit([{ ...a, revision: 9 }])).toBeNull();
    expect(() => gate.register(a)).toThrow('reused scope');
    const revised = { ...b, revision: 9 };
    expect(gate.admit([revised, { ...d, revision: 9 }, c])).toHaveLength(3);
    expect(owner(b).holds(revised, c, 1, 'read')).toBe(true);
    expect(owner(a).snapshot().retired).toBe(true);
    expect(() => owner(a).register(a)).toThrow('reused owner');
  });
});
