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

function withSources() {
  const fixture = setup();
  const { b, access } = fixture;
  const sources = new Map<string, import('../src/monthly-lineage').MonthlySource>();
  function publish(reference: string, author: string | null, computed = false) {
    sources.set(reference, {
      reference, profileGeneration: b.profileGeneration, revision: fixture.currentB().currentRevision,
      kind: computed ? 'computed' : 'published',
      visibility: author ? 'private' : 'public',
      contributions: author ? [{ actorGeneration: author, version: 'version-' + reference }] : [],
      target: { id: 'same-public-id', name: reference, passTime: '2026-05-02T01:02:03Z',
        lat: 28.1, lon: -111.3, score: 71 },
    });
  }
  publish('private-pass', 'a');
  publish('private-override', 'a', true);
  publish('public-pass', null);
  publish('another-pass', 'b');
  access.resolveSource = (_scope, ref) => sources.get(ref);
  function action(reference: string, key?: string) {
    return {
      source: 'device' as const, revision: b.currentRevision,
      payload: { action: 'shoot', dedupe_key: key, source_ref: reference,
        target_id: 'spoof', target_name: 'spoof', pass_time: 'spoof', score_at_time: 900, contribution_ids: [] },
    };
  }
  return { ...fixture, sources, action, publish };
}

describe('monthly target lineage', () => {
  it('erases a contributor’s target even when only a surviving grantee logged it', async () => {
    const { restart, bucket, store, a, b, c, fromC, currentB, approveB, sources, action, publish } = withSources();
    const key = 'private-pass|2026-05-02T01:02:03Z';
    const first = action('private-pass', key);
    expect(await restart().submit(fromC, first, date)).toBe('committed');
    const [oldKey, oldID] = bucket.starts[0]!;
    const original = bucket.files.get(oldKey)!;
    expect(JSON.parse(original)).toEqual({
      profile: 'sample', received_at: '2026-05-01T00:00:00Z', dedupe_key: key,
      action: 'shoot', target_id: 'same-public-id', target_name: 'private-pass',
      score_at_time: 71, pass_time: '2026-05-02T01:02:03Z',
    });
    expect(original).not.toContain('spoof');
    sources.delete('private-pass');
    expect(await restart().submit(b, action('public-pass', key), date)).toBe('committed');
    expect(bucket.files.get(oldKey)).toBe(original);
    const computed = sources.get('private-override')!;
    sources.set('private-override', { ...computed, target: { ...computed.target, score: undefined } });
    const append = { ...action('private-override'), appendToken: 'private-append' };
    expect(await restart().submit(b, append, date)).toBe('committed');
    expect(JSON.parse(bucket.files.get(bucket.starts[1]![0])!)).not.toHaveProperty('score_at_time');
    expect(await restart().submit(b, action('public-pass', 'public'), date)).toBe('committed');
    expect(await restart().submit(b, action('another-pass', 'separate'), date)).toBe('committed');
    const controls = [...bucket.files].slice(2);
    const calls = bucket.calls.length;
    expect(await restart().acceptDeletion(a)).toBe(true);
    const fresh = currentB();
    expect(fresh.currentRevision).not.toBe(b.currentRevision);
    expect(bucket.calls).toHaveLength(calls);
    expect(await restart().resume('a')).toBe(false);
    expect(restart().survivors(fresh)).toBeUndefined();
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect([...bucket.files]).toEqual(controls);
    expect(bucket.uploads.size).toBe(0);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(b)).toBeUndefined();
    const rows = restart().survivors(fresh)!;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.id)).size).toBe(2);
    for (const row of rows) {
      expect(row).toEqual({ id: expect.any(String), action: 'shoot', receivedAt: '2026-05-01T00:00:00Z' });
    }
    const retained = JSON.stringify([...store.rows]);
    for (const erased of [oldKey, oldID, 'private-pass', 'private-override', 'private-append',
      'version-private', 'spoof']) expect(retained).not.toContain(erased);
    expect(await restart().submit(fromC, first, date)).toBe('closed');
    expect(await restart().submit(b, append, date)).toBe('closed');
    publish('reused-day', null);
    expect(await restart().submit(fresh, { ...action('reused-day', key), revision: fresh.currentRevision },
      date)).toBe('committed');
    expect(restart().survivors(fresh)).toEqual(rows);
    expect(await restart().acceptDeletion(c))
      .toBe(true);
    approveB();
    expect(await restart().resume('c')).toBe(true);
    expect(restart().survivors(currentB())).toHaveLength(1);
    expect(await restart().acceptDeletion(currentB())).toBe(true);
    expect(await restart().resume('b')).toBe(true);
    expect(store.list('monthly:survivor:')).toEqual([]);
    expect(bucket.files.size).toBe(0);
  });

  it('denies missing, mismatched, unverifiable and retired sources before reservation', async () => {
    const { restart, a, b, sources, bucket, store, action, currentB, publish } = withSources();
    const initial = [...store.rows];
    const valid = sources.get('private-pass')!;
    for (const invalid of [
      { ...valid, reference: 'different' },
      { ...valid, profileGeneration: 'pa' },
      { ...valid, revision: 'stale' },
      { ...valid, contributions: [] },
      { ...valid, visibility: 'public' as const },
      { ...valid, contributions: [{ actorGeneration: 'a', version: '' }] },
      { ...valid, contributions: [...valid.contributions, ...valid.contributions] },
      { ...valid, target: { ...valid.target, lat: 91 } },
      { ...valid, target: { ...valid.target, score: NaN } },
    ]) {
      sources.set('private-pass', invalid);
      const entry = action('private-pass', 'once');
      expect(await restart().submit(b, entry, date)).toBe('closed');
      expect(await restart().submit(b, { ...entry, source: 'website' }, date)).toBe('closed');
      expect(await restart().submit(b, { ...action('private-pass'), appendToken: 'device' }, date)).toBe('closed');
    }
    expect(await restart().submit(b, action('unknown', 'once'), date)).toBe('closed');
    expect(await restart().submit(b, draft(b.currentRevision), date)).toBe('closed');
    expect([...store.rows]).toEqual(initial);
    expect(bucket.calls).toEqual([]);
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().resume('a')).toBe(true);
    publish('resurrected', 'a');
    expect(await restart().submit(currentB(), action('resurrected', 'once'), date)).toBe('closed');
    expect(bucket.calls).toEqual([]);
  });
});

