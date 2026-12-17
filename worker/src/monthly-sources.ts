import type { MonthlyAccess } from './monthly-authority';
import { requiresSource, type MonthlySource, type SourceResolver } from './monthly-lineage';
import type { monthlyStore } from './monthly-settlement';

type Scope = Parameters<SourceResolver>[0];
type Store = ReturnType<typeof monthlyStore>;
type Profile = { generation: string; name: string; owner: string; revision: string; holds: string[] };
type Evidence =
  | { kind: 'published'; artifactSha256: string; rowIndex: number; rowSha256: string }
  | { kind: 'computed'; orbitSha256: string; targetInputsSha256: string };

export type VerifiedPass = {
  reference: string;
  actorGeneration: string;
  profileGeneration: string;
  revision: string;
  expiresAt: number;
  effective: {
    origin: 'catalog' | 'personal' | 'override';
    id: string; name: string; lat: number; lon: number;
    contributions: MonthlySource['contributions'];
  };
  pass: { targetId: string; passTime: string; score?: number };
  evidence: Evidence;
};

// Only the local publication guard or trusted computation can supply these values.
// It verifies the exact row or recomputes the pass with the effective inputs, and
// assigns a fresh opaque UUID per binding. Digests alone do not prove provenance.
type Producer = (scope: Scope, reference: string) => VerifiedPass | undefined;

const live = 'monthly:source:live:';
const closed = 'monthly:source:closed:';
const present = (value: string) => typeof value === 'string' && !!value.trim();
const opaque = (value: string) => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function validPassTime(value: string) {
  if (!present(value) || value.length > 200 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === value.slice(0, 19);
}

function evidenceOf(input: Evidence): Evidence | undefined {
  if (input?.kind === 'published') {
    const { kind, artifactSha256, rowIndex, rowSha256 } = input;
    if (digest(artifactSha256) && Number.isSafeInteger(rowIndex) && rowIndex >= 0 && digest(rowSha256)) {
      return { kind, artifactSha256, rowIndex, rowSha256 };
    }
  } else if (input?.kind === 'computed') {
    const { kind, orbitSha256, targetInputsSha256 } = input;
    if (digest(orbitSha256) && digest(targetInputsSha256)) return { kind, orbitSha256, targetInputsSha256 };
  }
}

// Persist only the fields needed to replay and erase this binding.
function snapshot(input: VerifiedPass | undefined): VerifiedPass | undefined {
  if (!input?.effective || !input.pass) return;
  const { reference, actorGeneration, profileGeneration, revision, expiresAt } = input;
  const { origin, id, name, lat, lon, contributions } = input.effective;
  const { targetId, passTime, score } = input.pass;
  const evidence = evidenceOf(input.evidence);
  if (!opaque(reference) || !present(actorGeneration) || !present(profileGeneration) || !present(revision)
    || !Number.isSafeInteger(expiresAt) || !evidence || !['catalog', 'personal', 'override'].includes(origin)
    || !present(id) || id.length > 200 || !present(name) || name.length > 200 || targetId !== id
    || !validPassTime(passTime)
    || !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180
    || (score !== undefined && !Number.isFinite(score)) || !Array.isArray(contributions)
    || (origin === 'catalog') !== (contributions.length === 0)) return;

  const links = [];
  const seen = new Set<string>();
  for (const link of contributions) {
    if (!link || !present(link.actorGeneration) || !present(link.version)) return;
    const key = JSON.stringify([link.actorGeneration, link.version]);
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ actorGeneration: link.actorGeneration, version: link.version });
  }
  return {
    reference, actorGeneration, profileGeneration, revision, expiresAt, evidence,
    effective: { origin, id, name, lat, lon, contributions: links }, pass: { targetId, passTime, score },
  };
}

