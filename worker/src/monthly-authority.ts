import {
  derivedFrom, requiresSource, survivorPrefix, type BoundLog, type SourceResolver, type Survivor,
} from './monthly-lineage';
import { MonthlySettlement, type MonthlyUploads, type monthlyStore } from './monthly-settlement';
import { nextSourceExpiry, sourceProfiles, sweepSources } from './monthly-sources';
import {
  outstandingTargetProfiles, planTargetRenewal, retireTargetProfile, targetBeforeHold, targetPairsRemain,
} from './target-settlement';
import { isValidProfileName } from './shared';
import { closeProfileImports, retireContributor, TargetApprovals, type ImportReview } from './target-approvals';

type Store = ReturnType<typeof monthlyStore>;
type Scope = Parameters<MonthlySettlement['submit']>[0];
type Profile = {
  generation: string;
  owner: string;
  name: string;
  revision: string;
  holds: string[];
  beforeHold?: ReturnType<typeof targetBeforeHold>;
};
type Job = {
  actor: string;
  shared: string[];
  owned?: string[];
  removing: string[];
  confirmed: string[];
};

// Synchronous decisions from the same authority, never a cached client assertion.
export interface MonthlyAccess {
  active(account: string): boolean;
  canWrite(actor: string, profileGeneration: string): boolean;
  targetsClean(profileGeneration: string, revision: string): boolean;
  resolveSource?: SourceResolver;
}

const profiles = 'monthly:authority:profile:';
const jobs = 'monthly:authority:job:';
const history = (generation: string, revision: string) =>
  JSON.stringify(['monthly:advance', generation, revision]);

// Internal to one realm. A settled job covers only these monthly records.
export class MonthlyAuthority {
  private readonly writer: MonthlySettlement;
  private imports?: TargetApprovals;
  private readonly resolveSource?: SourceResolver;

  constructor(
    private readonly store: Store,
    uploads: MonthlyUploads,
    private readonly access: MonthlyAccess,
    private readonly now = Date.now,
    legacy?: Pick<MonthlyUploads, 'read' | 'remove'>,
  ) {
    this.resolveSource = access.resolveSource?.bind(access);
    this.writer = new MonthlySettlement(store, uploads, (scope, origin) => this.admitted(scope, origin),
      this.resolveSource, legacy);
  }

  private admitted(scope: Scope, origin: string) {
    const profile = this.profile(scope.profileGeneration);
    return !!profile && profile.holds.length === 0 && profile.name === scope.profile
      && profile.revision === scope.currentRevision
      && [scope.actorGeneration, profile.owner, origin].every(id => this.access.active(id) === true)
      && this.access.canWrite(scope.actorGeneration, profile.generation) === true;
  }

  // Keep one target writer and its reader pins for this realm's lifetime.
  targetImports(uploads: MonthlyUploads, review: ImportReview) {
    return this.imports ??= new TargetApprovals(this.store, uploads, review, (scope, contributors) => {
      const owner = this.profile(scope.profileGeneration)?.owner;
      return !!owner && !this.store.get('monthly:profile:' + scope.profileGeneration)
        && [owner, scope.actorGeneration, ...contributors].every(id =>
          !this.store.get('monthly:actor:' + id) && this.access.active(id) === true)
        && this.admitted(scope, scope.actorGeneration);
    });
  }

  private profile(generation: string) {
    return this.store.get<Profile | null>(profiles + generation);
  }

  register(generation: string, owner: string, name: string) {
    return this.store.transactionSync(() => {
      if (!generation.trim() || !owner.trim() || !isValidProfileName(name)
        || this.profile(generation) !== undefined || this.store.get(jobs + owner)
        || this.access.active(owner) !== true) throw new Error('invalid or retired profile');
      const revision = crypto.randomUUID();
      if (this.resolveSource) this.store.put(requiresSource(generation), true);
      this.store.put<Profile>(profiles + generation, { generation, owner, name, revision, holds: [] });
      return revision;
    });
  }

  revision(generation: string) { return this.profile(generation)?.revision; }

  supersededAt(generation: string, revision: string) {
    return this.store.get<number>(history(generation, revision));
  }