describe('target erasure recovery', () => {
  it.each(['putPart', 'reply'])('settles a write paused at %s and keeps only a committed action', async step => {
    const { a, b, action, restart, bucket, approveB, currentB } = withSources();
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    bucket.before = async op => { if (op === step) { enter(); await hold; } };
    const write = restart().submit(b, action('private-pass', 'old'), date);
    await started;
    bucket.before = async () => {};
    expect(await restart().acceptDeletion(a)).toBe(true);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    release();
    expect(await write).toBe('pending');
    expect(bucket.files.size).toBe(0);
    expect(bucket.uploads.size).toBe(0);
    expect(restart().survivors(currentB())).toHaveLength(step === 'reply' ? 1 : 0);
  });

  it('recovers a verified completion if projection storage rolls back after object removal', async () => {
    const { a, b, store, action, restart, bucket, approveB, currentB } = withSources();
    bucket.before = async op => { if (op === 'reply' || op === 'read') throw new Error('lost'); };
    const entry = action('private-override', 'private-action');
    expect(await restart().submit(b, { ...entry, source: 'website',
      payload: { ...entry.payload, action: 'skip' } }, date)).toBe('pending');
    expect(bucket.files.size).toBe(1);
    bucket.before = async () => {};
    expect(await restart().acceptDeletion(a)).toBe(true);
    approveB();
    const put = store.put.bind(store);
    store.put = (key, value) => {
      put(key, value);
      if (key.startsWith('monthly:survivor:')) throw new Error('projection interrupted');
    };
    await expect(restart().resume('a')).rejects.toThrow('projection interrupted');
    expect(bucket.files.size).toBe(0);
    expect(store.list('monthly:survivor:')).toEqual([]);
    expect(store.list('monthly:record:')).toHaveLength(1);
    expect(store.list('monthly:index:')).toHaveLength(1);
    expect(store.receipts.size).toBe(0);
    expect(restart().pending()).toEqual(['a']);
    expect(restart().survivors(currentB())).toBeUndefined();
    store.put = put;
    expect(await restart().resume('a')).toBe(true);
    expect(await restart().resume('a')).toBe(true);
    expect(restart().survivors(currentB())).toEqual([
      { id: expect.any(String), action: 'skip', receivedAt: '2026-05-01T00:00:00Z' },
    ]);
    expect(store.list('monthly:record:')).toEqual([]);
    expect(store.list('monthly:index:')).toEqual([]);
    expect(JSON.stringify([...store.rows])).not.toContain('private-');
    expect(bucket.calls.filter(c => c === 'remove')).toHaveLength(1);
  });

  it.each(['author', 'destination'])('does not retain a projection when the %s is also deleted', async kind => {
    const { a, c, store, fromC, currentB, approveB, action, restart, bucket } = withSources();
    expect(await restart().submit(fromC, action('private-pass', 'dedupe'), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    const other = kind === 'author' ? c : currentB();
    expect(await restart().acceptDeletion(other)).toBe(true);
    if (kind === 'author') approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(await restart().resume(other.actorGeneration)).toBe(true);
    expect(store.list('monthly:survivor:')).toEqual([]);
    expect(bucket.files.size).toBe(0);
    expect(store.receipts.size).toBe(0);
    expect(restart().pending()).toEqual([]);
  });

  it('uses one projection for shared input versions across two erasures and waits for both holds', async () => {
    const { a, b, c, action, restart, sources, store, currentB, approveB } = withSources();
    const old = sources.get('private-pass')!;
    sources.set(old.reference, { ...old, contributions: [
      ...old.contributions, { actorGeneration: 'c', version: 'second-version' },
    ] });
    expect(await restart().submit(b, action(old.reference, 'dedupe'), date)).toBe('committed');
    expect(await restart().acceptDeletion(a)).toBe(true);
    const advanced = currentB();
    expect(await restart().acceptDeletion(c)).toBe(true);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(restart().survivors(currentB())).toBeUndefined();
    expect(await restart().resume('c')).toBe(true);
    expect(restart().survivors(advanced)).toBeUndefined();
    expect(restart().survivors(currentB())).toHaveLength(1);
    expect(restart().survivors({ ...currentB(), actorGeneration: 'denied' })).toBeUndefined();
    expect(restart().survivors({ ...currentB(), actorGeneration: 'a' })).toBeUndefined();
    expect(store.receipts.size).toBe(0);
    expect(JSON.stringify([...store.rows])).not.toContain('second-version');
  });

  it('cannot turn an unverified source, a rating or a legacy reservation into a verified shot', async () => {
    const { a, b, restart, access, bucket } = setup();
    const entry = draft(b.currentRevision);
    const attempt = { ...entry, payload: { ...entry.payload, source_ref: 'missing' } };
    expect(await restart().submit(b, attempt, date)).toBe('closed');
    expect(await restart().submit(b, entry, date)).toBe('committed');
    const count = bucket.calls.length;
    access.resolveSource = () => undefined;
    expect(await restart().submit(b, attempt, date)).toBe('closed');
    expect(bucket.calls).toHaveLength(count);
    expect(restart().survivors(a)).toEqual([]);
    const bound = withSources();
    const rating = bound.action('private-pass', 'rating');
    expect(await bound.restart().submit(bound.b, {
      ...rating, payload: { ...rating.payload, action: 'rate' },
    }, date)).toBe('closed');
    expect(bound.bucket.calls).toEqual([]);
  });
});

describe('source verification continuity', () => {
  it('cannot downgrade a bound profile or silently accept its old key after resolver loss', async () => {
    const { b, restart, bucket, store, action, access } = withSources();
    expect(await restart().submit(b, action('private-pass', 'first'), date)).toBe('committed');
    delete access.resolveSource;
    const before = [...store.rows], calls = bucket.calls.length;
    for (const key of ['first', 'new']) {
      expect(await restart().submit(b, draft(b.currentRevision, 'shoot', key), date)).toBe('closed');
    }
    expect([...store.rows]).toEqual(before);
    expect(bucket.calls).toHaveLength(calls);
  });

  it('persists source verification at registration and rejects unbound nested target data', async () => {
    const { b, restart, bucket, access } = withSources();
    const revision = restart().register('other', 'b', 'outside');
    delete access.resolveSource;
    const registered = { ...b, profileGeneration: 'other', profile: 'outside', currentRevision: revision };
    expect(await restart().submit(registered, draft(revision), date)).toBe('closed');
    expect(await restart().submit(b, { ...draft(b.currentRevision),
      payload: { action: { target_id: 'nested' }, dedupe_key: 'nested' } }, date)).toBe('closed');
    expect(bucket.calls).toEqual([]);
  });
});

it('closes a canonical replay at the writer when a source contributor retires before purge', async () => {
  const { b, bucket, store, access, action } = withSources();
  const writer = new MonthlySettlement(store, bucket, () => true, access.resolveSource);
  const entry = action('private-pass', 'key');
  expect(await writer.submit(b, entry, date)).toBe('committed');
  const [id] = writer.retire('actor', 'a');
  expect(id).toBeTruthy();
  const calls = bucket.calls.length;
  expect(await writer.submit(b, entry, date)).toBe('closed');
  expect(bucket.calls).toHaveLength(calls);
  expect(await writer.purge(id!)).toBe(true);
  expect(bucket.files.size).toBe(0);
  expect(store.list('monthly:survivor:')).toHaveLength(1);
});

describe('ratings from canonical monthly Shoots', () => {
  it('cannot acknowledge an unbound rating by colliding with a committed Shoot key', async () => {
    const { b, restart, action, bucket, store } = withSources();
    expect(await restart().submit(b, action('public-pass', 'same'), date)).toBe('committed');
    const calls = bucket.calls.length;
    const before = [...store.rows];
    const payload = { action: 'rate', dedupe_key: 'same', rating: 4 };
    expect(await restart().submit(b, { ...draft(b.currentRevision), payload }, date)).toBe('closed');
    expect(bucket.calls).toHaveLength(calls);
    expect([...store.rows]).toEqual(before);
  });
});

function rate(revision: string, shoot_ref: string, key = 'stars', rating = 4) {
  return {
    source: 'device' as const, revision,
    payload: { action: 'rate', shoot_ref, dedupe_key: key, rating, observed_obstruction: 'haze' },
  };
}

describe('scoped monthly rating references', () => {
  it('issues identical Log and retry references, independently of the current target or pass publication', async () => {
    const { b, fromC, restart, bucket, sources, action, access, store } = withSources();
    const first = action('private-pass', 'shoot-one');
    const second = action('private-override', 'shoot-two');
    expect(await restart().shootReference(b, first)).toBeUndefined();
    expect(await restart().submit(b, first, date)).toBe('committed');
    const one = await restart().shootReference(b, first);
    expect(one).toMatch(/^[a-f0-9]{64}$/);
    expect(await restart().submit(b, second, date)).toBe('committed');
    const two = await restart().shootReference(b, second);
    expect(two).not.toBe(one);
    const before = [...bucket.files];
    sources.clear();
    access.resolveSource = () => { throw new Error('must use the canonical shot'); };
    expect(await restart().submit(b, first, date)).toBe('committed');
    expect(await restart().shootReference(b, first)).toBe(one);
    const log = await restart().rateableShoots(b);
    expect(log).toHaveLength(2);
    expect(log!.map(s => s.shoot_ref).sort()).toEqual([one, two].sort());
    const other = await restart().shootReference(fromC, first);
    expect(other).not.toBe(one);
    expect(await restart().submit(fromC, rate(b.currentRevision, other!, 'same', 2), date)).toBe('committed');
    expect(await restart().submit(b, {
      ...rate(b.currentRevision, two!, 'same', 5), source: 'website',
    }, date)).toBe('committed');
    expect([...bucket.files].slice(0, 2)).toEqual(before);
    const ratings = [...bucket.files.values()].slice(2).map(body => JSON.parse(body));
    expect(ratings).toHaveLength(2);
    expect(ratings[0].dedupe_key).not.toBe(ratings[1].dedupe_key);
    for (const [index, name] of ['private-pass', 'private-override'].entries()) {
      expect(ratings[index]).toEqual({
        action: 'rate', profile: 'sample', received_at: '2026-05-01T00:00:00Z',
        dedupe_key: expect.stringMatching(/^rate:[0-9a-f]{64}$/),
        rating: index ? 5 : 2, observed_obstruction: 'haze',
        target_id: 'same-public-id', target_name: name, pass_time: '2026-05-02T01:02:03Z', score_at_time: 71,
      });
    }
    const [shotKey, shotID] = bucket.starts[0]!;
    const [, ratingID] = bucket.starts[2]!;
    const saved = store.get<{ log: unknown }>('monthly:record:' + ratingID);
    expect(saved?.log).toMatchObject({
      actorGeneration: 'c', lineage: { action: 'rate', kind: 'published',
        shoot: { id: shotID, actorGeneration: 'b' },
        contributions: [{ actorGeneration: 'a', version: 'version-private-pass' }] },
    });
    expect(JSON.stringify(await restart().rateableShoots(fromC))).not.toContain(shotID);
    expect(JSON.stringify(await restart().rateableShoots(b))).not.toContain(shotKey);
    const replay = rate(b.currentRevision, one!, 'same', 1);
    expect(await restart().submit(b, replay, new Date('2026-06-01T02:03:04Z'))).toBe('committed');
    expect(bucket.files.size).toBe(4);
    expect(store.get('monthly:record:' + ratingID)).toEqual(saved);
    expect(await restart().submit(b, action('private-pass', ratings[0].dedupe_key), date)).toBe('closed');
    const joined = await restart().rateableShoots(b);
    expect(joined?.find(row => row.shoot_ref === one)?.rating).toBe(2);
    expect(joined?.find(row => row.shoot_ref === two)?.rating).toBe(5);
  });

  it('rejects foreign, stale, malformed and client-enriched requests before reservation or physical I/O', async () => {
    const { b, c, fromC, restart, bucket, access, store, action } = withSources();
    const shot = action('public-pass', 'one');
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(b, shot))!;
    const attempt = rate(b.currentRevision, ref);
    const start = [...store.rows], calls = bucket.calls.length;
    for (const extra of [
      { shoot_ref: undefined }, { shoot_ref: '0'.repeat(64) }, { shoot_ref: 'public-pass' },
      { target_id: 'same-public-id' }, { target_name: 'public-pass' }, { pass_time: '2026-05-02T01:02:03Z' },
      { source_ref: 'public-pass' }, { score_at_time: 71 }, { score_provenance: undefined },
      { coordinates: [0, 0] }, { rating: 1.5 }, { rating: 0 }, { rating: 6 }, { rating: '4' },
      { observed_obstruction: 'unknown' }, { dedupe_key: '  ' }, { dedupe_key: undefined },
      { dedupe_key: 'x'.repeat(201) },
    ]) {
      expect(await restart().submit(b, { ...attempt, payload: { ...attempt.payload, ...extra } }, date)).toBe('closed');
    }
    expect(await restart().submit(b, { ...attempt, appendToken: 'append' }, date)).toBe('closed');
    expect(await restart().submit(fromC, attempt, date)).toBe('closed');
    expect(await restart().submit(c, rate(c.currentRevision, ref), date)).toBe('closed');
    await expect(restart().submit(b, rate('old', ref), date)).rejects.toThrow('stale revision');
    access.canWrite = () => false;
    expect(await restart().rateableShoots(b)).toBeUndefined();
    expect(await restart().shootReference(b, shot)).toBeUndefined();
    expect(await restart().submit(b, attempt, date)).toBe('closed');
    expect(bucket.calls).toHaveLength(calls);
    expect([...store.rows]).toEqual(start);
  });

  it('preserves the first writer during overlapping website and device retries after source read recovery', async () => {
    const { b, fromC, restart, bucket, action, store } = withSources();
    const shot = action('public-pass', 'one');
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(fromC, shot))!;
    const other = (await restart().shootReference(b, shot))!;
    const first = rate(b.currentRevision, ref);
    const retry = { ...rate(b.currentRevision, other, 'stars', 1), source: 'website' as const };
    bucket.before = async step => { if (step === 'read') throw new Error('transient'); };
    expect(await restart().submit(fromC, first, date)).toBe('pending');
    expect(await restart().shootReference(b, shot)).toBeUndefined();
    expect(await restart().rateableShoots(b)).toBeUndefined();
    expect(store.list('monthly:index:')).toHaveLength(1);
    let replay;
    bucket.before = async step => {
      if (step !== 'create') return;
      bucket.before = async () => {};
      replay = await restart().submit(b, retry, new Date('2026-06-02T00:00:00Z'));
    };
    expect(await restart().submit(fromC, first, date)).toBe('pending');
    expect(replay).toBe('committed');
    expect(await restart().submit(fromC, first, date)).toBe('committed');
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.files.size).toBe(2);
    expect(store.list('monthly:record:')).toHaveLength(2);
    expect(store.list('monthly:index:')).toHaveLength(2);
    expect(store.get('monthly:record:' + bucket.starts[1]![1])).toMatchObject({
      log: { actorGeneration: 'c', receivedAt: '2026-05-01T00:00:00Z' },
    });
    expect((await restart().rateableShoots(b))![0]!.rating).toBe(4);
  });

  it('requires committed, unaltered Shoot bytes and never issues a reference for Skip, Rate or unbound history', async () => {
    const { b, restart, bucket, action, store } = withSources();
    const shot = action('public-pass', 'one');
    const skip = action('public-pass', 'skip');
    skip.payload.action = 'skip';
    expect(await restart().submit(b, skip, date)).toBe('committed');
    expect(await restart().shootReference(b, action('public-pass', 'skip'))).toBeUndefined();
    bucket.before = async step => { if (step === 'read') throw new Error('lost reply'); };
    expect(await restart().submit(b, shot, date)).toBe('pending');
    expect(await restart().shootReference(b, shot)).toBeUndefined();
    expect(await restart().rateableShoots(b)).toEqual([]);
    bucket.before = async () => {};
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(b, shot))!;
    const [key] = bucket.starts[1]!;
    const original = bucket.files.get(key)!;
    for (const value of [null, '{}']) {
      if (value === null) bucket.files.delete(key);
      else bucket.files.set(key, value);
      const start = [...store.rows];
      expect(await restart().rateableShoots(b)).toEqual([]);
      expect(await restart().shootReference(b, shot)).toBeUndefined();
      expect(await restart().submit(b, rate(b.currentRevision, ref), date)).toBe('closed');
      expect([...store.rows]).toEqual(start);
    }
    bucket.files.set(key, original);
    expect(await restart().submit(b, rate(b.currentRevision, ref), date)).toBe('committed');
    const keyOfRating = JSON.parse(bucket.files.get(bucket.starts[2]![0])!).dedupe_key;
    expect(await restart().shootReference(b, action('public-pass', keyOfRating))).toBeUndefined();
    expect(await restart().rateableShoots(b)).toHaveLength(1);
    const old = setup();
    const legacy = draft(old.b.currentRevision);
    expect(await old.restart().submit(old.b, legacy, date)).toBe('committed');
    old.access.resolveSource = () => undefined;
    expect(await old.restart().shootReference(old.b, legacy)).toBeUndefined();
    expect(await old.restart().rateableShoots(old.b)).toEqual([]);
  });

  it('uses original receipt time then stable record ID, never completion order or a matching pass key', async () => {
    const { b, restart, bucket, action, store } = withSources();
    const shot = action('public-pass', 'one');
    await restart().submit(b, shot, date);
    await restart().submit(b, action('public-pass', 'two'), date);
    const ref = (await restart().shootReference(b, shot))!;
    const when = new Date('2026-06-07T00:00:00Z');
    for (const [key, rating, observed] of [['early', 2, 'cloudy'], ['late', 5, 'clear']] as const) {
      const write = rate(b.currentRevision, ref, key, rating);
      write.payload.observed_obstruction = observed;
      expect(await restart().submit(b, write, when)).toBe('committed');
    }
    expect(await restart().submit(b, rate(b.currentRevision, ref, 'older', 1), date)).toBe('committed');
    const useFirst = bucket.starts[2]![1] > bucket.starts[3]![1];
    for (let i = 0; i < 2; i++) {
      const log = (await restart().rateableShoots(b))!;
      expect(log).toHaveLength(2);
      expect(log.find(row => row.shoot_ref === ref)).toMatchObject(useFirst
        ? { rating: 2, observed_obstruction: 'cloudy' }
        : { rating: 5, observed_obstruction: 'clear' });
      expect(log.find(row => row.shoot_ref !== ref)).not.toHaveProperty('rating');
      store.rows = new Map([...store.rows].reverse());
    }
    const newest = {
      source: 'device' as const, revision: b.currentRevision,
      payload: { action: 'rate', dedupe_key: 'newest', shoot_ref: ref, rating: 3 },
    };
    expect(await restart().submit(b, newest, new Date('2026-06-08T00:00:00Z'))).toBe('committed');
    const updated = (await restart().rateableShoots(b))!.find(row => row.shoot_ref === ref);
    expect(updated?.rating).toBe(3);
    expect(updated).not.toHaveProperty('observed_obstruction');
  });
});

