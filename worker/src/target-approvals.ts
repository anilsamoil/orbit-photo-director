import type { MonthlyUploads, monthlyStore } from './monthly-settlement';
import { TargetBootstrap, type BootstrapApproval } from './target-bootstrap';
import { TargetSettlement, type TargetAccess } from './target-settlement';

type Store = ReturnType<typeof monthlyStore>;
type Scope = Parameters<TargetAccess['admitted']>[0];
export type ReviewedImport = BootstrapApproval & { actorGeneration: string };
// Only the controlled source store can supply a reviewed version. The durable
// registry owns eligibility from issue until retirement in this realm.
export type ImportReview = (reference: string) => ReviewedImport | undefined;
type Link = { provenance: string; profileGeneration: string; accounts: string[] };

const live = 'target-import:live:';
const provenance = 'target-import:provenance:';
const withdrawn = 'target-import:withdrawn:';
const closed = 'target-import:closed:';
const links = 'target-import:link:';
const present = (value: string) => typeof value === 'string' && !!value.trim();
const opaque = (value: string) => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function snapshot(input?: ReviewedImport): ReviewedImport | undefined {
  if (!input) return;
  const { sourceApproval, sourceVersion, sourceSHA256, payloadSHA256, provenance, origin,
    profile, profileGeneration, actorGeneration, dataRevision, revision, contributors } = input;
  if (!opaque(sourceApproval) || !opaque(sourceVersion) || !opaque(provenance)
    || !digest(sourceSHA256) || !digest(payloadSHA256) || !present(actorGeneration)
    || !present(profileGeneration) || !present(profile) || !present(dataRevision)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision + 1) || revision < 1
    || !Array.isArray(contributors) || !contributors.length || !contributors.every(present)
    || new Set(contributors).size !== contributors.length) return;
  try {
    if (new URL(origin).origin !== origin || !origin.startsWith('https://')) return;
  } catch { return; }
  return { sourceApproval, sourceVersion, sourceSHA256, payloadSHA256, provenance, origin,
    profile, profileGeneration, actorGeneration, dataRevision, revision, contributors: [...contributors] };
}

function scopeOf({ actorGeneration, profileGeneration, profile, dataRevision }: ReviewedImport): Scope {
  return { actorGeneration, profileGeneration, profile, currentRevision: dataRevision };
}

function close(store: Store, proof: ReviewedImport) {
  store.put(closed + proof.sourceApproval, true);
  store.put(provenance + proof.provenance, null);
  store.delete(live + proof.sourceApproval);
  if (store.get(live + proof.sourceApproval) !== undefined || store.get(closed + proof.sourceApproval) !== true) {
    throw new Error('Incomplete approval retirement');
  }
}

// Within deletion acceptance, include pending approvals and older committed
// imports even when no log or active approval points at them any more.
export function retireContributor(store: Store, actor: string, affected: Set<string>) {
  for (const proof of store.list<ReviewedImport>(live)) {
    if (proof.actorGeneration !== actor && !proof.contributors.includes(actor)) continue;
    affected.add(proof.profileGeneration);
    if (proof.contributors.includes(actor)) store.put(withdrawn + proof.sourceVersion, true);
  }
  for (const link of store.list<Link>(links)) {
    if (!link.accounts.includes(actor)) continue;
    affected.add(link.profileGeneration);
    const accounts = link.accounts.filter(id => id !== actor);
    if (accounts.length) store.put(links + link.provenance, { ...link, accounts });
    else store.delete(links + link.provenance);
  }
}

export function closeProfileImports(store: Store, generation: string, deleting: boolean) {
  const removed = new Set<string>(), surviving = new Set<string>();
  for (const proof of store.list<ReviewedImport>(live)) {
    if (proof.profileGeneration !== generation) {
      surviving.add(proof.sourceVersion);
      continue;
    }
    close(store, proof);
    removed.add(proof.sourceVersion);
  }
  // Live records bind the version to exact bytes and contributors. When the
  // last one closes retain only an opaque marker so another import cannot rebind it.
  for (const version of removed) {
    if (!surviving.has(version)) store.put(withdrawn + version, true);
  }
  if (deleting) {
    for (const link of store.list<Link>(links)) {
      if (link.profileGeneration === generation) store.delete(links + link.provenance);
    }
  }
}

