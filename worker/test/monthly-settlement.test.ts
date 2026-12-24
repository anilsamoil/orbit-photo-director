import { describe, expect, it } from 'vitest';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { MonthlySettlement } from '../src/monthly-settlement';
import { Bucket } from './monthly-sqlite-entry';

const scope = { actorGeneration: 'a', profileGeneration: 'p', currentRevision: '1', profile: 'sample' };
const other = { ...scope, actorGeneration: 'b' };
const entry = { source: 'website' as const, revision: '1', payload: { dedupe_key: 'a/b', action: 'shoot' } };
const retry = { ...entry, source: 'device' as const, payload: { ...entry.payload, action: 'skip' } };
const dec = new Date('2025-12-31T23:59:59Z');
const jan = new Date('2026-01-02T00:00:00Z');

class Storage {
  rows = new Map<string, unknown>();
  receipts = new Set<string>();
  closed(digest: string) { return this.receipts.has(digest); }
  recordClosure(digest: string) { this.receipts.add(digest); }
  forgetClosure(digest: string) { this.receipts.delete(digest); }
  fail = false;
  get<T>(key: string) { return structuredClone(this.rows.get(key)) as T | undefined; }
  put<T>(key: string, value: T) { this.rows.set(key, structuredClone(value)); }
  delete(key: string) { this.rows.delete(key); }
  list<T>(prefix: string) {
    return [...structuredClone(this.rows)].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value as T);
  }
  transactionSync<T>(run: () => T) {
    const before = new Map(this.rows);
    const receipts = new Set(this.receipts);
    try {
      const result = run();
      if (this.fail) throw new Error('not committed');
      return result;
    } catch (error) {
      this.rows = before;
      this.receipts = receipts;
      throw error;
    }
  }
  async sync() {}
}

function pause() {
  let announce!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const wait = new Promise<void>(resolve => { resume = resolve; });
  return { entered, resume, hold() { announce(); return wait; } };
}

function setup() {
  const store = new Storage();
  const bucket = new Bucket();
  const gate = { revision: '1', open: true };
  const restart = () => new MonthlySettlement(store, bucket,
    (s, _owner) => gate.open && s.currentRevision === gate.revision);
  return { store, bucket, gate, restart };
}