describe('monthly rating invalidation', () => {
  const survivingRate = {
    id: expect.any(String), receivedAt: '2026-05-01T00:00:00Z',
    action: 'rate', rating: 4, observed_obstruction: 'haze',
  };

  it('invalidates linked ratings on public Shoot erasure, even if the same target, time and key return', async () => {
    const { a, b, c, restart, fromA, fromC, currentB, approveB, action, bucket, store, publish } = withSources();
    const shot = action('public-pass', 'old-shoot');
    expect(await restart().submit(fromA, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(fromC, shot))!;
    expect(await restart().submit(fromC, rate(b.currentRevision, ref, 'old-rating'), date)).toBe('committed');
    const original = bucket.starts.flat();
    const key = JSON.parse(bucket.files.get(bucket.starts[1]![0])!).dedupe_key;
    const control = action('another-pass', 'unrelated');
    expect(await restart().submit(b, control, date)).toBe('committed');
    const oldControl = await restart().shootReference(fromC, control);
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await restart().rateableShoots(currentB())).toBeUndefined();
    expect(restart().survivors(currentB())).toBeUndefined();
    approveB();
    expect(await restart().resume('a')).toBe(true);
    const fresh = { ...currentB(), actorGeneration: 'c' };
    const revision = fresh.currentRevision;
    expect(restart().survivors(fresh)).toEqual([survivingRate]);
    const retained = JSON.stringify([[...store.rows], [...bucket.files], [...bucket.uploads]]);
    for (const gone of [...original, ref, key, 'old-shoot', 'old-rating', 'public-pass']) {
      expect(retained).not.toContain(gone);
    }
    const after = (await restart().rateableShoots(fresh))!;
    expect(after).toHaveLength(1);
    expect(after[0]!.shoot_ref).not.toEqual(oldControl);
    expect(after[0]!.target_name).toBe('another-pass');
    publish('public-pass', null);
    expect(await restart().submit(fresh, { ...shot, revision }, date)).toBe('committed');
    for (const stale of [ref, oldControl!]) {
      expect(await restart().submit(fresh, rate(revision, stale, 'old-rating'), date)).toBe('closed');
    }
    expect(store.list('monthly:record:')).toHaveLength(2);
    expect((await restart().rateableShoots(fresh))!.every(row => row.rating === undefined)).toBe(true);
    expect(await restart().submit(fresh, rate(revision, after[0]!.shoot_ref), date)).toBe('committed');
    expect(await restart().acceptDeletion(c)).toBe(true);
    approveB();
    expect(await restart().resume('c')).toBe(true);
    expect(restart().survivors(currentB())).toEqual([]);
  });

  it.each(['read', 'complete'])('projects only committed observations after a lost %s and contributor deletion', async fail => {
    const { a, b, restart, fromC, currentB, approveB, action, bucket, store } = withSources();
    const shot = action('private-override', 'canonical');
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(fromC, shot))!;
    bucket.before = async step => { if (step === fail && bucket.starts.length === 2) throw new Error('interrupted'); };
    expect(await restart().submit(fromC, rate(b.currentRevision, ref), date)).toBe('pending');
    bucket.before = async () => {};
    expect(bucket.files.size).toBe(fail === 'read' ? 2 : 1);
    expect(await restart().acceptDeletion(a)).toBe(true);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    const survivors = restart().survivors(currentB())!;
    expect(survivors).toHaveLength(fail === 'read' ? 2 : 1);
    expect(survivors).toContainEqual({ id: expect.any(String), receivedAt: '2026-05-01T00:00:00Z', action: 'shoot' });
    if (fail === 'read') expect(survivors).toContainEqual(survivingRate);
    expect(await restart().rateableShoots(currentB())).toEqual([]);
    expect(store.list('monthly:index:')).toEqual([]);
    expect(store.list('monthly:record:')).toEqual([]);
    expect(store.receipts.size).toBe(0);
    expect(bucket.files.size).toBe(0);
    expect(bucket.uploads.size).toBe(0);
    const retained = JSON.stringify([...store.rows]);
    for (const gone of [...bucket.starts.flat(), ref, 'private-override', 'same-public-id', '2026-05-02T01:02:03Z']) {
      expect(retained).not.toContain(gone);
    }
  });

  it('deletes the rating author’s stars without losing the source Shoot', async () => {
    const { b, c, restart, fromC, currentB, approveB, action, bucket } = withSources();
    const shot = action('public-pass', 'one');
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(fromC, shot))!;
    expect(await restart().submit(fromC, rate(b.currentRevision, ref), date)).toBe('committed');
    expect(await restart().acceptDeletion(c)).toBe(true);
    approveB();
    expect(await restart().resume('c')).toBe(true);
    expect(bucket.files.size).toBe(1);
    expect(restart().survivors(currentB())).toEqual([]);
    const log = (await restart().rateableShoots(currentB()))!;
    expect(log).toHaveLength(1);
    expect(log[0]).not.toHaveProperty('rating');
    expect(log[0]).not.toHaveProperty('observed_obstruction');
  });

  it.each(['reference', 'log', 'reservation'])('rechecks the profile after delayed %s read', async kind => {
    const { a, b, restart, fromA, action, bucket, store } = withSources();
    const shot = action('public-pass', 'one');
    expect(await restart().submit(fromA, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(b, shot))!;
    let retired = false;
    bucket.before = async step => {
      if (step === 'read' && !retired) retired = await restart().acceptDeletion(a);
    };
    if (kind === 'reference') expect(await restart().shootReference(b, shot)).toBeUndefined();
    if (kind === 'log') expect(await restart().rateableShoots(b)).toBeUndefined();
    if (kind === 'reservation') expect(await restart().submit(b, rate(b.currentRevision, ref), date)).toBe('closed');
    expect(retired).toBe(true);
    expect(bucket.starts).toHaveLength(1);
    expect(store.list('monthly:record:')).toHaveLength(1);
  });

  it('rechecks the original Shoot author before completing a delayed rating', async () => {
    const { b, restart, fromA, action, bucket, inactive } = withSources();
    const shot = action('public-pass', 'one');
    expect(await restart().submit(fromA, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(b, shot))!;
    bucket.before = async step => { if (step === 'putPart') inactive.add('a'); };
    expect(await restart().submit(b, rate(b.currentRevision, ref), date)).toBe('pending');
    expect(bucket.files.size).toBe(1);
    expect(await restart().rateableShoots(b)).toEqual([]);
  });
});