export class TargetApprovals {
  readonly bootstrap: TargetBootstrap;
  private readonly writer: TargetSettlement;

  constructor(
    private readonly store: Store,
    uploads: MonthlyUploads,
    private readonly review: ImportReview,
    private readonly admitted: (scope: Scope, contributors: readonly string[]) => boolean,
  ) {
    // No direct writer or seed entry point. Every replacement must also pass
    // the exact payload and origin checks in TargetBootstrap.
    this.writer = new TargetSettlement(store, uploads, {
      admitted: (scope, mode) => mode !== 'seed' && admitted(scope, []),
      approved: (scope, binding) => {
        const proof = this.byProvenance(binding.provenance);
        return !!proof && proof.actorGeneration === scope.actorGeneration && proof.profile === scope.profile
          && proof.profileGeneration === scope.profileGeneration && proof.dataRevision === scope.currentRevision
          && proof.revision === binding.baseRevision;
      },
      contributors: reference => this.byProvenance(reference)?.contributors,
      recordCommit: (scope, binding) => {
        const proof = this.byProvenance(binding.provenance);
        if (!proof) throw new Error('Missing committed source');
        const accounts = [...new Set([scope.actorGeneration, ...proof.contributors])];
        store.put<Link>(links + proof.provenance, {
          provenance: proof.provenance, profileGeneration: scope.profileGeneration, accounts,
        });
      },
    });
    this.bootstrap = new TargetBootstrap(this.writer, id => this.resolve(id));
  }

  private byProvenance(reference: string) {
    const id = this.store.get<string | null>(provenance + reference);
    const proof = id && this.resolve(id);
    return proof && proof.provenance === reference ? proof : undefined;
  }

  private eligible(proof: ReviewedImport) {
    return !this.store.get(withdrawn + proof.sourceVersion) && !this.store.get(closed + proof.sourceApproval)
      && this.admitted(scopeOf(proof), proof.contributors);
  }

  private resolve(reference: string) {
    const proof = snapshot(this.store.get<ReviewedImport>(live + reference));
    if (proof?.sourceApproval === reference && this.eligible(proof)) return proof;
  }

  async register(reference: string) {
    const issued = this.store.transactionSync(() => {
      if (!opaque(reference)) return false;
      const proof = snapshot(this.review(reference));
      if (!proof || proof.sourceApproval !== reference || !this.eligible(proof)) return false;
      if (!this.writer.matchesBase(scopeOf(proof), proof.revision)) return false;
      const prior = this.store.get<ReviewedImport>(live + reference);
      if (prior !== undefined) return JSON.stringify(prior) === JSON.stringify(proof);
      if (this.store.get(provenance + proof.provenance) !== undefined) return false;
      for (const other of this.store.list<ReviewedImport>(live)) {
        if (other.sourceVersion === proof.sourceVersion && (other.sourceSHA256 !== proof.sourceSHA256
          || JSON.stringify(other.contributors) !== JSON.stringify(proof.contributors))) return false;
      }
      this.store.put(provenance + proof.provenance, reference);
      this.store.put(live + reference, proof);
      return true;
    });
    if (!issued) return false;
    await this.store.sync();
    const current = this.resolve(reference);
    return !!current && this.writer.matchesBase(scopeOf(current), current.revision);
  }

  async retire(sourceVersion: string) {
    if (!opaque(sourceVersion)) throw new Error('Invalid source version');
    this.store.transactionSync(() => {
      this.store.put(withdrawn + sourceVersion, true);
      for (const proof of this.store.list<ReviewedImport>(live)) {
        if (proof.sourceVersion === sourceVersion) close(this.store, proof);
      }
    });
    await this.store.sync();
  }

  verifyRetained(generation: string, revision: string) {
    return this.writer.verifyRetained(generation, revision);
  }

  purgeDeleted(generations: ReadonlySet<string>) {
    for (const generation of generations) {
      if (this.store.get('monthly:profile:' + generation) !== true) throw new Error('Profile is not retired');
    }
    return this.writer.purgeDeleted(generations);
  }

  purgeShared(generations: ReadonlySet<string>, contributor: string) {
    if (this.store.get('monthly:actor:' + contributor) !== true) throw new Error('Contributor is not retired');
    return this.writer.purgeDeleted(generations, contributor);
  }

  recover() { return this.writer.recover(); }
}
