import { targetR2, type MonthlyS3 } from '../src/monthly-r2';
import { monthlyStore } from '../src/monthly-settlement';
import { TargetSettlement } from '../src/target-settlement';

type Store = ReturnType<typeof monthlyStore>;

// Persist the simulated S3 service separately from the target records.
export function storage(store: Store, stage: string): MonthlyS3 {
  let starts = 0;
  return {
    async createMultipartUpload({ Key, Metadata }) {
      starts++;
      const rows = store.list<{ pair: { id: string } }>('targets:pending:');
      if (rows[0]?.pair.id !== Metadata.operation) throw new Error('untracked destination');
      const UploadId = crypto.randomUUID();
      store.put('upload:' + UploadId, { Key });
      return { ok: true, status: 200, Key, UploadId };
    },
    async uploadPart({ Key, UploadId, Body }) {
      const pending = store.list('targets:pending:');
      const upload = store.get<{ Key: string }>('upload:' + UploadId);
      if (upload?.Key !== Key || !JSON.stringify(pending).includes(UploadId)) throw new Error('untracked part');
      store.put('upload:' + UploadId, { Key, body: Array.from(Body) });
      return { ok: true, status: 200, ETag: '"one"' };
    },
    async completeMultipartUpload({ Key, UploadId, IfNoneMatch, MultipartUpload }) {
      const upload = store.get<{ Key: string; body: number[] }>('upload:' + UploadId);
      if (upload?.Key !== Key || IfNoneMatch !== '*' || MultipartUpload.Parts[0].ETag !== '"one"'
        || store.get('object:' + Key)) throw new Error('conflict');
      if (starts === 2 && stage === '/interrupted') throw new Error('unresolved');
      store.put('object:' + Key, stage === '/malformed' && starts === 2 ? [0xff] : upload.body);
      store.delete('upload:' + UploadId);
      throw new Error('completion reply lost');
    },
    async abortMultipartUpload({ UploadId }) {
      if (stage !== '/interrupted' && stage !== '/ambiguous') store.delete('upload:' + UploadId);
      throw new Error('abort reply lost');
    },
    async listParts(input) {
      if (store.get('upload:' + input.UploadId)) {
        if (stage === '/ambiguous') return { ...input, ok: false, status: 404, code: 'NoSuchKey' };
        return { ...input, ok: true, status: 200 };
      }
      return { ...input, ok: false, status: 404, code: 'NoSuchUpload' };
    },
    async getObject({ Key }) {
      const bytes = store.get<number[]>('object:' + Key);
      if (!bytes) return { Key, ok: false, status: 404, code: 'NoSuchKey' };
      return { Key, ok: true, status: 200, ContentLength: bytes.length, Body: new Uint8Array(bytes) };
    },
    async deleteObject({ Key }) {
      store.delete('object:' + Key);
      throw new Error('deletion reply lost');
    },
  };
}

export class TargetFixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request) {
    const stage = new URL(request.url).pathname;
    const store = monthlyStore(this.state.storage);
    const data = targetR2(storage(store, stage));
    const access = { admitted: () => true, approved: () => true };
    const writer = new TargetSettlement(store, data, access);
    const scope = { actorGeneration: 'a', profileGeneration: 'p', currentRevision: 'd1', profile: 'sample' };
    const stamp = '2026-12-15T03:00:00Z';
    const docs = (name: string) => ({
      targets: [{ id: 'personal:sample:a', name, lat: 2, lon: -1, priority: 2, createdAt: stamp }],
      removed: { ids: [name], updatedAt: stamp },
    });
    const proof = '11111111-1111-4111-8111-111111111111';
    const replace = () => writer.replace(scope, '"1"', docs('new'), '22222222-2222-4222-8222-222222222222');
    const settled = await writer.recover();
    let outcome: number | string | undefined;
    if (stage === '/seed') outcome = (await writer.seed(scope, docs('old'), proof)).status;
    if (stage === '/interrupted' || stage === '/replay' || stage === '/malformed') outcome = (await replace()).status;
    if (stage === '/lost') {
      const sync = store.sync;
      store.sync = async () => {
        await sync();
        if (store.get<{ revision: number }>('targets:current:p')?.revision === 2) throw new Error('reply lost');
      };
      outcome = await replace().then(result => result.status, () => 'lost');
    }
    const read = await writer.read(scope);
    if (read.status !== 200) throw new Error('unreadable');
    return Response.json({
      settled, outcome, objects: store.list('object:').length, uploads: store.list('upload:').length,
      rows: store.list('targets:').length, revision: read.revision, name: read.targets[0]!.name, hides: read.removed.ids,
    });
  }
}

export default {
  fetch(request: Request, env: { PROFILES: DurableObjectNamespace }) {
    return env.PROFILES.get(env.PROFILES.idFromName('sample')).fetch(request);
  },
};
