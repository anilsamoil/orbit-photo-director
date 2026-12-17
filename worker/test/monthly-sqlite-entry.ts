import { MonthlySettlement, monthlyStore, type MonthlyUploads } from '../src/monthly-settlement';

export class Bucket implements MonthlyUploads {
  readonly files = new Map<string, string>();
  readonly uploads = new Map<string, { key: string; body?: string }>();
  readonly calls: string[] = [];
  readonly starts: [string, string][] = [];
  before = async (_step: string) => {};
  async create(key: string, id: string) {
    this.starts.push([key, id]);
    this.calls.push('create');
    await this.before('create');
    const upload = crypto.randomUUID();
    this.uploads.set(upload, { key });
    return upload;
  }
  async putPart(key: string, upload: string, body: string) {
    this.calls.push('putPart');
    await this.before('putPart');
    const item = this.uploads.get(upload);
    if (!item || item.key !== key) throw new Error('gone');
    item.body = body;
    return 'etag';
  }
  async complete(key: string, upload: string, etag: string, ifNoneMatch: '*') {
    this.calls.push('complete');
    await this.before('complete');
    const item = this.uploads.get(upload);
    if (!item?.body || item.key !== key || etag !== 'etag' || ifNoneMatch !== '*' || this.files.has(key)) {
      throw new Error('no completion');
    }
    this.uploads.delete(upload);
    this.files.set(key, item.body);
    await this.before('reply');
  }
  async read(key: string) {
    this.calls.push('read');
    const body = this.files.get(key) ?? null;
    await this.before('read');
    return body;
  }
  async listParts(key: string, upload: string) {
    this.calls.push('listParts');
    await this.before('listParts');
    return this.uploads.get(upload)?.key === key ? 'open' as const : 'NoSuchUpload' as const;
  }
  async abort(key: string, upload: string) {
    this.calls.push('abort');
    await this.before('abort');
    if (this.uploads.get(upload)?.key === key) this.uploads.delete(upload);
  }
  async remove(key: string) {
    this.calls.push('remove');
    await this.before('remove');
    this.files.delete(key);
  }
}

export class MonthlyFixture implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(): Promise<Response> {
    const bucket = new Bucket();
    const restart = () => new MonthlySettlement(monthlyStore(this.state.storage), bucket, () => true);
    const scope = { actorGeneration: 'a', profileGeneration: 'p', profile: 'sample', currentRevision: '1' };
    const write = { source: 'website' as const, revision: '1', payload: { action: 'shoot', dedupe_key: 'a/b' } };
    const first = await restart().submit(scope, write, new Date('2025-12-31T23:59:59Z'));
    const replay = await restart().submit({ ...scope, actorGeneration: 'b' }, { ...write, source: 'device' },
      new Date('2026-07-01T00:00:00Z'));
    const [id] = restart().retire('actor', 'a');
    const purged = await restart().purge(id!);
    if (!(await restart().purge(id!))) throw new Error('missing durable receipt');
    await restart().acknowledgePurge(id!);
    if (await restart().purge(id!)) throw new Error('unacknowledged receipt');
    const late = await restart().submit(scope, write, new Date('2026-08-01T00:00:00Z'));
    const { rows } = this.state.storage.sql.exec<{ rows: number }>('SELECT COUNT(*) AS rows FROM monthly_state').one();
    return Response.json({ first, replay, purged, late, starts: bucket.starts.length, files: bucket.files.size, rows });
  }
}

export default {
  fetch(request: Request, env: { LOGS: DurableObjectNamespace }) {
    return env.LOGS.get(env.LOGS.idFromName('sample')).fetch(request);
  },
};
