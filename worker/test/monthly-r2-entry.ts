import { monthlyR2, type MonthlyS3 } from '../src/monthly-r2';
import { MonthlySettlement, monthlyStore } from '../src/monthly-settlement';

export class R2Fixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch() {
    const store = monthlyStore(this.state.storage);
    let starts = 0, parts = 0, completions = 0, reads = 0, deletes = 0;
    let id = '', pending: Uint8Array | undefined, committed: Uint8Array | undefined;
    let terminal = true;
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
      async completeMultipartUpload({ IfNoneMatch, MultipartUpload }) {
        if (IfNoneMatch !== '*' || committed || MultipartUpload.Parts[0].ETag !== '"part"') throw new Error('conflict');
        completions++;
        committed = pending;
        pending = undefined;
        throw new Error('completion reply lost');
      },
      async listParts(input) {
        return { ...input, ok: false, status: 404, code: terminal ? 'NoSuchUpload' : 'NoSuchKey' };
      },
      async abortMultipartUpload() { throw new Error('abort reply lost'); },
      async getObject({ Key }) {
        if (++reads === 1) throw new Error('confirmation lost');
        if (!committed) return { Key, ok: false, status: 404, code: 'NoSuchKey' };
        return { Key, ok: true, status: 200, Body: committed, ContentLength: committed.length };
      },
      async deleteObject() {
        deletes++;
        committed = undefined;
        throw new Error('deletion reply lost');
      },
    };
    const restart = () => new MonthlySettlement(monthlyStore(this.state.storage), monthlyR2(client), () => true);
    const scope = { profileGeneration: 'p', actorGeneration: 'a', profile: 'sample', currentRevision: '1' };
    const attempt = { source: 'device' as const, revision: '1', payload: { action: 'shoot', dedupe_key: 'Île 🛰' } };
    const when = new Date('2026-01-01T01:02:03Z');
    const first = await restart().submit(scope, attempt, when);
    const replay = await restart().submit(scope, { ...attempt, source: 'website' }, when);
    const [record] = restart().retire('actor', 'a');
    terminal = false;
    const held = await restart().purge(record!);
    const heldState = { held, reads, deletes, present: !!committed };
    terminal = true;
    const purged = await restart().purge(record!);
    const receipt = await restart().purge(record!);
    await restart().acknowledgePurge(record!);
    const late = await restart().submit(scope, attempt, when);
    return Response.json({
      first, replay, heldState, purged, receipt, late, starts, parts, completions, reads, deletes,
      empty: !pending && !committed, rows: store.list('monthly:record:').length, indexes: store.list('monthly:index:').length,
    });
  }
}

export default {
  fetch(request: Request, env: { LOGS: DurableObjectNamespace }) {
    return env.LOGS.get(env.LOGS.idFromName('r2-fixture')).fetch(request);
  },
};
