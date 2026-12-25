import { MonthlyAuthority } from '../src/monthly-authority';
import { MonthlySources } from '../src/monthly-sources';
import { legacyLogR2, monthlyR2, type MonthlyS3 } from '../src/monthly-r2';
import { MonthlySettlement, monthlyStore } from '../src/monthly-settlement';

export class R2Fixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request) {
    const stage = new URL(request.url).pathname;
    const store = monthlyStore(this.state.storage);
    let starts = 0, parts = 0, completions = 0, reads = 0, deletes = 0;
    let id = '', pending: Uint8Array | undefined;
    let terminal = stage !== '/ambiguous';
    // Keep simulated object bytes across workerd restarts, separate from the writer's records.
    const objects = () => store.list('fixture:object:').length;
    const client: MonthlyS3 = {
      async createMultipartUpload({ Key, Metadata }) {
        id = Metadata.operation;
        starts++;
        return { ok: true, status: 200, Key, UploadId: 'upload' };
      },
      async uploadPart({ Key, UploadId, Body }) {
        const row = store.get<{ key: string; upload: string; phase: string }>('monthly:record:' + id);
        if (row?.key !== Key || row.upload !== UploadId || row.phase !== 'uploading') throw new Error('untracked');
        parts++;
        pending = Body;
        return { ok: true, status: 200, ETag: '"part"' };
      },
      async completeMultipartUpload({ Key, IfNoneMatch, MultipartUpload }) {
        if (IfNoneMatch !== '*' || !pending || objects() || MultipartUpload.Parts[0].ETag !== '"part"') {
          throw new Error('conflict');
        }
        completions++;
        store.put('fixture:object:' + Key, Array.from(pending));
        pending = undefined;
        throw new Error('completion reply lost');
      },
      async listParts(input) {
        return { ...input, ok: false, status: 404, code: terminal ? 'NoSuchUpload' : 'NoSuchKey' };
      },
      async abortMultipartUpload() { throw new Error('abort reply lost'); },
      async getObject({ Key }) {
        if (++reads === 1 && (stage === '/' || stage === '/submit')) throw new Error('confirmation lost');
        const bytes = store.get<number[]>('fixture:object:' + Key);
        if (!bytes) return { Key, ok: false, status: 404, code: 'NoSuchKey' };
        return { Key, ok: true, status: 200, Body: new Uint8Array(bytes), ContentLength: bytes.length };
      },
      async deleteObject({ Key }) {
        deletes++;
        store.delete('fixture:object:' + Key);
        throw new Error('deletion reply lost');
      },
    };
    if (stage.startsWith('/legacy-')) {
      const result = await legacyStage(stage, store, client);
      return Response.json({ ...result, starts, objects: objects(), reads, deletes });
    }
    if (stage !== '/') {
      const outcome = await recoveryStage(stage, store, client);
      const receipts = this.state.storage.sql.exec('SELECT * FROM monthly_closed').toArray().length;
      return Response.json({ ...outcome, starts, parts, completions, objects: objects(), reads, deletes, receipts });
    }
    const restart = () => new MonthlySettlement(monthlyStore(this.state.storage), monthlyR2(client), () => true);
    const scope = { profileGeneration: 'p', actorGeneration: 'a', profile: 'sample', currentRevision: '1' };
    const attempt = { source: 'device' as const, revision: '1', payload: { action: 'shoot', dedupe_key: 'Île 🛰' } };
    const when = new Date('2026-01-01T01:02:03Z');
    const first = await restart().submit(scope, attempt, when);
    const replay = await restart().submit(scope, { ...attempt, source: 'website' }, when);
    const [record] = restart().retire('actor', 'a');
    terminal = false;
    const held = await restart().purge(record!);
    const heldState = { held, reads, deletes, present: objects() > 0 };
    terminal = true;
    const purged = await restart().purge(record!);
    const receipt = await restart().purge(record!);
    await restart().acknowledgePurge(record!);
    const late = await restart().submit(scope, attempt, when);
    return Response.json({
      first, replay, heldState, purged, receipt, late, starts, parts, completions, reads, deletes,
      empty: !pending && !objects(), rows: store.list('monthly:record:').length, indexes: store.list('monthly:index:').length,
    });
  }
}