describe('monthly settlement', () => {
  it('keeps the first arrival and bytes when the other route wins completion after restart', async () => {
    const { store, bucket, restart } = setup();
    const delay = pause();
    bucket.before = async step => { if (step === 'create') await delay.hold(); };
    const first = restart().submit(scope, entry, dec);
    await delay.entered;
    expect(JSON.stringify([...store.rows])).toContain('202512');
    bucket.before = async () => {};
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    delay.resume();
    await first;
    expect(await restart().submit(scope, entry, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(2);
    expect(bucket.starts[0]).toEqual(bucket.starts[1]);
    expect(bucket.starts[0]![0]).toMatch(/^log\/[0-9a-f-]{36}$/);
    expect(bucket.starts[0]![1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.files.size).toBe(1);
    expect(JSON.parse([...bucket.files.values()][0]!)).toEqual({
      ...entry.payload, profile: 'sample', received_at: dec.toISOString().replace('.000', ''),
    });
  });

  it('performs no dispatch if the reservation transaction rolls back', async () => {
    const { store, bucket, restart } = setup();
    store.fail = true;
    await expect(restart().submit(scope, entry, dec)).rejects.toThrow('not committed');
    expect(store.rows.size).toBe(0);
    expect(bucket.calls).toEqual([]);
  });
});

describe('replay after a delivery failure', () => {
  it('requires the same bytes on readback and never replaces an already delivered record', async () => {
    const { bucket, restart } = setup();
    bucket.before = async step => { if (step === 'reply' || step === 'read') throw new Error('lost'); };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    const [key, original] = [...bucket.files][0]!;
    bucket.before = async () => {};
    bucket.files.set(key, original + ' ');
    expect(await restart().submit(other, retry, jan)).toBe('pending');
    bucket.files.set(key, original);
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    bucket.files.delete(key);
    expect(await restart().submit(other, retry, jan)).toBe('pending');
    expect(bucket.calls.filter(step => step === 'complete')).toHaveLength(1);
  });

  it('recovers a lost completion immediately when exact readback is available', async () => {
    const { bucket, restart } = setup();
    bucket.before = async step => { if (step === 'reply') throw new Error('lost'); };
    expect(await restart().submit(scope, entry, dec)).toBe('committed');
    expect(bucket.calls).toEqual(['create', 'putPart', 'complete', 'read']);
  });

  it('reuses a native append after lost acknowledgement but keeps unrelated appends separate', async () => {
    const { bucket, restart } = setup();
    const append = { ...retry, payload: { action: 'skip' }, appendToken: 'event-1' };
    bucket.before = async step => { if (step === 'read') throw new Error('lost'); };
    expect(await restart().submit(scope, append, dec)).toBe('pending');
    bucket.before = async () => {};
    expect(await restart().submit(scope, append, jan)).toBe('committed');
    expect(bucket.files.size).toBe(1);
    expect(JSON.parse([...bucket.files.values()][0]!).received_at).toBe('2025-12-31T23:59:59Z');
    await restart().submit(other, append, jan);
    await restart().submit(scope, { ...append, appendToken: 'event-2' }, jan);
    await restart().submit({ ...scope, profileGeneration: 'other' }, append, jan);
    await restart().submit(scope, { ...entry, payload: {} }, jan);
    await restart().submit(scope, { ...entry, payload: {} }, jan);
    expect(bucket.files.size).toBe(6);
  });

  it.each(['create', 'putPart', 'complete'])('keeps the reservation across a lost %s', async fault => {
    const { bucket, restart } = setup();
    bucket.before = async step => { if (step === fault) throw new Error('lost'); };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    bucket.before = async () => {};
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    expect(bucket.files.size).toBe(1);
    expect([...bucket.files.keys()]).toEqual([bucket.starts[0]![0]]);
    expect(JSON.parse([...bucket.files.values()][0]!).action).toBe('shoot');
  });

  it('does not abandon an unresolved upload on a missing object or failed status check', async () => {
    const { bucket, restart } = setup();
    bucket.before = async step => { if (step === 'complete' || step === 'listParts') throw new Error('lost'); };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    expect(await restart().submit(scope, entry, jan)).toBe('pending');
    expect(bucket.calls).toEqual(['create', 'putPart', 'complete', 'read', 'listParts']);
    expect(bucket.starts).toHaveLength(1);
    expect(bucket.uploads.size).toBe(1);
    bucket.before = async () => {};
    bucket.uploads.clear();
    expect(await restart().submit(other, retry, jan)).toBe('pending');
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(2);
    expect(bucket.starts[0]).toEqual(bucket.starts[1]);
  });
});

describe('closure during monthly settlement', () => {
  it('rejects invalid requests and fences before touching the monthly store', async () => {
    const { store, bucket, restart, gate } = setup();
    const writer = restart();
    await expect(writer.submit(scope, { ...entry, revision: 'old' }, jan)).rejects.toThrow('stale revision');
    await expect(writer.submit(scope, { ...retry, payload: {} }, jan)).rejects.toThrow('invalid append');
    gate.revision = '2';
    expect(await writer.submit(scope, entry, jan)).toBe('closed');
    gate.revision = '1';
    gate.open = false;
    expect(await writer.submit(scope, entry, jan)).toBe('closed');
    expect(bucket.calls).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  it.each(['create', 'putPart', 'complete', 'read'])('fences a request paused at %s and never acknowledges late delivery', async step => {
    const { bucket, store, restart } = setup();
    const delay = pause();
    bucket.before = async current => { if (current === step) await delay.hold(); };
    const request = restart().submit(scope, entry, dec);
    await delay.entered;
    const [id] = restart().retire('actor', 'a');
    expect(id).toBe(bucket.starts[0]![1]);
    bucket.before = async () => {};
    expect(await restart().submit(other, retry, jan)).toBe('closed');
    expect(await restart().purge(id!)).toBe(true);
    delay.resume();
    expect(await request).toBe('pending');
    expect(await restart().submit(scope, entry, jan)).toBe('closed');
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.files.size).toBe(0);
    expect([...store.rows]).toEqual([['monthly:actor:a', true]]);
    if (step === 'create') expect(bucket.calls).not.toContain('putPart');
    if (step === 'putPart') expect(bucket.calls).not.toContain('complete');
  });

  it('checks current provider admission before the next storage dispatch', async () => {
    const { bucket, gate, restart } = setup();
    bucket.before = async step => { if (step === 'putPart') gate.open = false; };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    expect(bucket.calls).toEqual(['create', 'putPart']);
    gate.open = true;
    bucket.before = async () => {};
    expect(await restart().submit(scope, entry, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(1);
  });

  it('keeps a closed upload across restart until terminal status and verified absence', async () => {
    const { bucket, restart, store } = setup();
    bucket.before = async step => {
      if (step === 'complete' || step === 'abort') throw new Error('unresolved');
    };
    await restart().submit(scope, entry, dec);
    const [id] = restart().retire('profile', 'p');
    expect(await restart().purge(id!)).toBe(false);
    expect(bucket.calls).not.toContain('remove');
    expect(bucket.uploads.size).toBe(1);
    expect(await restart().submit(other, retry, jan)).toBe('closed');
    bucket.before = async step => { if (step === 'listParts') throw new Error('unresolved'); };
    expect(await restart().purge(id!)).toBe(false);
    expect(bucket.calls).not.toContain('remove');
    bucket.before = async step => { if (step === 'read') throw new Error('unresolved'); };
    expect(await restart().purge(id!)).toBe(false);
    expect(store.rows.size).toBeGreaterThan(1);
    bucket.before = async () => {};
    expect(await restart().purge(id!)).toBe(true);
    expect(bucket.uploads.size).toBe(0);
    expect([...store.rows]).toEqual([['monthly:profile:p', true]]);
  });

  it('drains just the selected record for retention and preserves other data', async () => {
    const { bucket, restart } = setup();
    await restart().submit(scope, entry, dec);
    const [key, id] = bucket.starts[0]!;
    await restart().submit(other, { ...retry, payload: { dedupe_key: 'another' } }, jan);
    bucket.before = async step => { if (step === 'remove') throw new Error('not deleted'); };
    expect(await restart().purge(id)).toBe(false);
    expect(bucket.files.has(key)).toBe(true);
    expect(await restart().submit(scope, entry, jan)).toBe('closed');
    bucket.before = async () => {};
    expect(await restart().purge(id)).toBe(true);
    expect(bucket.files.size).toBe(1);
    expect(bucket.files.has(key)).toBe(false);
    expect(restart().retire('actor', 'a')).toEqual([]);
    expect(restart().retire('actor', 'b')).toEqual([bucket.starts[1]![1]]);
  });
});

describe('reservation integrity', () => {
  it('does not erase ambiguous or unrelated content at a claimed destination', async () => {
    const { bucket, restart } = setup();
    await restart().submit(scope, entry, dec);
    const [key, id] = bucket.starts[0]!;
    const bytes = bucket.files.get(key)!;
    bucket.files.set(key, 'other bytes');
    expect(await restart().purge(id)).toBe(false);
    expect(bucket.files.get(key)).toBe('other bytes');
    expect(bucket.calls).not.toContain('remove');
    bucket.files.set(key, bytes);
    expect(await restart().purge(id)).toBe(true);
    expect(bucket.calls.slice(-4)).toEqual(['listParts', 'read', 'remove', 'read']);
  });

  it('cannot change a committed record after another caller already confirmed it', async () => {
    const { bucket, restart } = setup();
    const delay = pause();
    bucket.before = async step => { if (step === 'putPart') await delay.hold(); };
    const paused = restart().submit(scope, entry, dec);
    await delay.entered;
    bucket.before = async () => {};
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    delay.resume();
    expect(await paused).toBe('pending');
    expect(bucket.calls.filter(step => step === 'complete')).toHaveLength(1);
    expect(bucket.starts).toHaveLength(1);
    expect(bucket.files.size).toBe(1);
    expect(JSON.parse([...bucket.files.values()][0]!).action).toBe('shoot');
  });

  it('rechecks revision after a successful write and before acknowledging the read', async () => {
    const { bucket, gate, restart } = setup();
    bucket.before = async step => { if (step === 'read') gate.revision = '2'; };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    expect(await restart().submit(scope, entry, jan)).toBe('closed');
    expect(await restart().submit({ ...other, currentRevision: '2' }, { ...retry, revision: '2' }, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(1);
    expect(bucket.files.size).toBe(1);
  });
});

describe('durability barriers', () => {
  it('registers the upload before dispatch and handles rollback at registration', async () => {
    const { bucket, store, restart } = setup();
    bucket.before = async step => { if (step === 'create') store.fail = true; };
    await expect(restart().submit(scope, entry, dec)).rejects.toThrow('not committed');
    expect(bucket.calls).toEqual(['create']);
    expect([...bucket.uploads.values()].every(item => !item.body)).toBe(true);
    store.fail = false;
    bucket.before = async step => {
      if (step === 'putPart') {
        const active = [...bucket.uploads.keys()].at(-1)!;
        if (!JSON.stringify([...store.rows]).includes(active)) throw new Error('not durable');
      }
    };
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    expect(bucket.starts[0]).toEqual(bucket.starts[1]);
    expect(bucket.files.size).toBe(1);
  });

  it('cannot acknowledge a delivery closed while awaiting its final durable commit', async () => {
    const { bucket, store, restart } = setup();
    const delay = pause();
    bucket.before = async step => { if (step === 'read') store.sync = delay.hold; };
    const request = restart().submit(scope, entry, dec);
    await delay.entered;
    restart().retire('profile', 'p');
    delay.resume();
    expect(await request).toBe('pending');
  });
});

it('uses the SQLite Durable Object runtime to settle, replay and purge one write', async () => {
  const bundle = await esbuild.build({
    entryPoints: ['test/monthly-sqlite-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const local = new Miniflare({
    modules: true, script: bundle.outputFiles[0]!.text,
    durableObjects: { LOGS: { className: 'MonthlyFixture', useSQLite: true } },
  });
  try {
    const result = await local.dispatchFetch('https://example.invalid/', { method: 'POST' });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      first: 'committed', replay: 'committed', purged: true, late: 'closed', starts: 1, files: 0, rows: 1,
    });
  } finally {
    await local.dispose();
  }
});

describe('durable monthly cleanup receipts', () => {
  it('confirms erasure after losing the final sync response, until the job acknowledges it', async () => {
    const { store, bucket, restart } = setup();
    await restart().submit(scope, entry, dec);
    const [id] = restart().retire('actor', 'a');
    store.sync = async () => {
      if (store.rows.size === 1) throw new Error('lost reply');
    };
    await expect(restart().purge(id!)).rejects.toThrow('lost reply');
    expect([...store.rows]).toEqual([['monthly:actor:a', true]]);
    expect(bucket.files.size).toBe(0);
    store.sync = async () => {};
    const calls = [...bucket.calls];
    expect(await restart().purge(id!)).toBe(true);
    expect(await restart().purge(id!)).toBe(true);
    expect(await restart().purge(crypto.randomUUID())).toBe(false);
    expect(bucket.calls).toEqual(calls);
    expect(store.receipts.size).toBe(1);
    expect([...store.receipts][0]).toMatch(/^[a-f0-9]{64}$/);
    await restart().acknowledgePurge(id!);
    await restart().acknowledgePurge(id!);
    expect(store.receipts.size).toBe(0);
    expect(await restart().purge(id!)).toBe(false);
  });

  it('does not issue a receipt if the closing transaction rolls back', async () => {
    const { store, bucket, restart } = setup();
    await restart().submit(scope, entry, jan);
    const [id] = restart().retire('profile', 'p');
    bucket.before = async step => { if (step === 'remove') store.fail = true; };
    await expect(restart().purge(id!)).rejects.toThrow('not committed');
    expect(store.receipts.size).toBe(0);
    store.fail = false;
    expect(restart().retire('profile', 'p')).toEqual([id]);
    expect(await restart().purge(id!)).toBe(true);
    expect(store.receipts.size).toBe(1);
  });
});

describe('W-21 finalized legacy logs', () => {
  const first = { path: 'log/202401/a.json', body: '{ "dedupe_key":"a/b", "received_at":"2024-01-02T00:00:00Z" }\n' };
  const tie = { path: 'log/202401/b.json', body: '{"profile":"alias","dedupe_key":"a/b","received_at":"2024-01-02T00:00:00.000Z"}' };
  const later = { path: 'log/202502/a.json', body: '{"profile":"alias","dedupe_key":"a/b","received_at":"2025-02-02T00:00:00Z"}' };
  const append = { path: 'log/202401/c.json', body: '{"dedupe_key":"","received_at":"2024-01-01T00:00:00Z"}' };
  const objects = [tie, later, append, first];
  const lookup = (name?: string) => name === undefined || name === 'alias' ? scope : undefined;
  function fixture() {
    const { store, bucket, gate } = setup();
    const legacy = new Bucket();
    for (const { path, body } of objects) legacy.files.set(path, body);
    const restart = () => new MonthlySettlement(store, bucket,
      s => gate.open && s.currentRevision === gate.revision, undefined, legacy);
    const sealed = { value: true };
    const adopt = (rows = objects, resolve = lookup) => restart().adoptLegacyLogs(rows, resolve, () => sealed.value);
    const records = () => store.list<{ id: string; key: string; index: string | null; log: unknown }>('monthly:record:');
    return { store, bucket, legacy, gate, sealed, adopt, restart, records };
  }

  it('retains every original and replays only the earliest receipt with the path tie-break across accounts', async () => {
    const { bucket, store, legacy, adopt, restart, records } = fixture();
    const retained = [...legacy.files];
    expect(await adopt()).toBe(true);
    expect(records()).toHaveLength(4);
    const [winner] = records().filter(row => row.index);
    expect(store.list('monthly:index:')).toEqual([winner!.id]);
    expect(winner!.log).toMatchObject({
      body: first.body, destination: first.path, receivedAt: '2024-01-02T00:00:00Z',
      actorGeneration: null, profileGeneration: 'p', revision: null,
    });
    const saved = [...store.rows];
    expect(await adopt([...objects].reverse())).toBe(true);
    expect([...store.rows]).toEqual(saved);
    legacy.files.delete(tie.path);
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    legacy.files.set(tie.path, tie.body);
    for (const body of [first.body + ' ', undefined]) {
      if (body !== undefined) legacy.files.set(first.path, body);
      else legacy.files.delete(first.path);
      expect(await restart().submit(scope, entry, dec)).toBe('pending');
    }
    legacy.files.set(first.path, first.body);
    legacy.before = async () => { throw new Error('lost read'); };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    legacy.before = async () => {};
    expect(await restart().submit(scope, entry, dec)).toBe('committed');
    expect([...legacy.files].sort()).toEqual(retained.sort());
    expect(legacy.calls.every(c => c === 'read')).toBe(true);
    expect(bucket.calls).toEqual([]);
    expect(await restart().submit({ ...scope, profileGeneration: 'fresh' }, entry, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(1);
  });

  it('keeps writes closed before settlement and across a missing object, rollback, and lost import reply', async () => {
    const { bucket, legacy, store, sealed, adopt, restart, records } = fixture();
    sealed.value = false;
    expect(await adopt([])).toBe(false);
    expect(await restart().submit(scope, entry, jan)).toBe('closed');
    expect(legacy.calls).toEqual([]);
    sealed.value = true;
    legacy.files.delete(first.path);
    expect(await adopt()).toBe(false);
    expect(await adopt([])).toBe(false);
    expect(await new MonthlySettlement(store, bucket, () => true).submit(scope, entry, jan)).toBe('closed');
    legacy.files.set(first.path, first.body);
    legacy.before = async () => { store.fail = true; };
    await expect(adopt()).rejects.toThrow('not committed');
    expect(records()).toEqual([]);
    expect(store.list('monthly:index:')).toEqual([]);
    store.fail = false;
    legacy.before = async () => {};
    store.sync = async () => { if (records().length) throw new Error('lost reply'); };
    await expect(adopt()).rejects.toThrow('lost reply');
    store.sync = async () => {};
    expect(await adopt()).toBe(true);
    expect(records()).toHaveLength(4);
    expect(await restart().submit(scope, entry, jan)).toBe('committed');
    expect(bucket.starts).toEqual([]);
  });

  it('allows a certified empty inventory and preserves the new reservation across its replay', async () => {
    const { bucket, adopt, restart } = fixture();
    expect(await adopt([])).toBe(true);
    expect(await restart().submit(scope, entry, dec)).toBe('committed');
    expect(await adopt([])).toBe(true);
    expect(await adopt()).toBe(false);
    expect(await restart().submit(other, retry, jan)).toBe('committed');
    expect(bucket.starts).toHaveLength(1);
  });

  it('rejects partial, remapped or changed inventories and never replaces a new-format reservation', async () => {
    const { store, legacy, adopt } = fixture();
    expect(await adopt()).toBe(true);
    const before = [...store.rows];
    legacy.calls.length = 0;
    expect(await adopt(objects.slice(1))).toBe(false);
    expect(await adopt(objects, () => ({ ...scope, profileGeneration: 'next' }))).toBe(false);
    const changed = { ...tie, body: tie.body + ' ' };
    legacy.files.set(changed.path, changed.body);
    expect(await adopt([changed, later, append, first])).toBe(false);
    expect([...store.rows]).toEqual(before);
    expect(legacy.calls).toEqual([]);
    const existing = fixture();
    const old = new MonthlySettlement(existing.store, existing.bucket, () => true);
    expect(await old.submit(scope, entry, dec)).toBe('committed');
    expect(await existing.adopt()).toBe(false);
    expect(existing.records()).toHaveLength(1);
  });

  it('rechecks settlement, mappings and admission during readback and before acknowledging a retry', async () => {
    for (const change of ['settlement', 'mapping', 'grant', 'revision']) {
      const { gate, legacy, sealed, adopt, records } = fixture();
      let destination = scope;
      legacy.before = async () => {
        if (change === 'settlement') sealed.value = false;
        if (change === 'mapping') destination = { ...scope, profileGeneration: 'different' };
        if (change === 'grant') gate.open = false;
        if (change === 'revision') gate.revision = '2';
      };
      expect(await adopt(objects, () => destination)).toBe(false);
      expect(legacy.calls).toEqual(['read']);
      expect(records()).toEqual([]);
    }
    const { gate, legacy, adopt, restart } = fixture();
    expect(await adopt()).toBe(true);
    legacy.before = async () => { gate.open = false; };
    expect(await restart().submit(scope, entry, dec)).toBe('pending');
    expect(await restart().submit(scope, entry, dec)).toBe('closed');
  });

  it('serializes matching scans, holds writes during import and closes a conflicting scan', async () => {
    const { legacy, adopt, restart, records } = fixture();
    const delay = pause();
    legacy.before = async () => delay.hold();
    const attempt = adopt();
    await delay.entered;
    legacy.before = async () => {};
    expect(await restart().submit(scope, entry, dec)).toBe('closed');
    expect(await adopt([later])).toBe(false);
    expect(await adopt([...objects].reverse())).toBe(true);
    delay.resume();
    expect(await attempt).toBe(true);
    expect(records()).toHaveLength(4);
    expect(await restart().submit(other, retry, jan)).toBe('committed');
  });

  it('keeps historical ratings unlinked and refuses a raw rating retry without a verified Shoot', async () => {
    const { legacy, store, bucket, adopt, records } = fixture();
    const body = JSON.stringify({ ...JSON.parse(first.body), action: 'rate', rating: 4 });
    legacy.files.set(first.path, body);
    expect(await adopt([{ ...first, body }])).toBe(true);
    const writer = new MonthlySettlement(store, bucket, () => true, () => undefined, legacy);
    const rate = { ...entry, payload: { ...entry.payload, action: 'rate', rating: 4 } };
    expect(await writer.submit(scope, rate, jan)).toBe('closed');
    expect(await writer.rateableShoots(scope)).toEqual([]);
    expect(records()[0]!.log).toMatchObject({ body, actorGeneration: null, destination: first.path });
    expect(bucket.calls).toEqual([]);
    expect(legacy.calls).toEqual(['read']);
  });

  it('cannot reintroduce an expired legacy record even if the same bytes are presented again', async () => {
    const { legacy, adopt, restart, records } = fixture();
    expect(await adopt([first, later])).toBe(true);
    const id = records().find(row => row.index)!.id;
    expect(await restart().purge(id, 'expiry')).toBe(true);
    await restart().acknowledgePurge(id);
    expect(legacy.files.has(first.path)).toBe(false);
    legacy.files.set(first.path, first.body);
    expect(await adopt([first, later])).toBe(false);
    expect(await adopt([later])).toBe(false);
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({ key: later.path, index: null });
    expect(legacy.files.get(later.path)).toBe(later.body);
  });
});
