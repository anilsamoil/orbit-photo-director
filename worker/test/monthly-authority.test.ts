import { afterEach, describe, expect, it, vi } from 'vitest';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { MonthlyAuthority, type MonthlyAccess } from '../src/monthly-authority';
import { MonthlySettlement } from '../src/monthly-settlement';
import { Bucket } from './monthly-sqlite-entry';

const date = new Date('2026-05-01T00:00:00Z');
const draft = (revision: string, action = 'shoot', key = 'shared') => ({
  source: 'device' as const, revision, payload: { dedupe_key: key, action },
});

class Ledger {
  rows = new Map<string, unknown>();
  receipts = new Set<string>();
  sync = async () => {};
  closed(key: string) { return this.receipts.has(key); }
  recordClosure(key: string) { this.receipts.add(key); }
  forgetClosure(key: string) { this.receipts.delete(key); }
  get<T>(key: string) { return structuredClone(this.rows.get(key)) as T | undefined; }
  put<T>(key: string, value: T) { this.rows.set(key, structuredClone(value)); }
  delete(key: string) { this.rows.delete(key); }
  list<T>(prefix: string) {
    return [...this.rows.keys()].filter(k => k.startsWith(prefix)).map(k => this.get<T>(k)!);
  }
  transactionSync<T>(run: () => T) {
    const rows = new Map(this.rows), receipts = new Set(this.receipts);
    try {
      return run();
    } catch (error) {
      this.rows = rows;
      this.receipts = receipts;
      throw error;
    }
  }
}

function setup() {
  const store = new Ledger();
  const bucket = new Bucket();
  const inactive = new Set<string>();
  const clean = new Map<string, string>();
  const access: MonthlyAccess = {
    active: account => !inactive.has(account),
    canWrite: (actor, profile) => actor !== 'denied' && profile !== 'ungranted',
    targetsClean: (profile, revision) => clean.get(profile) === revision,
  };
  const restart = () => new MonthlyAuthority(store, bucket, access);
  const register = (owner: string, id: string) => ({
    actorGeneration: owner, profileGeneration: id, profile: 'sample',
    currentRevision: restart().register(id, owner, 'sample'),
  });
  const a = register('a', 'pa'), b = register('b', 'pb'), c = register('c', 'pc');
  const fromA = { ...b, actorGeneration: 'a' };
  const fromC = { ...b, actorGeneration: 'c' };
  const currentB = () => ({ ...b, currentRevision: restart().revision('pb')! });
  const approveB = () => clean.set('pb', currentB().currentRevision);
  return { store, bucket, access, inactive, clean, restart, a, b, c, fromA, fromC, currentB, approveB };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('monthly admission', () => {
  it('checks destination, current grant, acting generation and profile owner before dispatch', async () => {
    const { b, fromA, bucket, restart, inactive, store } = setup();
    const writer = restart();
    const entry = draft(b.currentRevision);
    const starting = [...store.rows];
    for (const scope of [
      { ...fromA, profile: 'different' },
      { ...fromA, actorGeneration: 'denied' },
      { ...fromA, profileGeneration: 'unknown' },
    ]) expect(await writer.submit(scope, entry, date)).toBe('closed');
    for (const actor of ['a', 'b']) {
      inactive.add(actor);
      expect(await writer.submit(fromA, entry, date)).toBe('closed');
      inactive.delete(actor);
    }
    expect(await writer.submit({ ...fromA, currentRevision: 'old' }, draft('old'), date)).toBe('closed');
    await expect(writer.submit(fromA, draft('old'), date)).rejects.toThrow('stale revision');
    expect([...store.rows]).toEqual(starting);
    expect(bucket.calls).toEqual([]);
  });

  it('rechecks the canonical author on a retry by another still-authorized actor', async () => {
    const { b, fromA, restart, inactive, bucket } = setup();
    const entry = draft(b.currentRevision);
    expect(await restart().submit(fromA, entry, date)).toBe('committed');
    const count = bucket.calls.length;
    inactive.add('a');
    expect(await restart().submit(b, entry, date)).toBe('closed');
    expect(bucket.calls).toHaveLength(count);
    inactive.delete('a');
    bucket.before = async step => { if (step === 'read') inactive.add('a'); };
    expect(await restart().submit(b, entry, date)).toBe('pending');
  });

  it('rejects a mismatched deletion scope and prevents reuse of retired generations', async () => {
    const { a, b, restart, store } = setup();
    const before = [...store.rows];
    for (const scope of [
      { ...a, actorGeneration: 'b' }, { ...a, profileGeneration: 'pb' },
      { ...a, profile: 'other' }, { ...a, currentRevision: 'stale' },
    ]) expect(await restart().acceptDeletion(scope)).toBe(false);
    expect([...store.rows]).toEqual(before);
    expect(await restart().resume('unknown')).toBe(false);
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().acceptDeletion(a)).toBe(false);
    expect(await restart().resume('a')).toBe(true);
    expect(restart().revision('pa')).toBeUndefined();
    expect(restart().revision('pb')).toBe(b.currentRevision);
    expect(() => restart().register('pa', 'new', 'sample')).toThrow('retired');
    expect(() => restart().register('new', 'a', 'sample')).toThrow('retired');
    expect(() => restart().register('pb', 'new', 'sample')).toThrow('retired');
  });
});

