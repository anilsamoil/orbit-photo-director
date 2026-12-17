import type { MonthlyLog, selectMonthlyLog } from './monthly-log';

type Scope = Parameters<typeof selectMonthlyLog>[0];
type Contribution = Readonly<{ actorGeneration: string; version: string }>;

// The trusted resolver verifies the published row or computed inputs under this scope.
// Never construct a MonthlySource from the log request.
export type MonthlySource = Readonly<{
  reference: string;
  profileGeneration: string;
  revision: string;
  kind: 'published' | 'computed';
  visibility: 'private' | 'public';
  contributions: readonly Contribution[];
  target: Readonly<{ id: string; name: string; passTime: string; lat: number; lon: number; score?: number }>;
}>;

export type SourceResolver = (scope: Scope, reference: string) => MonthlySource | undefined;

type Action = 'shoot' | 'skip';
export type BoundLog = MonthlyLog & {
  lineage?: { reference: string; kind: MonthlySource['kind']; contributions: Contribution[] } & (
    | { action: Action }
    | { action: 'rate'; shoot: { id: string; actorGeneration: string } }
  );
};

export type Survivor = {
  id: string;
  actorGeneration: string;
  profileGeneration: string;
  receivedAt: string;
} & ({ action: Action } | { action: 'rate'; rating: number; observed_obstruction?: string });
export const survivorPrefix = 'monthly:survivor:';
export const requiresSource = (profile: string) => 'monthly:requires-source:' + profile;

function present(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

export function contributed(log: BoundLog, actor: string) {
  return log.lineage?.contributions.some(c => c.actorGeneration === actor) === true;
}

export function derivedFrom(log: BoundLog, actor: string) {
  return contributed(log, actor) || (log.lineage?.action === 'rate' && log.lineage.shoot.actorGeneration === actor);
}

export function bindSource(
  scope: Scope, log: MonthlyLog, resolve: SourceResolver, retired: (account: string) => boolean,
): BoundLog | null {
  const { action, source_ref: reference, dedupe_key } = JSON.parse(log.body);
  if ((action !== 'shoot' && action !== 'skip') || !present(reference)) return null;
  const source = resolve(scope, reference);
  if (!source || source.reference !== reference || source.profileGeneration !== scope.profileGeneration
    || source.revision !== scope.currentRevision || !['published', 'computed'].includes(source.kind)
    || !Array.isArray(source.contributions)) return null;
  const { contributions, target, kind } = source;
  if (source.visibility !== (contributions.length ? 'private' : 'public')) return null;

  const links: Contribution[] = [];
  const seen = new Set<string>();
  for (const item of contributions) {
    if (!item || !present(item.actorGeneration) || !present(item.version) || retired(item.actorGeneration)) return null;
    const key = JSON.stringify([item.actorGeneration, item.version]);
    if (seen.has(key)) return null;
    seen.add(key);
    links.push({ actorGeneration: item.actorGeneration, version: item.version });
  }
  if (!target || !present(target.id) || !present(target.name) || !present(target.passTime)
    || !Number.isFinite(Date.parse(target.passTime))
    || (target.score !== undefined && !Number.isFinite(target.score))
    || !Number.isFinite(target.lat) || Math.abs(target.lat) > 90
    || !Number.isFinite(target.lon) || Math.abs(target.lon) > 180) return null;
  const body = JSON.stringify({
    action, dedupe_key, profile: scope.profile, received_at: log.receivedAt,
    target_id: target.id, target_name: target.name, pass_time: target.passTime,
    score_at_time: target.score,
  });
  return { ...log, body, lineage: { reference, kind, action, contributions: links } };
}