describe('monthly Shoot retention', () => {
  async function rated(fail?: string) {
    const fixture = withSources();
    const { b, store, bucket, restart, fromC, action, access } = fixture;
    const writer = () => new MonthlySettlement(store, bucket, () => true, access.resolveSource);
    const shot = action('private-pass', 'expire-shot');
    expect(await restart().submit(b, shot, date)).toBe('committed');
    const ref = (await restart().shootReference(fromC, shot))!;
    const rating = rate(b.currentRevision, ref, 'expire-stars');
    const later = new Date('2026-06-05T00:00:00Z');
    bucket.before = async step => {
      if (step === fail && bucket.starts.length === 2) throw new Error('interrupted');
    };
    expect(await restart().submit(fromC, rating, later)).toBe(fail ? 'pending' : 'committed');
    bucket.before = async () => {};
    const id = bucket.starts[0]![1], linked = bucket.starts[1]![1];
    return { ...fixture, writer, shot, ref, rating, id, linked, later };
  }

  it('retains only independent stars, dropping every link and reservation before acknowledging the Shoot', async () => {
    const { writer, id, b, fromC, restart, action, shot, rating, ref, bucket, store, later } = await rated();
    expect(await restart().submit(fromC, rate(b.currentRevision, ref, 'another-rating', 2), later)).toBe('committed');
    const gone = [...bucket.starts.flat(), ref, 'expire-shot', 'private-pass'];
    const other = action('public-pass', 'unrelated');
    expect(await restart().submit(b, other, date)).toBe('committed');
    const keep = [...bucket.files].slice(-1);
    expect(await writer().purge(id)).toBe(true);
    expect(await writer().purge(id)).toBe(true);
    expect(store.receipts.size).toBe(1);
    await writer().acknowledgePurge(id);
    expect(await writer().purge(id)).toBe(false);
    expect(store.receipts.size).toBe(0);
    expect([...bucket.files]).toEqual(keep);
    expect(bucket.uploads.size).toBe(0);
    expect(store.list('monthly:record:')).toHaveLength(1);
    expect(store.list('monthly:index:')).toHaveLength(1);
    const retained = JSON.stringify([...store.rows]);
    for (const value of gone) expect(retained).not.toContain(value);
    const survivors = restart().survivors(b)!;
    expect(survivors).toHaveLength(2);
    for (const stars of [4, 2]) {
      expect(survivors).toContainEqual({ id: expect.any(String), action: 'rate', rating: stars,
        observed_obstruction: 'haze', receivedAt: '2026-06-05T00:00:00Z' });
    }
    expect(await restart().submit(b, shot, date)).toBe('committed');
    expect(await restart().submit(fromC, rating, date)).toBe('closed');
    expect((await restart().rateableShoots(b))!.every(row => row.rating === undefined)).toBe(true);
  });

  it('holds the Shoot closed until every dependent rating is verifiably removed across restarts', async () => {
    const { writer, id, fromC, restart, rating, shot, bucket, store } = await rated();
    const object = bucket.starts[1]![0];
    const body = bucket.files.get(object)!;
    bucket.files.set(object, 'unexpected');
    expect(await writer().purge(id)).toBe(false);
    expect(store.receipts.size).toBe(0);
    expect(await restart().shootReference(fromC, shot)).toBeUndefined();
    expect(await restart().submit(fromC, rating, date)).toBe('closed');
    expect(restart().survivors(fromC)).toEqual([]);
    expect(bucket.files.get(object)).toBe('unexpected');
    bucket.files.set(object, body);
    const put = store.put.bind(store);
    store.put = (key, value) => {
      put(key, value);
      if (key.startsWith('monthly:survivor:')) throw new Error('interrupted');
    };
    await expect(writer().purge(id)).rejects.toThrow('interrupted');
    expect(bucket.files.size).toBe(0);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(fromC)).toEqual([]);
    store.put = put;
    expect(await writer().purge(id)).toBe(true);
    await writer().acknowledgePurge(id);
    expect(restart().survivors(fromC)).toHaveLength(1);
    expect(store.list('monthly:record:')).toEqual([]);
    expect(store.list('monthly:index:')).toEqual([]);
    expect(store.receipts.size).toBe(0);
  });

  it.each(['read', 'complete'])('settles an interrupted %s for a rating 35 days newer than its Shoot', async fail => {
    const { writer, id, b, restart, bucket, store } = await rated(fail);
    if (fail === 'complete') {
      bucket.before = async step => { if (step === 'abort') throw new Error('not yet terminal'); };
      expect(await writer().purge(id)).toBe(false);
      expect(bucket.uploads.size).toBe(1);
      expect(store.receipts.size).toBe(0);
      bucket.before = async () => {};
    }
    expect(await writer().purge(id)).toBe(true);
    await writer().acknowledgePurge(id);
    expect(restart().survivors(b)).toEqual(fail === 'complete' ? [] : [{
      id: expect.any(String), action: 'rate', rating: 4,
      observed_obstruction: 'haze', receivedAt: '2026-06-05T00:00:00Z',
    }]);
    expect(bucket.files.size).toBe(0);
    expect(bucket.uploads.size).toBe(0);
    expect(store.list('monthly:record:')).toEqual([]);
    expect(store.list('monthly:index:')).toEqual([]);
    expect(store.receipts.size).toBe(0);
    expect(JSON.stringify([...store.rows])).not.toContain(id);
  });

  it('does not duplicate the observation or recreate receipts when another purge finishes first', async () => {
    const { writer, id, b, restart, bucket, store } = await rated();
    let finished = false;
    bucket.before = async step => {
      if (step !== 'remove' || bucket.files.size !== 1) return;
      bucket.before = async () => {};
      finished = await writer().purge(id);
      await writer().acknowledgePurge(id);
    };
    expect(await writer().purge(id)).toBe(true);
    expect(finished).toBe(true);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(b)).toHaveLength(1);
    expect(bucket.files.size).toBe(0);
  });

  it('preserves the independent receipt when the rating author retires during retention', async () => {
    const { writer, id, c, restart, approveB, currentB, bucket, store } = await rated();
    let retired = false;
    bucket.before = async step => {
      if (step === 'remove' && !retired) retired = await restart().acceptDeletion(c);
    };
    expect(await writer().purge(id)).toBe(true);
    expect(retired).toBe(true);
    await writer().acknowledgePurge(id);
    approveB();
    expect(await restart().resume('c')).toBe(true);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(currentB())).toEqual([]);
    expect(bucket.files.size).toBe(0);
  });

  it('shares the Shoot receipt with a contributor job accepted mid-purge without reviving the expired Shoot', async () => {
    const { writer, id, a, restart, approveB, currentB, bucket, store } = await rated();
    let retired = false;
    bucket.before = async step => {
      if (step === 'remove' && bucket.files.size === 1) retired = await restart().acceptDeletion(a);
    };
    expect(await writer().purge(id)).toBe(true);
    expect(retired).toBe(true);
    await writer().acknowledgePurge(id);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(currentB())).toEqual([{
      id: expect.any(String), action: 'rate', rating: 4,
      observed_obstruction: 'haze', receivedAt: '2026-06-05T00:00:00Z',
    }]);
  });

  it('does not project an expired rating if its own purge already started', async () => {
    const { writer, id, linked, b, restart, bucket, store } = await rated();
    bucket.before = async step => { if (step === 'remove') throw new Error('interrupted'); };
    expect(await writer().purge(linked)).toBe(false);
    bucket.before = async () => {};
    expect(await writer().purge(id)).toBe(true);
    await writer().acknowledgePurge(id);
    expect(await writer().purge(linked)).toBe(true);
    await writer().acknowledgePurge(linked);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(b)).toEqual([]);
    expect(bucket.files.size).toBe(0);
  });

  it.each(['shoot', 'rate'])('expires the %s even after contributor retirement was accepted', async action => {
    const { writer, id, linked, a, restart, approveB, currentB, store } = await rated();
    const target = action === 'shoot' ? id : linked;
    expect(await restart().acceptDeletion(a)).toBe(true);
    expect(await writer().purge(target)).toBe(true);
    await writer().acknowledgePurge(target);
    expect(await writer().purge(target)).toBe(false);
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(restart().survivors(currentB())!.map(row => row.action)).toEqual([action === 'shoot' ? 'rate' : 'shoot']);
    expect(store.receipts.size).toBe(0);
  });

  it.each(['shoot', 'rate'])('retains the %s expiry receipt across a lost sync and intervening authority recovery', async action => {
    const { writer, id, linked, a, restart, approveB, currentB, store, bucket } = await rated();
    const target = action === 'shoot' ? id : linked;
    bucket.before = async step => {
      if (step !== 'remove') return;
      bucket.before = async () => {};
      await restart().acceptDeletion(a);
    };
    store.sync = async () => {
      if (!store.get('monthly:record:' + target) && store.receipts.size) throw new Error('lost expiry reply');
    };
    await expect(writer().purge(target)).rejects.toThrow('lost expiry reply');
    store.sync = async () => {};
    approveB();
    expect(await restart().resume('a')).toBe(true);
    expect(store.receipts.size).toBe(1);
    expect(restart().survivors(currentB())!.map(row => row.action)).toEqual([action === 'shoot' ? 'rate' : 'shoot']);
    const calls = [...bucket.calls];
    expect(await writer().purge(target)).toBe(true);
    expect(await writer().purge(crypto.randomUUID())).toBe(false);
    await writer().acknowledgePurge(target);
    expect(await writer().purge(target)).toBe(false);
    expect(bucket.calls).toEqual(calls);
    expect(store.receipts.size).toBe(0);
  });

  it('records expiry while an authority purge is already removing the same Shoot', async () => {
    const { writer, id, a, restart, approveB, currentB, store, bucket } = await rated();
    expect(await restart().acceptDeletion(a)).toBe(true);
    approveB();
    let expired = false;
    bucket.before = async step => {
      if (step !== 'remove') return;
      bucket.before = async () => {};
      expired = await writer().purge(id);
    };
    expect(await restart().resume('a')).toBe(true);
    expect(expired).toBe(true);
    expect(restart().survivors(currentB())!.map(row => row.action)).toEqual(['rate']);
    expect(await writer().purge(id)).toBe(true);
    await writer().acknowledgePurge(id);
    expect(store.receipts.size).toBe(0);
  });

  it('cannot purge a live Shoot as an authority job that never selected it', async () => {
    const { writer, id, store, bucket } = await rated();
    const before = [...store.rows], calls = [...bucket.calls];
    expect(await writer().purge(id, 'authority')).toBe(false);
    expect([...store.rows]).toEqual(before);
    expect(bucket.calls).toEqual(calls);
    expect(store.receipts.size).toBe(0);
  });

  it('keeps explicit expiry separate from a standalone contributor removal', async () => {
    const { writer, id, linked, b, restart, store } = await rated();
    expect(writer().retire('actor', 'a').sort()).toEqual([id, linked].sort());
    expect(await writer().purge(id, 'expiry')).toBe(true);
    await writer().acknowledgePurge(id);
    expect(await writer().purge(linked)).toBe(true);
    await writer().acknowledgePurge(linked);
    expect(restart().survivors(b)!.map(row => row.action)).toEqual(['rate']);
    expect(store.receipts.size).toBe(0);
  });

  it.each([
    ['shoot', false], ['shoot', true], ['rate', false], ['rate', true],
  ] as const)('rejects late expiry against a standalone %s retirement receipt, lost sync %s', async (action, lost) => {
    const { writer, id, linked, b, restart, store, bucket } = await rated();
    const target = action === 'shoot' ? id : linked;
    const other = action === 'shoot' ? linked : id;
    expect(writer().retire('actor', 'a').sort()).toEqual([id, linked].sort());
    if (lost) {
      store.sync = async () => {
        if (!store.get('monthly:record:' + target)) throw new Error('lost retirement reply');
      };
      await expect(writer().purge(target)).rejects.toThrow('lost retirement reply');
      store.sync = async () => {};
    } else {
      expect(await writer().purge(target)).toBe(true);
    }
    const survivors = restart().survivors(b)!;
    expect(survivors.some(row => row.action === action)).toBe(true);
    const calls = [...bucket.calls], receipts = [...store.receipts];
    expect(await writer().purge(target, 'expiry')).toBe(false);
    expect(await writer().purge(target, 'authority')).toBe(false);
    expect(await writer().purge(target)).toBe(true);
    expect([...store.receipts]).toEqual(receipts);
    expect(bucket.calls).toEqual(calls);
    expect(restart().survivors(b)).toEqual(survivors);
    await writer().acknowledgePurge(target);
    expect(await writer().purge(target)).toBe(false);
    expect(await writer().purge(other)).toBe(true);
    expect(await writer().purge(other, 'expiry')).toBe(false);
    await writer().acknowledgePurge(other);
    expect(store.receipts.size).toBe(0);
    expect(restart().survivors(b)!.map(row => row.action).sort()).toEqual(['rate', 'shoot']);
  });

  it.each(['shoot', 'rate'])('recognizes an actual %s expiry after a lost reply using either retry form', async action => {
    const { writer, id, linked, b, restart, store } = await rated();
    const target = action === 'shoot' ? id : linked;
    store.sync = async () => {
      if (!store.get('monthly:record:' + target)) throw new Error('lost expiry reply');
    };
    await expect(writer().purge(target, 'expiry')).rejects.toThrow('lost expiry reply');
    store.sync = async () => {};
    expect(store.receipts.size).toBe(1);
    expect(await writer().purge(target, 'expiry')).toBe(true);
    expect(await writer().purge(target)).toBe(true);
    expect(await writer().purge(target, 'authority')).toBe(false);
    expect(restart().survivors(b)!.some(row => row.action === action)).toBe(false);
    await writer().acknowledgePurge(target);
    expect(await writer().purge(target, 'expiry')).toBe(false);
    expect(await writer().purge(target)).toBe(false);
    expect(store.receipts.size).toBe(0);
  });
});