  adoptLegacyLogs(...args: Parameters<MonthlySettlement['adoptLegacyLogs']>) {
    return this.writer.adoptLegacyLogs(...args);
  }

  submit(...args: Parameters<MonthlySettlement['submit']>) {
    if (!this.resolveSource) {
      const { payload } = args[1];
      if ((payload.action !== undefined && typeof payload.action !== 'string')
        || Object.keys(payload).some(k => k !== 'action' && k !== 'dedupe_key')) {
        return Promise.resolve('closed' as const);
      }
    }
    return this.writer.submit(...args);
  }

  rateableShoots(scope: Scope) { return this.writer.rateableShoots(scope); }

  shootReference(...args: Parameters<MonthlySettlement['shootReference']>) {
    return this.writer.shootReference(...args);
  }

  survivors(scope: Scope) {
    if (this.job(scope.actorGeneration) || !this.admitted(scope, scope.actorGeneration)) return undefined;
    return this.store.list<Survivor>(survivorPrefix)
      .filter(row => row.profileGeneration === scope.profileGeneration)
      .map(row => {
        const { id, action, receivedAt } = row;
        return action === 'rate'
          ? { id, action, receivedAt, rating: row.rating, observed_obstruction: row.observed_obstruction }
          : { id, action, receivedAt };
      });
  }

  // Called with the authenticated deletion decision for the actor's own profile.
  async acceptDeletion(scope: Scope): Promise<boolean> {
    const { actorGeneration: actor, profileGeneration } = scope;
    const accepted = this.store.transactionSync(() => {
      if (!this.writer.ready()) return false;
      const home = this.profile(profileGeneration);
      if (!home || home.owner !== actor || home.revision !== scope.currentRevision
        || home.name !== scope.profile || this.store.get(jobs + actor)) return false;

      const ids = new Set(this.writer.retire('actor', actor, 'authority'));
      const affected = sourceProfiles(this.store, actor);
      retireContributor(this.store, actor, affected);
      for (const id of ids) {
        const log = this.store.get<{ log: BoundLog }>('monthly:record:' + id)?.log;
        if (!log || (log.actorGeneration !== actor && !derivedFrom(log, actor))
          || this.profile(log.profileGeneration) === undefined) {
          throw new Error('missing canonical provenance');
        }
        affected.add(log.profileGeneration);
      }

      for (const row of this.store.list<Survivor>(survivorPrefix)) {
        const profile = this.profile(row.profileGeneration);
        if (!profile) throw new Error('missing survivor profile');
        if (profile.owner !== actor && row.actorGeneration !== actor) continue;
        affected.add(row.profileGeneration);
        this.store.delete(survivorPrefix + row.id);
      }

      const now = this.now();
      const shared: string[] = [], owned: string[] = [];
      for (const generation of outstandingTargetProfiles(this.store, actor)) {
        if (this.profile(generation) === null) shared.push(generation);
        else affected.add(generation);
      }
      for (const profile of this.store.list<Profile | null>(profiles)) {
        if (!profile) continue;
        const { generation, owner, revision } = profile;
        if (owner !== actor && !affected.has(generation)) continue;
        closeProfileImports(this.store, generation, owner === actor);
        this.store.put(history(generation, revision), now);
        if (owner === actor) {
          owned.push(generation);
          retireTargetProfile(this.store, generation);
          for (const id of this.writer.retire('profile', generation, 'authority')) ids.add(id);
          this.store.delete(requiresSource(generation));
          this.store.put(profiles + generation, null);
        } else {
          shared.push(generation);
          if (!profile.holds.length) profile.beforeHold = targetBeforeHold(this.store, generation, revision);
          profile.revision = crypto.randomUUID();
          profile.holds.push(actor);
          this.store.put(profiles + generation, profile);
        }
      }
      this.store.put<Job>(jobs + actor, { actor, shared, owned, removing: [...ids], confirmed: [] });
      return true;
    });
    await this.store.sync();
    return accepted;
  }

  private activeJobs() {
    return this.store.list<Job | 'settled'>(jobs).filter(job => job !== 'settled');
  }

