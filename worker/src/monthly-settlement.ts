import { selectMonthlyLog, type MonthlyLog } from './monthly-log';

type Scope = Parameters<typeof selectMonthlyLog>[0];
type Attempt = Parameters<typeof selectMonthlyLog>[1];
type Storage = ReturnType<typeof monthlyStore>;
type Admission = (scope: Scope, originalActor: string) => boolean;
type Result = 'committed' | 'pending' | 'closed';
type RecordState = {
  id: string;
  key: string;
  index: string | null;
  log: MonthlyLog;
  upload: string | null;
  phase: 'reserved' | 'uploading' | 'committed' | 'closing';
};

export interface MonthlyUploads {
  create(key: string, operation: string): Promise<string>;
  putPart(key: string, upload: string, body: string): Promise<string>;
  complete(key: string, upload: string, etag: string, ifNoneMatch: '*'): Promise<void>;
  listParts(key: string, upload: string): Promise<'open' | 'NoSuchUpload'>;
  abort(key: string, upload: string): Promise<void>;
  read(key: string): Promise<string | null>;
  remove(key: string): Promise<void>;
}

// The pinned Worker runtime has SQL transactions but no synchronous storage.kv.
export function monthlyStore(db: Pick<DurableObjectStorage, 'sql' | 'transactionSync' | 'sync'>) {
  db.sql.exec('CREATE TABLE IF NOT EXISTS monthly_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  // No log contents, actor, profile, destination, or lookup key survives in a receipt.
  db.sql.exec('CREATE TABLE IF NOT EXISTS monthly_closed (digest TEXT PRIMARY KEY)');
  return {
    closed(digest: string) {
      return db.sql.exec('SELECT 1 FROM monthly_closed WHERE digest = ?', digest).toArray().length === 1;
    },
    recordClosure(digest: string) {
      db.sql.exec('INSERT OR IGNORE INTO monthly_closed (digest) VALUES (?)', digest);
    },
    forgetClosure(digest: string) {
      db.sql.exec('DELETE FROM monthly_closed WHERE digest = ?', digest);
    },
    transactionSync: <T>(run: () => T) => db.transactionSync(run),
    sync: () => db.sync(),
    get<T>(key: string): T | undefined {
      const [row] = db.sql.exec<{ value: string }>('SELECT value FROM monthly_state WHERE key = ?', key).toArray();
      return row ? JSON.parse(row.value) as T : undefined;
    },
    put<T>(key: string, value: T) {
      db.sql.exec('INSERT INTO monthly_state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key, JSON.stringify(value));
    },
    delete(key: string) {
      db.sql.exec('DELETE FROM monthly_state WHERE key = ?', key);
    },
    list<T>(prefix: string): T[] {
      const rows = db.sql.exec<{ value: string }>('SELECT value FROM monthly_state WHERE key GLOB ?', prefix + '*');
      return rows.toArray().map(row => JSON.parse(row.value) as T);
    },
  };
}

async function closureDigest(id: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const prefix = 'monthly:record:';
const fence = (kind: 'actor' | 'profile', generation: string) => 'monthly:' + kind + ':' + generation;

async function lookupKey(identity: string | null) {
  if (identity === null) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return 'monthly:index:' + btoa(String.fromCharCode(...new Uint8Array(hash)));
}

// Use one durable store per realm. Admission reads current local authority synchronously.
export class MonthlySettlement {
  constructor(
    private readonly store: Storage,
    private readonly data: MonthlyUploads,
    private readonly admitted: Admission,
  ) {}

  private allowed(scope: Scope, owner: string | null) {
    const kv = this.store;
    return !!owner && !kv.get(fence('actor', scope.actorGeneration)) && !kv.get(fence('actor', owner))
      && !kv.get(fence('profile', scope.profileGeneration)) && this.admitted(scope, owner) === true;
  }

  private current(scope: Scope, row: RecordState) {
    const saved = this.store.get<RecordState>(prefix + row.id);
    return !!saved && saved.phase !== 'closing' && saved.upload === row.upload &&
      saved.id === row.id && saved.key === row.key && saved.log.profileGeneration === scope.profileGeneration &&
      this.allowed(scope, saved.log.actorGeneration);
  }

  private reserve(scope: Scope, log: MonthlyLog, index: string | null) {
    const kv = this.store;
    return this.store.transactionSync(() => {
      if (!this.allowed(scope, scope.actorGeneration)) return null;
      const prior = index && kv.get<string>(index);
      if (prior) {
        const winner = kv.get<RecordState>(prefix + prior);
        if (!winner || winner.id !== prior || winner.log.identity !== log.identity ||
          winner.log.profileGeneration !== scope.profileGeneration) throw new Error('invalid monthly index');
        return this.current(scope, winner) ? winner : null;
      }
      const row: RecordState = {
        id: crypto.randomUUID(), key: 'log/' + crypto.randomUUID(), index, log,
        phase: 'reserved', upload: null,
      };
      kv.put(prefix + row.id, row);
      if (index) kv.put(index, row.id);
      return row;
    });
  }

  async submit(input: Scope, attempt: Attempt, arrival: Date): Promise<Result> {
    const scope = { ...input };
    const log = selectMonthlyLog(scope, attempt, arrival, new Map());
    let row = this.reserve(scope, log, await lookupKey(log.identity));
    if (!row) return 'closed';
    await this.store.sync();
    if (!this.current(scope, row)) return 'pending';
    if (row.phase === 'committed') return this.confirm(scope, row);

    if (!row.upload) {
      const upload = await this.data.create(row.key, row.id).catch(() => undefined);
      if (!upload) return 'pending';
      const saved = this.attach(scope, row, upload);
      if (!saved) {
        await this.data.abort(row.key, upload).catch(() => {});
        return 'pending';
      }
      row = saved;
      await this.store.sync();
    } else {
      const state = await this.data.listParts(row.key, row.upload).catch(() => undefined);
      if (state === 'NoSuchUpload') return this.confirm(scope, row, true);
      if (state !== 'open') return 'pending';
    }

    const { key, upload } = row;
    if (!upload || !this.current(scope, row)) return 'pending';
    const etag = await this.data.putPart(key, upload, row.log.body).catch(() => undefined);
    if (!etag || !this.current(scope, row)) return 'pending';
    await this.data.complete(key, upload, etag, '*').catch(() => {});
    return this.confirm(scope, row);
  }

  private attach(scope: Scope, row: RecordState, upload: string) {
    return this.store.transactionSync(() => {
      if (!this.current(scope, row)) return null;
      const saved: RecordState = { ...row, upload, phase: 'uploading' };
      this.store.put(prefix + row.id, saved);
      return saved;
    });
  }

  private async confirm(scope: Scope, row: RecordState, terminal = false): Promise<Result> {
    if (!this.current(scope, row)) return 'pending';
    const body = await this.data.read(row.key).catch(() => undefined);
    const result = this.store.transactionSync(() => {
      if (!this.current(scope, row)) return 'pending';
      if (body === row.log.body) {
        this.store.put(prefix + row.id, { ...row, phase: 'committed' });
        return 'committed';
      }
      if (terminal && body === null && this.store.get<RecordState>(prefix + row.id)?.phase === 'uploading') {
        this.store.put(prefix + row.id, { ...row, phase: 'reserved', upload: null });
      }
      return 'pending';
    });
    await this.store.sync();
    return result === 'committed' && this.current(scope, row) ? 'committed' : 'pending';
  }

  retire(kind: 'actor' | 'profile', generation: string): string[] {
    return this.store.transactionSync(() => {
      this.store.put(fence(kind, generation), true);
      const affected: string[] = [];
      for (const row of this.store.list<RecordState>(prefix)) {
        const owner = kind === 'actor' ? row.log.actorGeneration : row.log.profileGeneration;
        if (owner === generation) affected.push(row.id);
      }
      return affected;
    });
  }

  // Only the cleanup coordinator calls this, after durably recording job completion.
  async acknowledgePurge(id: string): Promise<void> {
    const digest = await closureDigest(id);
    this.store.transactionSync(() => this.store.forgetClosure(digest));
    await this.store.sync();
  }

  async purge(id: string): Promise<boolean> {
    const digest = await closureDigest(id);
    const kv = this.store;
    const row = this.store.transactionSync(() => {
      const saved = kv.get<RecordState>(prefix + id);
      if (saved) kv.put(prefix + id, { ...saved, phase: 'closing' });
      return saved;
    });
    await this.store.sync();
    if (!row) return kv.closed(digest);
    const { key, upload, index } = row;
    if (upload) {
      await this.data.abort(key, upload).catch(() => {});
      if (await this.data.listParts(key, upload).catch(() => undefined) !== 'NoSuchUpload') return false;
    }
    const existing = await this.data.read(key).catch(() => undefined);
    if (existing !== null) {
      if (existing !== row.log.body) return false;
      await this.data.remove(key).catch(() => {});
    }
    if (await this.data.read(key).catch(() => undefined) !== null) return false;
    this.store.transactionSync(() => {
      if (index && kv.get(index) === id) kv.delete(index);
      // A concurrent purge may already have completed and been acknowledged.
      if (!kv.get(prefix + id)) return;
      kv.delete(prefix + id);
      kv.recordClosure(digest);
    });
    await this.store.sync();
    return !kv.get(prefix + id) && (!index || kv.get(index) !== id);
  }
}