function current(store: Store, proof: VerifiedPass, now: number) {
  const { profileGeneration, actorGeneration, expiresAt, revision } = proof;
  if (!Number.isSafeInteger(now)) throw new Error('invalid source clock');
  const profile = store.get<Profile | null>('monthly:authority:profile:' + profileGeneration);
  const retired = (id: string) => store.get('monthly:actor:' + id);
  if (!profile || profile.generation !== profileGeneration || profile.revision !== revision
    || store.get('monthly:profile:' + profileGeneration) || retired(profile.owner) || retired(actorGeneration)
    || proof.effective.contributions.some(c => retired(c.actorGeneration)) || now >= expiresAt) return;
  return profile;
}

function close(store: Store, reference: string) {
  if (!opaque(reference)) throw new Error('invalid source reference');
  store.put(closed + reference, true);
  store.delete(live + reference);
  if (store.get(live + reference) !== undefined || store.get(closed + reference) !== true) {
    throw new Error('incomplete source cleanup');
  }
}

// Include unused bindings before retirement changes the revision or removes the evidence.
export function sourceProfiles(store: Store, actor: string) {
  const affected = new Set<string>();
  for (const proof of store.list<VerifiedPass>(live)) {
    if (proof.actorGeneration === actor || proof.effective.contributions.some(c => c.actorGeneration === actor)) {
      affected.add(proof.profileGeneration);
    }
  }
  return affected;
}

export async function sweepSources(store: Store, now: number) {
  store.transactionSync(() => {
    for (const proof of store.list<VerifiedPass>(live)) {
      if (!current(store, proof, now)) close(store, proof.reference);
    }
  });
  await store.sync();
}

export function nextSourceExpiry(store: Store) {
  let next: number | undefined;
  for (const { expiresAt } of store.list<VerifiedPass>(live)) {
    if (next === undefined || expiresAt < next) next = expiresAt;
  }
  return next;
}

export class MonthlySources {
  constructor(
    private readonly store: Store,
    private readonly access: Pick<MonthlyAccess, 'active' | 'canWrite'>,
    private readonly producer: Producer,
    private readonly now = Date.now,
  ) {}

  private admitted(scope: Scope, proof: VerifiedPass) {
    const profile = current(this.store, proof, this.now());
    return !!profile && profile.name === scope.profile && profile.holds.length === 0
      && scope.currentRevision === profile.revision && scope.profileGeneration === profile.generation
      && scope.actorGeneration === proof.actorGeneration
      && this.access.active(profile.owner) === true && this.access.active(scope.actorGeneration) === true
      && proof.effective.contributions.every(c => this.access.active(c.actorGeneration) === true)
      && this.access.canWrite(scope.actorGeneration, scope.profileGeneration) === true;
  }

  async register(input: Scope, reference: string): Promise<string | undefined> {
    const scope = { ...input };
    const issued = this.store.transactionSync(() => {
      if (!opaque(reference) || this.store.get(closed + reference)) return false;
      const proof = snapshot(this.producer(scope, reference));
      if (!proof || proof.reference !== reference || !this.admitted(scope, proof)) return false;
      const prior = this.store.get<VerifiedPass>(live + reference);
      if (prior !== undefined) return JSON.stringify(prior) === JSON.stringify(proof);
      this.store.put(requiresSource(scope.profileGeneration), true);
      this.store.put(live + reference, proof);
      return true;
    });
    if (!issued) return;
    await this.store.sync();
    return this.resolveSource(scope, reference)?.reference;
  }

  readonly resolveSource: SourceResolver = (scope, reference) => {
    if (!opaque(reference) || this.store.get(closed + reference)) return;
    const proof = snapshot(this.store.get<VerifiedPass>(live + reference));
    if (!proof || proof.reference !== reference || !this.admitted(scope, proof)) return;
    const { id, name, lat, lon, origin, contributions } = proof.effective;
    const { passTime, score } = proof.pass;
    return {
      reference, profileGeneration: proof.profileGeneration, revision: proof.revision, kind: proof.evidence.kind,
      visibility: origin === 'catalog' ? 'public' : 'private', contributions,
      target: { id, name, lat, lon, passTime, score },
    };
  };

  async revoke(reference: string) {
    this.store.transactionSync(() => close(this.store, reference));
    await this.store.sync();
  }

  sweep() {
    return sweepSources(this.store, this.now());
  }
}
