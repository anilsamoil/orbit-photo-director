import type { MonthlySettlement, MonthlyUploads, monthlyStore } from './monthly-settlement';
import { documents, sha256, type Binding, type Documents } from './target-documents';
import { isValidProfileName } from './shared';

type Store = Pick<ReturnType<typeof monthlyStore>, 'get' | 'put' | 'list' | 'delete' | 'transactionSync' | 'sync'>;
type Scope = Parameters<MonthlySettlement['submit']>[0];
type Part = { key: string; upload?: string };
type Pair = {
  id: string;
  partition: string;
  scope: Scope;
  revision: number;
  targets: Part;
  removed: Part;
  binding: Binding;
};
type Job = { pair: Pair; base: string | null; closing: boolean };
type Result = { status: 400 | 403 | 404 | 409 | 412 | 428 | 503 }
  | (Documents & { status: 200; revision: number; provenance: string });

// Synchronous decisions from the durable authority in this realm. It owns
// actor and destination admission, verified provenance and source eligibility.
// A seed additionally requires both settled legacy inputs or a new profile.
export interface TargetAccess {
  admitted(scope: Scope, mode: 'read' | 'seed' | 'replace'): boolean;
  approved(scope: Scope, binding: Binding): boolean;
  recordCommit?(scope: Scope, binding: Binding): void;
}

const current = 'targets:current:';
const pending = 'targets:pending:';
const retired = 'targets:retired:';
const opaque = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const failed = { status: 503 } as const;
const denied = { status: 403 } as const;

function identity({ actorGeneration, profileGeneration, profile, currentRevision }: Scope) {
  return Object.freeze({ actorGeneration, profileGeneration, profile, currentRevision });
}

function valid(scope: Scope) {
  return isValidProfileName(scope.profile) && [scope.profileGeneration, scope.actorGeneration, scope.currentRevision]
    .every(value => typeof value === 'string' && value.trim().length > 0);
}

function result(pair: Pair, docs: Documents): Result {
  return { status: 200, revision: pair.revision, provenance: pair.binding.provenance, ...docs };
}