describe('contribution erasure', () => {
  it('blocks a surviving grantee’s buffered dedupe and append requests after final purge', async () => {
    const { a, b, c, fromA, bucket, store, restart, currentB, approveB } = setup();
    const entry = draft(b.currentRevision);
    const other = draft(b.currentRevision, 'independent', 'separate');
    expect(await restart().submit(fromA, entry, date)).toBe('committed');
    expect(await restart().submit(b, { ...entry, source: 'website' }, date)).toBe('committed');
    expect(await restart().submit(b, other, date)).toBe('committed');
    const [[original], [survivor]] = [bucket.starts[0]!, bucket.starts[1]!];
    const previous = bucket.files.get(survivor);
    const calls = bucket.calls.length;
    expect(await restart().acceptDeletion(a)).toBe(true);
    const fresh = currentB();
    expect(fresh.currentRevision).not.toBe(b.currentRevision);
    expect(restart().revision('pc')).toBe(c.currentRevision);
    expect(restart().pending()).toEqual(['a']);
    expect(bucket.calls).toHaveLength(calls);
    expect(await restart().submit(b, entry, date)).toBe('closed');
    expect(await restart().resume('a')).toBe(false);
    expect(bucket.files.has(original)).toBe(false);
    expect(bucket.files.get(survivor)).toBe(previous);
    expect(await restart().submit(fresh, draft(fresh.currentRevision), date)).toBe('closed');
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(restart().pending()).toEqual([]);
    const rows = [...store.rows], count = bucket.calls.length;
    for (const attempt of [
      entry, { ...entry, source: 'website' as const },
      { ...entry, payload: {}, appendToken: 'event-one' },
      { ...entry, source: 'website' as const, payload: {} },
    ]) {
      expect(await restart().submit(b, attempt, date)).toBe('closed');
      await expect(restart().submit(fresh, attempt, date)).rejects.toThrow('stale revision');
    }
    expect(bucket.calls).toHaveLength(count);
    expect([...store.rows]).toEqual(rows);
    expect(await restart().submit(fresh, draft(fresh.currentRevision, 'fresh'), date)).toBe('committed');
    expect(bucket.starts).toHaveLength(3);
    expect(bucket.files.has(original)).toBe(false);
    expect(bucket.files.get(survivor)).toBe(previous);
    expect(JSON.parse(bucket.files.get(bucket.starts[2]![0])!).action).toBe('fresh');
  });

  it('does not attribute another author’s canonical write to a later retrying account', async () => {
    const { a, b, c, restart, bucket } = setup();
    const writer = restart();
    const entry = draft(c.currentRevision);
    expect(await writer.submit({ ...c, actorGeneration: 'b' }, entry, date)).toBe('committed');
    expect(await writer.submit({ ...c, actorGeneration: 'a' }, entry, date)).toBe('committed');
    expect(await writer.acceptDeletion(a)).toBe(true);
    expect(await restart().resume('a')).toBe(true);
    expect(restart().revision('pc')).toBe(c.currentRevision);
    expect(restart().revision('pb')).toBe(b.currentRevision);
    expect(bucket.files.size).toBe(1);
  });

  it('fences a pending write on a shared profile before the delayed part can finish', async () => {
    const { a, b, fromA, restart, bucket, approveB } = setup();
    let accepted = false;
    bucket.before = async step => {
      if (step === 'putPart') accepted = await restart().acceptDeletion(a);
    };
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('pending');
    expect(accepted).toBe(true);
    expect(bucket.calls).toEqual(['create', 'putPart']);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.files.size).toBe(0);
    expect(bucket.calls).not.toContain('complete');
  });

  it('erases every record on the deleted profile, including a separate grantee’s append', async () => {
    const { a, b, restart, bucket } = setup();
    expect(await restart().submit({ ...a, actorGeneration: 'b' }, {
      source: 'device', revision: a.currentRevision, payload: {}, appendToken: 'event',
    }, date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().resume('a')).toBe(true);
    expect(bucket.files.size).toBe(0);
    expect(restart().revision('pb')).toBe(b.currentRevision);
  });
});

