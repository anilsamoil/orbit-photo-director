import type { MonthlyLog } from './monthly-log';
import { MonthlySettlement, type MonthlyUploads, type monthlyStore } from './monthly-settlement';
import { isValidProfileName } from './shared';

type Store = ReturnType<typeof monthlyStore>;
type Scope = Parameters<MonthlySettlement['submit']>[0];
type Profile = {
  generation: string;
  owner: string;
  name: string;
  revision: string;
  holds: string[];
};
type Job = {
  actor: string;
  shared: string[];
  removing: string[];
  confirmed: string[];
};

// Synchronous decisions from the same authority, never a cached client assertion.
export interface MonthlyAccess {
  active(account: string): boolean;
  canWrite(actor: string, profileGeneration: string): boolean;
  targetsClean(profileGeneration: string, revision: string): boolean;
}

const profiles = 'monthly:authority:profile:';
const jobs = 'monthly:authority:job:';
const history = (generation: string, revision: string) =>
  JSON.stringify(['monthly:advance', generation, revision]);

// Internal to one realm. A settled job covers only these monthly records.
export class MonthlyAuthority {
  private readonly writer: MonthlySettlement;

  constructor(
    private readonly store: Store,
    uploads: MonthlyUploads,
    private readonly access: MonthlyAccess,
  ) {
    this.writer = new MonthlySettlement(store, uploads, (scope, origin) => {
      const profile = this.profile(scope.profileGeneration);
      return !!profile && profile.holds.length === 0 && profile.name === scope.profile
        && profile.revision === scope.currentRevision
        && [scope.actorGeneration, profile.owner, origin].every(id => access.active(id) === true)
        && access.canWrite(scope.actorGeneration, profile.generation) === true;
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
      this.store.put<Profile>(profiles + generation, { generation, owner, name, revision, holds: [] });
      return revision;
    });
  }

  revision(generation: string) { return this.profile(generation)?.revision; }

  supersededAt(generation: string, revision: string) {
    return this.store.get<number>(history(generation, revision));
  }

  submit(...args: Parameters<MonthlySettlement['submit']>) {
    return this.writer.submit(...args);
  }

  // Called with the authenticated deletion decision for the actor's own profile.
  async acceptDeletion(scope: Scope): Promise<boolean> {
    const { actorGeneration: actor, profileGeneration } = scope;
    const accepted = this.store.transactionSync(() => {
      const home = this.profile(profileGeneration);
      if (!home || home.owner !== actor || home.revision !== scope.currentRevision
        || home.name !== scope.profile || this.store.get(jobs + actor)) return false;

      const ids = new Set(this.writer.retire('actor', actor));
      const affected = new Set<string>();
      for (const id of ids) {
        const log = this.store.get<{ log: MonthlyLog }>('monthly:record:' + id)?.log;
        if (!log || log.actorGeneration !== actor || this.profile(log.profileGeneration) === undefined) {
          throw new Error('missing canonical provenance');
        }
        affected.add(log.profileGeneration);
      }

      const now = Date.now();
      const shared: string[] = [];
      for (const profile of this.store.list<Profile | null>(profiles)) {
        if (!profile) continue;
        const { generation, owner, revision } = profile;
        if (owner !== actor && !affected.has(generation)) continue;
        this.store.put(history(generation, revision), now);
        if (owner === actor) {
          for (const id of this.writer.retire('profile', generation)) ids.add(id);
          this.store.put(profiles + generation, null);
        } else {
          shared.push(generation);
          profile.revision = crypto.randomUUID();
          profile.holds.push(actor);
          this.store.put(profiles + generation, profile);
        }
      }
      this.store.put<Job>(jobs + actor, { actor, shared, removing: [...ids], confirmed: [] });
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
    await this.store.sync();
    if (!job || job === 'settled') return job === 'settled';
    for (const id of job.removing) {
      if (await this.writer.purge(id)) this.advance(id, 'removing');
    }
    const progress = this.job(actor);
    await this.store.sync();
    if (!progress || progress === 'settled') return progress === 'settled';
    for (const id of progress.confirmed) {
      await this.writer.acknowledgePurge(id);
      this.advance(id, 'confirmed');
    }

    const settled = this.store.transactionSync(() => {
      const current = this.job(actor);
      if (!current || current === 'settled') return current === 'settled';
      if (current.removing.length || current.confirmed.length) return false;
      const shared = current.shared.map(generation => this.profile(generation));
      for (const profile of shared) {
        if (profile === undefined) throw new Error('missing affected profile');
        if (profile && this.access.targetsClean(profile.generation, profile.revision) !== true) return false;
      }
      for (const profile of shared) {
        if (!profile) continue;
        profile.holds = profile.holds.filter(id => id !== actor);
        this.store.put(profiles + profile.generation, profile);
      }
      this.store.put(jobs + actor, 'settled');
      return true;
    });
    await this.store.sync();
    return settled;
  }
}