// One instance per Durable Object lifetime. In-flight readers pin their
// immutable pair in that instance. Its replacement inherits no live readers.
export class TargetSettlement {
  private readonly readers = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly data: MonthlyUploads,
    private readonly access: TargetAccess,
  ) {}

  private pointer(scope: Scope) {
    return this.store.get<Pair>(current + scope.profileGeneration);
  }

  matchesBase(scope: Scope, revision: number) {
    const pair = this.pointer(scope);
    return !!pair && pair.scope.profile === scope.profile && pair.scope.currentRevision === scope.currentRevision
      && pair.revision === revision;
  }

  private async load(pair: Pair, allowed: () => boolean): Promise<Documents | undefined> {
    if (!allowed()) return;
    const targets = await this.data.read(pair.targets.key);
    if (targets === null || await sha256(targets) !== pair.binding.targetsSHA256 || !allowed()) return;
    const removed = await this.data.read(pair.removed.key);
    if (removed === null || await sha256(removed) !== pair.binding.removedSHA256 || !allowed()) return;
    const docs = { targets: JSON.parse(targets), removed: JSON.parse(removed) };
    if (documents(docs, pair.scope.profile)) return docs;
  }

  async read(input: Scope): Promise<Result> {
    const scope = identity(input);
    const allowed = () => this.access.admitted(scope, 'read') === true;
    if (!valid(scope) || !allowed()) return denied;
    const pair = this.pointer(scope);
    if (!pair) return { status: 404 };
    if (pair.scope.currentRevision !== scope.currentRevision || pair.scope.profile !== scope.profile) return denied;
    this.readers.set(pair.id, (this.readers.get(pair.id) ?? 0) + 1);
    let docs;
    try {
      docs = await this.load(pair, allowed).catch(() => undefined);
    } finally {
      const count = this.readers.get(pair.id)! - 1;
      if (count) this.readers.set(pair.id, count);
      else {
        this.readers.delete(pair.id);
        await this.prune(pair);
      }
    }
    if (!allowed()) return denied;
    return docs ? result(pair, docs) : failed;
  }

  seed(scope: Scope, value: unknown, provenance: string) {
    return this.write(identity(scope), 'seed', null, value, provenance);
  }

  // An import can narrow authority further with a live check of its source
  // approval. It cannot substitute that check for profile admission.
  replace(scope: Scope, ifMatch: string | null, value: unknown, provenance: string,
    sourceApproved?: TargetAccess['approved']) {
    return this.write(identity(scope), 'replace', ifMatch, value, provenance, sourceApproved);
  }

  private async write(scope: Scope, mode: Binding['mode'], ifMatch: string | null,
    value: unknown, provenance: string, sourceApproved?: TargetAccess['approved']): Promise<Result> {
    if (!valid(scope) || this.access.admitted(scope, mode) !== true) return denied;
    if (typeof provenance !== 'string' || !opaque.test(provenance)
      || !value || typeof value !== 'object' || Array.isArray(value)
      || !Object.keys(value).length || Object.keys(value).some(k => k !== 'targets' && k !== 'removed')) {
      return { status: 400 };
    }
    const profile = scope.profileGeneration;
    const base = this.pointer(scope);
    if (this.store.get(pending + profile)) return { status: 409 };
    let docs = structuredClone(value);
    if (mode === 'seed') {
      if (base) return { status: 409 };
    } else {
      if (!base) return { status: 404 };
      if (base.scope.currentRevision !== scope.currentRevision || base.scope.profile !== scope.profile) return denied;
      if (ifMatch == null) return { status: 428 };
      if (typeof ifMatch !== 'string' || ifMatch.replace(/^[ \t]+|[ \t]+$/g, '') !== '"' + base.revision + '"') return { status: 412 };
      const pinned = await this.read(scope);
      if (pinned.status !== 200) return pinned;
      docs = { targets: pinned.targets, removed: pinned.removed, ...docs };
    }
    if (!documents(docs, scope.profile)) return { status: 400 };
    if (base && !Number.isSafeInteger(base.revision + 1)) return failed;
    const targets = JSON.stringify(docs.targets), removed = JSON.stringify(docs.removed);
    const binding: Binding = Object.freeze({
      mode, baseRevision: base?.revision ?? 0, baseProvenance: base?.binding.provenance ?? null,
      provenance, targetsSHA256: await sha256(targets), removedSHA256: await sha256(removed),
    });
    const id = crypto.randomUUID(), partition = base?.partition ?? crypto.randomUUID();
    const path = 'profiles/' + partition + '/' + id + '/';
    const pair: Pair = {
      id, scope, partition, binding, revision: binding.baseRevision + 1,
      targets: { key: path + 'targets.json' }, removed: { key: path + 'removed-curated.json' },
    };
    const job: Job = { pair, base: base?.id ?? null, closing: false };
    const allowed = () => this.access.admitted(scope, mode) === true
      && this.access.approved(scope, binding) === true
      && (sourceApproved === undefined || sourceApproved(scope, binding) === true);
    const slot = pending + profile;
    const error = this.store.transactionSync(() => {
      if (this.store.get(slot)) return 409;
      const live = this.pointer(scope);
      if ((live?.id ?? null) !== job.base || (live?.revision ?? 0) !== binding.baseRevision) {
        return mode === 'seed' ? 409 : 412;
      }
      if (!allowed()) return 403;
      this.store.put(slot, job);
    });
    if (error) return { status: error };

    const active = () => {
      const held = this.store.get<Job>(slot);
      return held?.pair.id === id && !held.closing && (this.pointer(scope)?.id ?? null) === job.base && allowed();
    };
    try {
      await this.store.sync();
      if (await this.stage(job, pair.targets, targets, active)
        && await this.stage(job, pair.removed, removed, active)
        && await this.load(pair, active)) {
        this.store.transactionSync(() => {
          if (!active()) return;
          if (base) this.store.put(retired + base.id, base);
          // The pointer is also the durable committed outcome of this operation.
          this.access.recordCommit?.(scope, binding);
          this.store.put(current + profile, pair);
          this.store.delete(slot);
        });
      }
    } catch {
      // A failed or interrupted transaction may leave either pointer current.
    }
    await this.store.sync();
    if (this.pointer(scope)?.id !== id) {
      await this.close(job);
      return failed;
    }
    if (base) await this.prune(base);
    if (!allowed()) return denied;
    return this.pointer(scope)?.id === id ? result(pair, docs) : failed;
  }

  private async stage(job: Job, part: Part, body: string, active: () => boolean) {
    if (!active()) return false;
    const { key } = part;
    const upload = await this.data.create(key, job.pair.id);
    if (!upload) return false;
    const saved = this.store.transactionSync(() => {
      if (!active()) return false;
      part.upload = upload;
      this.store.put(pending + job.pair.scope.profileGeneration, job);
      return true;
    });
    if (!saved) {
      await this.data.abort(key, upload).catch(() => {});
      return false;
    }
    await this.store.sync();
    if (!active()) return false;
    const etag = await this.data.putPart(key, upload, body);
    if (!etag || !active()) return false;
    await this.data.complete(key, upload, etag, '*').catch(() => {});
    return active() && await this.data.listParts(key, upload) === 'NoSuchUpload';
  }

  private async purge(pair: Pair) {
    const parts = [pair.targets, pair.removed];
    for (const { key, upload } of parts) {
      if (!upload) continue;
      const terminal = async () => await this.data.listParts(key, upload) === 'NoSuchUpload';
      if (await terminal()) continue;
      await this.data.abort(key, upload).catch(() => {});
      if (!await terminal()) return false;
    }
    for (const { key } of parts) {
      // A failed write may have left undecodable bytes. Verify absence after deletion.
      await this.data.remove(key).catch(() => {});
      if (await this.data.read(key) !== null) return false;
    }
    return true;
  }

  private async close(job: Job) {
    const slot = pending + job.pair.scope.profileGeneration;
    const saved = this.store.transactionSync(() => {
      const held = this.store.get<Job>(slot);
      if (!held || held.pair.id !== job.pair.id || this.pointer(job.pair.scope)?.id === held.pair.id) return;
      this.store.put(slot, { ...held, closing: true });
      return held;
    });
    if (!saved) return;
    await this.store.sync();
    if (!await this.purge(saved.pair).catch(() => false)) return;
    this.store.transactionSync(() => {
      if (this.store.get<Job>(slot)?.pair.id === saved.pair.id) this.store.delete(slot);
    });
    await this.store.sync();
  }

  private async prune(pair: Pair) {
    const key = retired + pair.id;
    if (this.readers.has(pair.id) || !this.store.get(key)) return;
    if (await this.purge(pair).catch(() => false)) this.store.delete(key);
  }

  // Run on startup before accepting writes. A durable pending operation never
  // resumes payload dispatch. Keep the slot until both destinations are clear.
  async recover() {
    for (const job of this.store.list<Job>(pending)) await this.close(job);
    for (const pair of this.store.list<Pair>(retired)) await this.prune(pair);
    await this.store.sync();
    return !this.store.list(pending).length && !this.store.list(retired).length;
  }
}