  pending() { return this.activeJobs().map(job => job.actor); }

  private job(actor: string) {
    return this.store.get<Job | 'settled'>(jobs + actor);
  }

  // One object can belong to both a contributor job and the profile owner's job.
  private advance(id: string, phase: 'removing' | 'confirmed') {
    this.store.transactionSync(() => {
      for (const job of this.activeJobs()) {
        if (!job[phase].includes(id)) continue;
        job[phase] = job[phase].filter(key => key !== id);
        if (phase === 'removing') job.confirmed.push(id);
        this.store.put(jobs + job.actor, job);
      }
    });
  }

  async resume(actor: string): Promise<boolean> {
    const job = this.job(actor);
    await sweepSources(this.store, this.now());
    if (!job || job === 'settled') return job === 'settled';
    return this.finish(job);
  }

  // Snapshot jobs first. A retirement during the sweep must await its own cleanup.
  async recover() {
    const jobs = this.activeJobs();
    await sweepSources(this.store, this.now());
    for (const job of jobs) await this.finish(job);
    return { pending: this.pending(), nextSourceExpiry: nextSourceExpiry(this.store) };
  }

  // A shared destination may lose its owner while a contributor job is open.
  private deletedProfiles(job: Job) {
    const deleted = new Set(job.owned);
    for (const generation of job.shared) {
      if (this.profile(generation) === null) deleted.add(generation);
    }
    return deleted;
  }

  private async finish(job: Job) {
    const { actor } = job;
    for (const id of job.removing) {
      if (await this.writer.purge(id, 'authority')) this.advance(id, 'removing');
    }
    const progress = this.job(actor);
    await this.store.sync();
    if (!progress || progress === 'settled') return progress === 'settled';
    for (const id of progress.confirmed) {
      await this.writer.acknowledgePurge(id, 'authority');
      this.advance(id, 'confirmed');
    }

    const deleted = this.deletedProfiles(progress);
    if (deleted.size) await this.imports?.purgeDeleted(deleted);
    const held = new Set(progress.shared.filter(generation => this.profile(generation)?.holds.includes(actor)));
    if (held.size) await this.imports?.purgeShared(held, actor);

    const verified = new Map<string, { revision: string; pointer: string }>();
    for (const generation of held) {
      const profile = this.profile(generation);
      if (!profile || profile.holds.length !== 1 || !profile.holds.includes(actor)
        || this.access.targetsClean(generation, profile.revision) !== true) continue;
      const proof = await this.imports?.verifyRetained(generation, profile.revision);
      if (proof) verified.set(generation, proof);
    }

    const settled = this.store.transactionSync(() => {
      const current = this.job(actor);
      if (!current || current === 'settled') return current === 'settled';
      if (current.removing.length || current.confirmed.length) return false;
      // Even before the target writer is attached on restart, unresolved
      // rows must block settlement for every job that depends on them.
      if (targetPairsRemain(this.store, this.deletedProfiles(current))) return false;
      // The shared cleanup hook cannot override unsettled uploads or retained rows.
      const outstanding = outstandingTargetProfiles(this.store, actor);
      const renewals: (() => void)[] = [];
      const shared = current.shared.map(generation => this.profile(generation));
      for (const profile of shared) {
        if (profile === undefined) throw new Error('missing affected profile');
        if (profile && outstanding.has(profile.generation)) return false;
        if (profile && this.access.targetsClean(profile.generation, profile.revision) !== true) return false;
        if (profile && profile.holds.length === 1) {
          const renew = planTargetRenewal(this.store, profile, verified.get(profile.generation));
          if (!renew) return false;
          renewals.push(renew);
        }
      }
      for (const renew of renewals) renew();
      for (const profile of shared) {
        if (!profile) continue;
        profile.holds = profile.holds.filter(id => id !== actor);
        if (!profile.holds.length) delete profile.beforeHold;
        this.store.put(profiles + profile.generation, profile);
      }
      this.store.put(jobs + actor, 'settled');
      return true;
    });
    await this.store.sync();
    return settled;
  }
}