describe('restartable monthly cleanup', () => {
  it.each(['accepted', 'purged', 'confirmed', 'forgotten', 'settled'])(
    'resumes after interrupting the %s step', async stage => {
      const { a, b, fromA, store, restart, bucket, approveB } = setup();
      expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
      const [key, id] = bucket.starts[0]!;
      const job = () => store.get<{ removing: string[]; confirmed: string[] } | 'settled'>('monthly:authority:job:a');
      let hit = false;
      store.sync = async () => {
        const state = job();
        if (!state) return;
        const at = state === 'settled' ? 'settled'
          : state.removing.includes(id) ? (store.receipts.size ? 'purged' : 'accepted')
          : state.confirmed.includes(id) ? (store.receipts.size ? 'confirmed' : 'forgotten')
          : 'other';
        if (stage === at) { hit = true; throw new Error('interrupted'); }
      };
      if (stage === 'accepted') {
        await expect(restart().acceptDeletion(a)).rejects.toThrow('interrupted');
        expect(bucket.files.has(key)).toBe(true);
      } else {
        expect(await restart().acceptDeletion(a)).toBe(true);
        approveB();
        await expect(restart().resume('a')).rejects.toThrow('interrupted');
      }
      expect(hit).toBe(true);
      store.sync = async () => {};
      approveB();
      expect(await restart().resume('a')).toBe(true);
      expect(await restart().resume('a')).toBe(true);
      expect(store.receipts.size).toBe(0);
      expect(bucket.files.size).toBe(0);
      expect(bucket.calls.filter(step => step === 'remove')).toHaveLength(1);
      expect(JSON.stringify([...store.rows])).not.toContain(id);
      expect(JSON.stringify([...store.rows])).not.toContain(key);
      expect(JSON.stringify([...store.rows])).not.toContain('shoot');
    },
  );

  it('retains unresolved work until terminal upload status and cleanup readback', async () => {
    const { a, b, fromA, restart, bucket, approveB, currentB } = setup();
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    approveB();
    bucket.before = async step => { if (step === 'listParts') throw new Error('unknown'); };
    expect(await restart().resume('a')).toBe(false);
    const fresh = currentB();
    expect(await restart().submit(fresh, draft(fresh.currentRevision), date)).toBe('closed');
    expect(restart().pending()).toEqual(['a']);
    expect(bucket.files.size).toBe(1);
    bucket.before = async () => {};
    expect(await restart().resume('a')).toBe(true);
    expect(bucket.files.size).toBe(0);
  });

  it('keeps both contributor holds and the original supersession time across successive advances', async () => {
    const { a, b, c, fromA, fromC, currentB, approveB, restart } = setup();
    const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
    expect(await restart().submit(fromC, draft(b.currentRevision, 'other', 'other-key'), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    const second = currentB();
    approveB();
    time.mockReturnValue(2000);
    expect(await restart().acceptDeletion(c)).toBe(true);
    const third = currentB();
    expect(third.currentRevision).not.toBe(second.currentRevision);
    expect(restart().supersededAt('pb', b.currentRevision)).toBe(1000);
    expect(restart().supersededAt('pb', second.currentRevision)).toBe(2000);
    expect(restart().supersededAt('pb', third.currentRevision)).toBeUndefined();
    expect(await restart().resume('a')).toBe(false);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(await restart().submit(third, draft(third.currentRevision), date)).toBe('closed');
    expect(await restart().resume('c')).toBe(true);
    expect(await restart().submit(third, draft(third.currentRevision), date)).toBe('committed');
  });

  it('rolls back actor retirement when the existing inventory is missing a destination', async () => {
    const { a, fromA, store, bucket, restart } = setup();
    const previous = new MonthlySettlement(store, bucket, () => true);
    const orphan = { ...fromA, profileGeneration: 'unregistered' };
    expect(await previous.submit(orphan, draft(orphan.currentRevision), date)).toBe('committed');
    const before = [...store.rows];
    await expect(restart().acceptDeletion(a)).rejects.toThrow('provenance');
    expect([...store.rows]).toEqual(before);
    expect(restart().pending()).toEqual([]);
    expect(bucket.files.size).toBe(1);
  });

  it('retains only unfinished operations when one of two destinations is still uncertain', async () => {
    const { a, b, c, fromA, clean, restart, bucket, store } = setup();
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
    expect(await restart().submit({ ...c, actorGeneration: 'a' }, draft(c.currentRevision), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    for (const profile of [b, c]) {
      const id = profile.profileGeneration;
      expect(restart().revision(id)).not.toBe(profile.currentRevision);
      clean.set(id, restart().revision(id)!);
    }
    let first = true;
    bucket.before = async step => {
      if (step === 'listParts' && first) { first = false; throw new Error('unknown'); }
    };
    expect(await restart().resume('a')).toBe(false);
    expect(bucket.files.size).toBe(1);
    expect(store.receipts.size).toBe(0);
    expect(await restart().resume('a')).toBe(true);
    expect(bucket.files.size).toBe(0);
    expect(bucket.calls.filter(step => step === 'remove')).toHaveLength(2);
  });

  it('does not recreate an acknowledged receipt when a competing purge resumes late', async () => {
    const { a, b, fromA, currentB, restart, store, bucket } = setup();
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().acceptDeletion(currentB())).toBe(true);
    let resumed = false;
    bucket.before = async step => {
      if (step !== 'remove') return;
      bucket.before = async () => {};
      resumed = await restart().resume('b');
    };
    expect(await restart().resume('a')).toBe(true);
    expect(resumed).toBe(true);
    expect(store.receipts.size).toBe(0);
    expect(restart().pending()).toEqual([]);
    expect(bucket.files.size).toBe(0);
  });

  it('shares a purge receipt between overlapping author and destination jobs', async () => {
    const { a, b, fromA, currentB, restart, store, bucket } = setup();
    expect(await restart().submit(fromA, draft(b.currentRevision), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().acceptDeletion(currentB())).toBe(true);
    expect(restart().pending().sort()).toEqual(['a', 'b']);
    expect(await restart().resume('a')).toBe(true);
    expect(store.receipts.size).toBe(0);
    expect(await restart().resume('b')).toBe(true);
    expect(bucket.calls.filter(step => step === 'remove')).toHaveLength(1);
    expect(restart().pending()).toEqual([]);
  });
});

it('commits the revision, issuer fences and job together on the SQLite Durable Object runtime', async () => {
  const bundle = await esbuild.build({
    entryPoints: ['test/monthly-authority-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const local = new Miniflare({
    modules: true, script: bundle.outputFiles[0]!.text,
    durableObjects: { LOGS: { className: 'AuthorityFixture', useSQLite: true } },
  });
  try {
    const response = await local.dispatchFetch('https://example.invalid/', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      rolledBack: true, unchanged: true, accepted: true, advanced: true, settled: true,
      stale: 'closed', files: 0, receipts: 0, pending: 0, starts: 1,
    });
  } finally {
    await local.dispose();
  }
});
