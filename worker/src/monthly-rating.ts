import type { BoundLog } from './monthly-lineage';
import type { selectMonthlyLog } from './monthly-log';

type Scope = Parameters<typeof selectMonthlyLog>[0];
type Stored = { id: string; log: BoundLog };
type Observation = { rating: number; observed_obstruction?: string };
const obstructions = new Set(['clear', 'cloudy', 'sun-glint', 'thin cirrus', 'haze', 'other']);
const fields = new Set(['action', 'shoot_ref', 'dedupe_key', 'rating', 'observed_obstruction']);

export function observation(body: Record<string, unknown>): Observation | undefined {
  const { rating, observed_obstruction: obstruction } = body;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) return;
  if (obstruction === undefined) return { rating };
  if (typeof obstruction === 'string' && obstructions.has(obstruction)) return { rating, observed_obstruction: obstruction };
}

export function ratingInput(body: Record<string, unknown>) {
  const { action, shoot_ref, dedupe_key } = body;
  if (action !== 'rate' || Object.keys(body).some(key => !fields.has(key))
    || typeof shoot_ref !== 'string' || !/^[a-f0-9]{64}$/.test(shoot_ref)
    || typeof dedupe_key !== 'string' || !dedupe_key.trim() || dedupe_key.length > 200) return;
  const value = observation(body);
  if (value) return { shoot_ref, dedupe_key, value };
}

// The random canonical record ID stays in the authority. There is no durable
// per-reader mapping to clean up or accidentally reuse after a revision change.
async function opaque(parts: string[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

export const shootReference = (scope: Scope, id: string) =>
  opaque(['monthly:shoot', id, scope.actorGeneration, scope.profileGeneration, scope.currentRevision]);

export const ratingKey = async (id: string, original: string) =>
  'rate:' + await opaque(['monthly:rating', id, original]);

function target(log: BoundLog): {
  target_id: string; target_name: string; pass_time: string; score_at_time?: number;
} {
  const { target_id, target_name, pass_time, score_at_time } = JSON.parse(log.body);
  return { target_id, target_name, pass_time, score_at_time };
}

// The only accepted source is a committed, source-bound Shoot verified by the writer.
export function bindRating(proposal: BoundLog, shot: Stored): BoundLog | null {
  const { actorGeneration, lineage } = shot.log;
  if (lineage?.action !== 'shoot' || !actorGeneration || shot.log.profileGeneration !== proposal.profileGeneration) return null;
  const body = JSON.parse(proposal.body);
  const value = observation(body);
  if (!value || body.action !== 'rate') return null;
  return {
    ...proposal,
    body: JSON.stringify({
      action: 'rate', profile: body.profile, received_at: proposal.receivedAt, dedupe_key: body.dedupe_key,
      ...value, ...target(shot.log),
    }),
    lineage: { ...lineage, action: 'rate', shoot: { id: shot.id, actorGeneration } },
  };
}

// Join only records carrying an explicit link. Keep distinct Shoots even if
// they share every pass field. The caller supplies the full verified history.
export function joinRatings(rows: Stored[], references: ReadonlyMap<string, string>) {
  const latest = new Map<string, Stored>();
  for (const row of rows) {
    const lineage = row.log.lineage;
    if (lineage?.action !== 'rate') continue;
    const id = lineage.shoot.id;
    const old = latest.get(id);
    if (!old || Date.parse(row.log.receivedAt) > Date.parse(old.log.receivedAt)
      || (Date.parse(row.log.receivedAt) === Date.parse(old.log.receivedAt) && row.id > old.id)) {
      latest.set(id, row);
    }
  }
  return rows.flatMap(({ id, log }) => {
    const shoot_ref = references.get(id);
    if (!shoot_ref || log.lineage?.action !== 'shoot') return [];
    const linked = latest.get(id);
    const value = linked && observation(JSON.parse(linked.log.body));
    return [{ shoot_ref, received_at: log.receivedAt, ...target(log), ...value }];
  });
}