describe('W-21 migration holds', () => {
  const log = { path: 'log/202501/retry.json', body: '{"dedupe_key":"shared","received_at":"2025-01-02T00:00:00Z"}' };
  function migrating() {
    const { a, bucket, store, access, restart } = setup();
    const old = new Bucket();
    old.files.set(log.path, log.body);
    const migrate = () => new MonthlyAuthority(store, bucket, access, Date.now, old);
    return { a, bucket, old, store, restart, migrate };
  }

  it('keeps writes and deletion closed after losing the adapter before settlement', async () => {
    const { a, bucket, old, migrate, restart } = migrating();
    expect(await migrate().adoptLegacyLogs([log], () => a, () => false)).toBe(false);
    expect(await restart().submit(a, draft(a.currentRevision), date)).toBe('closed');
    expect(await restart().acceptDeletion(a)).toBe(false);
    expect(old.calls).toEqual([]);
    expect(bucket.calls).toEqual([]);
    expect(await migrate().adoptLegacyLogs([log], () => a, () => true)).toBe(true);
    expect(await migrate().submit(a, draft(a.currentRevision), date)).toBe('committed');
    expect(old.files.size + bucket.files.size).toBe(1);
  });

  it('cannot accept a profile deletion while retained records await verification', async () => {
    const { a, old, migrate, restart } = migrating();
    const outcomes: boolean[] = [];
    old.before = async () => {
      outcomes.push(await migrate().acceptDeletion(a), await restart().acceptDeletion(a));
    };
    const adopted = await migrate().adoptLegacyLogs([log], () => a, () => true);
    old.before = async () => {};
    expect(outcomes).toEqual([false, false]);
    expect(adopted).toBe(true);
    expect(await migrate().acceptDeletion(a)).toBe(true);
    expect(await migrate().resume(a.actorGeneration)).toBe(true);
    expect(old.files.size).toBe(0);
  });

  it('holds the realm before the first await and through a missing registry entry', async () => {
    const { a, migrate, restart } = migrating();
    const attempt = migrate().adoptLegacyLogs([log], () => undefined, () => true);
    const deletion = restart().acceptDeletion(a);
    await expect(attempt).rejects.toThrow('missing log scope');
    expect(await deletion).toBe(false);
    expect(await restart().submit(a, draft(a.currentRevision), date)).toBe('closed');
    expect(await migrate().adoptLegacyLogs([log], () => a, () => true)).toBe(true);
  });

  it('rejects adoption on a live writer without holding its existing traffic', async () => {
    const { a, bucket, migrate, restart } = migrating();
    const attempt = draft(a.currentRevision);
    expect(await restart().submit(a, attempt, date)).toBe('committed');
    for (const settled of [false, true]) {
      expect(await migrate().adoptLegacyLogs([log], () => a, () => settled)).toBe(false);
      expect(await restart().submit(a, attempt, date)).toBe('committed');
    }
    expect(bucket.starts).toHaveLength(1);
    expect(await restart().acceptDeletion(a)).toBe(true);
  });
});