async function legacyStage(stage: string, store: ReturnType<typeof monthlyStore>, client: MonthlyS3) {
  const access = { active: () => true, canWrite: () => true, targetsClean: () => true, resolveSource: () => undefined };
  const writer = new MonthlyAuthority(store, monthlyR2(client), access, Date.now, legacyLogR2(client));
  const path = 'log/202401/sample-retry|1.json';
  const body = '{"profile":"old","received_at":"2024-01-01T00:00:00Z","dedupe_key":"retry|1","action":"shoot"}';
  if (stage === '/legacy-import') {
    store.put('fixture:object:' + path, Array.from(new TextEncoder().encode(body)));
    store.put('fixture:revision', writer.register('p', 'a', 'sample'));
  }
  const revision = store.get<string>('fixture:revision')!;
  const scope = { profileGeneration: 'p', actorGeneration: 'a', profile: 'sample', currentRevision: revision };
  const retry = { source: 'website' as const, revision, payload: { action: 'shoot', dedupe_key: 'retry|1' } };
  const records = () => store.list('monthly:record:').length;
  if (stage === '/legacy-delete') {
    const accepted = await writer.acceptDeletion(scope);
    const erased = await writer.resume('a');
    return { accepted, erased, records: records() };
  }
  const adopted = await writer.adoptLegacyLogs([{ path, body }], name => name === 'old' ? scope : undefined, () => true);
  const other = { ...scope, actorGeneration: 'b' };
  const result = await writer.submit(other, retry, new Date('2026-02-01T00:00:00Z'));
  return { adopted, result, records: records(), rateable: await writer.rateableShoots(other),
    reference: !!(await writer.shootReference(other, retry)) };
}

async function recoveryStage(stage: string, store: ReturnType<typeof monthlyStore>, client: MonthlyS3) {
  const now = () => Date.parse(stage === '/submit' ? '2026-01-31T23:59:59Z' : '2026-02-01T00:00:01Z');
  const access = { active: () => true, canWrite: () => true, targetsClean: () => true };
  const ref = '11111111-1111-4111-8111-111111111111';
  const sources = new MonthlySources(store, access, (scope, reference) => stage !== '/submit' ? undefined : {
    reference, actorGeneration: 'b', profileGeneration: 'pb', revision: scope.currentRevision,
    expiresAt: now() + 86_400_000,
    effective: { origin: 'override', id: 'private-id', name: 'private-Île', lat: 1, lon: 2,
      contributions: [{ actorGeneration: 'a', version: 'private-v1' }] },
    pass: { targetId: 'private-id', passTime: '2026-02-01T02:00:00Z' },
    evidence: { kind: 'computed', orbitSha256: '1'.repeat(64), targetInputsSha256: '2'.repeat(64) },
  }, now);
  const authority = new MonthlyAuthority(store, monthlyR2(client), { ...access, resolveSource: sources.resolveSource }, now);
  if (stage === '/submit') {
    authority.register('pa', 'a', 'sample');
    store.put('fixture:revision', authority.register('pb', 'b', 'sample'));
  }
  const revision = store.get<string>('fixture:revision')!;
  const b = { actorGeneration: 'b', profileGeneration: 'pb', profile: 'sample', currentRevision: revision };
  const action = {
    source: 'device' as const, revision,
    payload: { action: 'shoot', source_ref: ref, dedupe_key: 'private-key', target_name: 'unverified' },
  };
  if (stage === '/submit') {
    const issued = await sources.register(b, ref) === ref;
    return { issued, result: await authority.submit(b, action, new Date(now())) };
  }
  if (stage === '/replay') {
    const restored = !!sources.resolveSource(b, ref);
    // A contributed the target. Its website retry must preserve B's earlier device authorship.
    const a = { ...b, actorGeneration: 'a' };
    const result = await authority.submit(a, { ...action, source: 'website' }, new Date(now()));
    const target = (await authority.rateableShoots(b))?.[0]?.target_name;
    const accepted = await authority.acceptDeletion({
      actorGeneration: 'a', profileGeneration: 'pa', profile: 'sample', currentRevision: authority.revision('pa')!,
    });
    return { restored, result, target, accepted, advanced: authority.revision('pb') !== revision };
  }
  const { pending } = await authority.recover();
  const stale = await authority.submit(b, action, new Date(now()));
  const survivors = authority.survivors({ ...b, currentRevision: authority.revision('pb')! });
  const state = { pending, stale, sources: store.list('monthly:source:live:').length };
  if (stage === '/ambiguous') return { ...state, visible: survivors !== undefined };
  return {
    ...state, survivors, records: store.list('monthly:record:').length, indexes: store.list('monthly:index:').length,
    retained: JSON.stringify(store.list('monthly:')).includes('private-'),
  };
}

export default {
  fetch(request: Request, env: { LOGS: DurableObjectNamespace }) {
    return env.LOGS.get(env.LOGS.idFromName('r2-fixture')).fetch(request);
  },
};
