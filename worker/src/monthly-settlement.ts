import { bindRating, joinRatings, observation, ratingInput, ratingKey, shootReference } from './monthly-rating';
import { indexLegacyLogs, reservationIdentity, selectMonthlyLog, type LegacyObject, type MonthlyLog } from './monthly-log';
import {
  bindSource, derivedFrom, requiresSource, survivorPrefix, type BoundLog, type SourceResolver, type Survivor,
} from './monthly-lineage';

type Scope = Parameters<typeof selectMonthlyLog>[0];
type Attempt = Parameters<typeof selectMonthlyLog>[1];
type Storage = ReturnType<typeof monthlyStore>;
type Admission = (scope: Scope, originalActor: string) => boolean;
type Result = 'committed' | 'pending' | 'closed';
type Coordinator = 'standalone' | 'authority';
type Receipt = Coordinator | 'retirement';
type PurgeIntent = Coordinator | 'expiry' | 'linked';
type LegacyState = { waiting: true } | { pending: string } | { adopted: number };
const legacyKey = 'monthly:legacy';
type RecordState = {
  legacy?: true;
  id: string;
  key: string;
  index: string | null;
  log: BoundLog;
  observedCommit?: boolean;
  expiredByRetention?: boolean;
  retirement?: Partial<Record<Coordinator, true>>;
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

async function closureDigest(id: string, receipt: Receipt) {
  const key = JSON.stringify([receipt, id]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const prefix = 'monthly:record:';
const fence = (kind: 'actor' | 'profile', generation: string) => 'monthly:' + kind + ':' + generation;

async function digest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

async function lookupKey(identity: string | null) {
  return identity === null ? null : 'monthly:index:' + await digest(identity);
}

// Use one durable store per realm. Admission reads current local authority synchronously.
export class MonthlySettlement {
  constructor(
    private readonly store: Storage,
    private readonly data: MonthlyUploads,
    private readonly admitted: Admission,
    private readonly resolveSource?: SourceResolver,
    private readonly legacy?: Pick<MonthlyUploads, 'read' | 'remove'>,
  ) {}

  private allowed(scope: Scope, owner: string | null) {
    const kv = this.store;
    if (!this.resolveSource && kv.get(requiresSource(scope.profileGeneration))) return false;
    return !!owner && !kv.get(fence('actor', scope.actorGeneration)) && !kv.get(fence('actor', owner))
      && !kv.get(fence('profile', scope.profileGeneration)) && this.admitted(scope, owner) === true;
  }

  ready() {
    const state = this.store.get<LegacyState>(legacyKey);
    return state ? !!this.legacy && 'adopted' in state : !this.legacy;
  }

  async adoptLegacyLogs(
    objects: Iterable<LegacyObject>,
    resolve: (storedProfile: string | undefined) => Scope | undefined,
    settled: () => boolean,
  ): Promise<boolean> {
    const kv = this.store;
    if (!this.legacy) return false;
    const entered = kv.transactionSync(() => {
      if (kv.get(legacyKey)) return true;
      if (kv.list(prefix).length || kv.list('monthly:index:').length) return false;
      kv.put<LegacyState>(legacyKey, { waiting: true });
      return true;
    });
    if (!entered) return false;

    const aliases = new Map<string | undefined, Scope>();
    let scan;
    try {
      if (settled() !== true) return false;
      scan = indexLegacyLogs(objects, name => {
        const scope = resolve(name);
        if (!scope || !scope.currentRevision.trim() || !scope.actorGeneration.trim()) return;
        const pinned = aliases.get(name);
        if (pinned && pinned.profileGeneration !== scope.profileGeneration) return;
        aliases.set(name, { ...scope });
        return scope.profileGeneration;
      });
    } finally {
      await kv.sync();
    }
    const { records, reservations } = scan;
    const admitted = () => {
      if (settled() !== true) return false;
      for (const [name, scope] of aliases) {
        const live = resolve(name);
        if (!live || live.profileGeneration !== scope.profileGeneration || live.profile !== scope.profile
          || live.currentRevision !== scope.currentRevision || live.actorGeneration !== scope.actorGeneration
          || !this.allowed(scope, scope.actorGeneration)) return false;
      }
      return true;
    };

    const ordered = [...records].sort((a, b) => a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0);
    const pending = await digest(JSON.stringify(ordered));
    const plan = await Promise.all(ordered.map(async log => {
      const winner = log.identity && reservations.get(log.identity) === log;
      return { log, index: winner ? await lookupKey(log.identity) : null };
    }));
    const retained = () => {
      const state = kv.get<LegacyState>(legacyKey);
      if (!state || !('adopted' in state) || state.adopted !== plan.length || !admitted()) return false;
      const saved = new Map(kv.list<RecordState>(prefix).filter(row => row.legacy).map(row => [row.key, row]));
      return saved.size === plan.length && plan.every(({ log, index }) => {
        const row = saved.get(log.destination);
        return row?.phase === 'committed' && row.index === index && (!index || kv.get(index) === row.id)
          && JSON.stringify(row.log) === JSON.stringify(log);
      });
    };
    const begin = kv.transactionSync(() => {
      if (!admitted()) return false;
      const state = kv.get<LegacyState>(legacyKey);
      if (!state) return false;
      if ('adopted' in state) return retained();
      if ('pending' in state) return state.pending === pending;
      kv.put<LegacyState>(legacyKey, { pending });
      return true;
    });
    if (!begin) return false;
    await kv.sync();
    for (const { log } of plan) {
      if (!admitted() || await this.legacy.read(log.destination).catch(() => undefined) !== log.body) return false;
    }
    const committed = kv.transactionSync(() => {
      const state = kv.get<LegacyState>(legacyKey);
      if (!state || !('pending' in state)) return retained();
      if (state.pending !== pending || !admitted()) return false;
      for (const { log, index } of plan) {
        const id = crypto.randomUUID();
        kv.put<RecordState>(prefix + id, {
          id, key: log.destination, index, log, legacy: true, phase: 'committed', upload: null,
        });
        if (index) kv.put(index, id);
      }
      kv.put<LegacyState>(legacyKey, { adopted: plan.length });
      return true;
    });
    if (!committed) return false;
    await kv.sync();
    return retained();
  }

  private sourceRetired(log: BoundLog) {
    const retired = (actor: string) => !!this.store.get(fence('actor', actor));
    return log.lineage?.contributions.some(c => retired(c.actorGeneration)) === true
      || (log.lineage?.action === 'rate' && retired(log.lineage.shoot.actorGeneration));
  }

  private current(scope: Scope, row: RecordState): boolean {
    const saved = this.store.get<RecordState>(prefix + row.id);
    if (!saved || saved.phase === 'closing' || saved.upload !== row.upload || saved.id !== row.id
      || saved.key !== row.key || saved.log.profileGeneration !== scope.profileGeneration
      || saved.log.body !== row.log.body || saved.log.actorGeneration !== row.log.actorGeneration
      || (row.phase === 'committed' && saved.phase !== 'committed')
      || this.sourceRetired(saved.log) || saved.legacy !== row.legacy) return false;
    if (saved.legacy) {
      return !!this.legacy && saved.phase === 'committed' && !saved.log.lineage
        && saved.log.actorGeneration === null && this.allowed(scope, scope.actorGeneration);
    }
    if (!this.allowed(scope, saved.log.actorGeneration)) return false;
    if (saved.log.lineage?.action !== 'rate') return true;
    const { id, actorGeneration } = saved.log.lineage.shoot;
    const shot = this.store.get<RecordState>(prefix + id);
    return !!shot && shot.id === id && shot.log.actorGeneration === actorGeneration && this.rateable(scope, shot);
  }

  private rateable(scope: Scope, row: RecordState) {
    return row.phase === 'committed' && row.log.lineage?.action === 'shoot'
      && row.log.profileGeneration === scope.profileGeneration && this.current(scope, row);
  }

  // Used after a keyed Shoot acknowledgement or verified replay. The original
  // reservation identifies the Shoot even after its publication is gone.
  async shootReference(input: Scope, attempt: Attempt) {
    if (!this.resolveSource || attempt.payload.action !== 'shoot') return;
    const scope = { ...input };
    const identity = reservationIdentity(scope, attempt);
    if (!identity || !this.allowed(scope, scope.actorGeneration)) return;
    const index = await lookupKey(identity);
    const id = index && this.store.get<string>(index);
    const shot = id && this.store.get<RecordState>(prefix + id);
    if (!shot || shot.id !== id || shot.log.identity !== identity || !this.rateable(scope, shot)) return;
    const reference = await shootReference(scope, shot.id);
    if (!this.rateable(scope, shot) || await this.data.read(shot.key).catch(() => undefined) !== shot.log.body) return;
    if (this.rateable(scope, shot)) return reference;
  }

  async rateableShoots(input: Scope) {
    const scope = { ...input };
    if (!this.resolveSource || !this.allowed(scope, scope.actorGeneration)) return;
    const verified: RecordState[] = [];
    const references = new Map<string, string>();
    for (const row of this.store.list<RecordState>(prefix)) {
      if (row.phase !== 'committed' || row.log.profileGeneration !== scope.profileGeneration
        || !row.log.lineage || row.log.lineage.action === 'skip' || !this.current(scope, row)) continue;
      const body = await this.data.read(row.key).catch(() => undefined);
      if (body === undefined) return;
      if (body !== row.log.body) continue;
      verified.push(row);
      if (row.log.lineage.action === 'shoot') references.set(row.id, await shootReference(scope, row.id));
    }
    if (!this.allowed(scope, scope.actorGeneration) || verified.some(row => !this.current(scope, row))) return;
    return joinRatings(verified, references);
  }

  private reserve(scope: Scope, log: MonthlyLog, index: string | null, shot?: RecordState) {
    const kv = this.store;
    return this.store.transactionSync(() => {
      if (!this.ready() || !this.allowed(scope, scope.actorGeneration)) return null;
      if (shot && !this.rateable(scope, shot)) return null;
      const prior = index && kv.get<string>(index);
      if (prior) {
        const winner = kv.get<RecordState>(prefix + prior);
        if (!winner || winner.id !== prior || winner.log.identity !== log.identity ||
          winner.log.profileGeneration !== scope.profileGeneration) throw new Error('invalid monthly index');
        const link = winner.log.lineage;
        if (this.resolveSource && !link && !winner.legacy) return null;
        if (link?.action === 'rate' ? link.shoot.id !== shot?.id : !!shot) return null;
        return this.current(scope, winner) ? winner : null;
      }
      const canonical = shot ? bindRating(log, shot) : this.resolveSource
        ? bindSource(scope, log, this.resolveSource, actor => !!kv.get(fence('actor', actor))) : log;
      if (!canonical) return null;
      if (this.resolveSource) kv.put(requiresSource(scope.profileGeneration), true);
      const row: RecordState = {
        id: crypto.randomUUID(), key: 'log/' + crypto.randomUUID(), index, log: canonical,
        phase: 'reserved', upload: null,
      };
      kv.put(prefix + row.id, row);
      if (index) kv.put(index, row.id);
      return row;
    });
  }

  async submit(input: Scope, attempt: Attempt, arrival: Date): Promise<Result> {
    const scope = { ...input };
    let shot: RecordState | undefined;
    let log: MonthlyLog;
    if (attempt.payload.action === 'rate') {
      const rating = ratingInput(attempt.payload);
      if (!this.resolveSource || !rating || attempt.appendToken !== undefined
        || !this.allowed(scope, scope.actorGeneration)) return 'closed';
      reservationIdentity(scope, attempt);
      const { source, revision } = attempt;
      const received = new Date(arrival);
      for (const row of this.store.list<RecordState>(prefix)) {
        if (this.rateable(scope, row) && await shootReference(scope, row.id) === rating.shoot_ref) {
          shot = row;
          break;
        }
      }
      if (!shot || !this.rateable(scope, shot)) return 'closed';
      const body = await this.data.read(shot.key).catch(() => undefined);
      if (body === undefined) return 'pending';
      if (body !== shot.log.body) return 'closed';
      const dedupe_key = await ratingKey(shot.id, rating.dedupe_key);
      log = selectMonthlyLog(scope, {
        source, revision, payload: { action: 'rate', dedupe_key, ...rating.value },
      }, received, new Map());
    } else {
      log = selectMonthlyLog(scope, attempt, arrival, new Map());
    }
    let row = this.reserve(scope, log, await lookupKey(log.identity), shot);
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
    const data = row.legacy ? this.legacy : this.data;
    if (!data) return 'pending';
    const body = await data.read(row.key).catch(() => undefined);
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

  retire(kind: 'actor' | 'profile', generation: string, coordinator: Coordinator = 'standalone'): string[] {
    return this.store.transactionSync(() => {
      this.store.put(fence(kind, generation), true);
      const affected: string[] = [];
      for (const row of this.store.list<RecordState>(prefix)) {
        const owner = kind === 'actor' ? row.log.actorGeneration : row.log.profileGeneration;
        if (owner !== generation && !(kind === 'actor' && derivedFrom(row.log, generation))) continue;
        row.retirement = { ...row.retirement, [coordinator]: true };
        this.store.put(prefix + row.id, row);
        affected.push(row.id);
      }
      return affected;
    });
  }

  // A direct retention caller and the authority acknowledge independently.
  async acknowledgePurge(id: string, coordinator: Coordinator = 'standalone'): Promise<void> {
    const [digest, retirement] = await Promise.all([
      closureDigest(id, coordinator),
      coordinator === 'standalone' ? closureDigest(id, 'retirement') : undefined,
    ]);
    this.store.transactionSync(() => {
      this.store.forgetClosure(retirement && this.store.closed(retirement) ? retirement : digest);
    });
    await this.store.sync();
  }

  // The projection and loss of the last original copy commit together.
  private project(row: RecordState, viaShoot: boolean) {
    const { actorGeneration, profileGeneration, lineage, receivedAt } = row.log;
    const kv = this.store;
    if (!row.observedCommit || !actorGeneration || !lineage || kv.get(fence('actor', actorGeneration))
      || kv.get(fence('profile', profileGeneration))
      || row.expiredByRetention || (!viaShoot && !this.sourceRetired(row.log))) return;
    const id = crypto.randomUUID();
    const base = { id, actorGeneration, profileGeneration, receivedAt };
    if (lineage.action === 'rate') {
      const value = observation(JSON.parse(row.log.body));
      if (!value) throw new Error('invalid committed rating');
      kv.put<Survivor>(survivorPrefix + id, { ...base, action: 'rate', ...value });
    } else {
      kv.put<Survivor>(survivorPrefix + id, { ...base, action: lineage.action });
    }
  }

  // Keep standalone retire followed by purge. An explicit expiry wins
  // even if a standalone retirement already selected the same record.
  purge(id: string, intent: Coordinator | 'expiry' = 'standalone') {
    return this.purgeRecord(id, intent);
  }

  private async purgeRecord(id: string, intent: PurgeIntent): Promise<boolean> {
    const kv = this.store;
    // Persist the caller's intent before yielding to a concurrent cleanup.
    const row = kv.transactionSync(() => {
      const saved = kv.get<RecordState>(prefix + id);
      if (saved) {
        if (intent === 'authority' && !saved.retirement?.authority) return;
        if (intent === 'expiry' || (intent === 'standalone' && !saved.retirement?.standalone)) {
          saved.expiredByRetention = true;
        }
        if (saved.phase === 'committed' && saved.log.lineage) saved.observedCommit = true;
        kv.put(prefix + id, { ...saved, phase: 'closing' });
      }
      return saved;
    });
    await kv.sync();
    // Preserve the standalone digest for direct expiry. A standalone
    // retirement that can leave a projection has its own receipt.
    const [expiry, authority, retirement] = await Promise.all([
      closureDigest(id, 'standalone'), closureDigest(id, 'authority'), closureDigest(id, 'retirement'),
    ]);
    if (!row) {
      if (intent === 'linked') return true;
      if (intent === 'authority') return kv.closed(authority);
      return kv.closed(expiry) || (intent === 'standalone' && kv.closed(retirement));
    }
    const { key, upload, index } = row;
    if (upload) {
      await this.data.abort(key, upload).catch(() => {});
      if (await this.data.listParts(key, upload).catch(() => undefined) !== 'NoSuchUpload') return false;
    }
    const data = row.legacy ? this.legacy : this.data;
    if (!data) return false;
    const existing = await data.read(key).catch(() => undefined);
    if (existing !== null) {
      if (existing !== row.log.body) return false;
      // A lost completion reply can leave the only proof of a commit in the object.
      if (row.log.lineage && !row.observedCommit) {
        this.store.transactionSync(() => {
          const saved = kv.get<RecordState>(prefix + id);
          if (saved) kv.put(prefix + id, { ...saved, observedCommit: true });
        });
        await this.store.sync();
      }
      await data.remove(key).catch(() => {});
    }
    if (await data.read(key).catch(() => undefined) !== null) return false;
    // A closing Shoot blocks new links. Keep it until every linked upload and
    // object is terminal, so a restart can rediscover all unfinished work.
    if (row.log.lineage?.action === 'shoot') {
      for (const rating of kv.list<RecordState>(prefix)) {
        const link = rating.log.lineage;
        if (link?.action === 'rate' && link.shoot.id === id && !await this.purgeRecord(rating.id, 'linked')) return false;
      }
    }
    this.store.transactionSync(() => {
      if (index && kv.get(index) === id) kv.delete(index);
      // A concurrent purge may already have completed and been acknowledged.
      const remaining = kv.get<RecordState>(prefix + id);
      if (!remaining) return;
      this.project(remaining, intent === 'linked');
      kv.delete(prefix + id);
      // Read both claims from the terminal transaction, including any cleanup
      // accepted while the object or its dependent ratings were in flight.
      if (remaining.expiredByRetention) kv.recordClosure(expiry);
      else if (remaining.retirement?.standalone) kv.recordClosure(retirement);
      if (remaining.retirement?.authority) kv.recordClosure(authority);
    });
    await this.store.sync();
    return !kv.get(prefix + id) && (!index || kv.get(index) !== id);
  }
}
