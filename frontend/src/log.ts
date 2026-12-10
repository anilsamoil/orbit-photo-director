/** Calibration log view. Lists Shoot/Skip events from the Worker, joins each
 *  with any subsequent Rate event on the same (target_id, pass_time), and
 *  surfaces unrated Shoots so the user can attach 1-5 + observed-obstruction.
 *
 *  The Worker only stores one event per dedupe_key; ratings are separate events
 *  with action="rate" linked back by target_id+pass_time.
 */

import { buildPayload, getToken, postCalib } from './calib';
import { hostKind } from './host/catalogue';
import { formatUtcLabel } from './countdown';
import type { CalibPayload } from './types';
import { getAccountProfile } from './profile-session';

export interface LogEntry {
  target_id: string;
  target_name?: string;
  pass_time: string;
  action: 'shoot' | 'skip' | 'rate';
  score_at_time?: number;
  score_provenance?: string;
  rating?: number;
  observed_obstruction?: string;
  received_at?: string;
}

const PERMITTED_PROVENANCE = new Set(['gibs', 'satcorps', 'gfs-forecast', 'open-meteo', 'goes']);

export function permittedScoreProvenance(value: string | undefined): boolean {
  if (!value?.startsWith('verified ')) return false;
  const fields = new Map<string, string>();
  for (const part of value.slice('verified '.length).split(' ')) {
    const splitAt = part.indexOf('=');
    if (splitAt <= 0) return false;
    fields.set(part.slice(0, splitAt), part.slice(splitAt + 1));
  }
  if ([...fields.keys()].sort().join() !== 'cloud,lightning') return false;
  const cloud = fields.get('cloud') ?? '';
  const lightning = fields.get('lightning') ?? '';
  if (cloud.includes('nict') || cloud.includes('eumetsat') || cloud.includes('himawari') || cloud.includes('blitzortung')) return false;
  if (lightning.includes('blitzortung') || lightning.includes('nict') || lightning.includes('eumetsat')) return false;
  const cloudOk = PERMITTED_PROVENANCE.has(cloud)
    || (cloud.startsWith('geo-ir-') && !cloud.endsWith('-nodata') && !cloud.endsWith('-no-coverage'));
  const lightningOk = lightning === 'none' || lightning === 'glm' || lightning === 'gfs-cape' || lightning === 'placeholder';
  return cloudOk && lightningOk;
}

function historicalScoreVisible(row: { score_at_time?: number; score_provenance?: string }): boolean {
  if (row.score_at_time === undefined) return false;
  if (hostKind() !== 'ios') return true;
  return permittedScoreProvenance(row.score_provenance);
}

function withoutUnverifiedScore<T extends { score_at_time?: number; score_provenance?: string }>(row: T): T {
  if (hostKind() !== 'ios' || permittedScoreProvenance(row.score_provenance)) return row;
  const next = { ...row };
  delete next.score_at_time;
  return next;
}

export interface MergedRow {
  target_id: string;
  target_name: string;
  pass_time: string;
  action: 'shoot' | 'skip';
  score_at_time?: number;
  score_provenance?: string;
  rating?: number;
  observed_obstruction?: string;
  received_at?: string;
}

const OBSTRUCTION_OPTIONS = [
  'clear',
  'cloudy',
  'sun-glint',
  'thin cirrus',
  'haze',
  'other',
] as const;

/** Fetch the recent log from the Worker. Returns [] if unauthenticated.
 *
 *  When `profileName` is provided, appends `&profile=<name>` so the Worker
 *  returns ONLY that profile's records. When omitted, the Worker falls back
 *  to its legacy-default filter (records tagged 'anil' OR missing a profile
 *  field) — preserves back-compat for callers that don't yet know about
 *  per-astronaut filtering. See `worker/src/index.ts` GET `/api/log`.
 *
 *  The name is URL-encoded defensively; the Worker re-validates shape and
 *  400s on garbage so the helper trusts the caller for shape validation.
 */
export async function fetchLog(
  baseUrl = '',
  limit = 100,
  profileName?: string,
): Promise<LogEntry[]> {
  const result = await fetchLogResult(baseUrl, limit, profileName);
  return result.ok ? result.entries : [];
}

export type LogLoadResult =
  | { ok: true; entries: LogEntry[] }
  | { ok: false; reason: 'authentication' | 'offline' | 'unavailable' };

/** The Log pane needs to distinguish an empty history from a failed read.
 * Badge callers retain fetchLog's quiet [] fallback. */
export async function fetchLogResult(
  baseUrl = '',
  limit = 100,
  profileName?: string,
): Promise<LogLoadResult> {
  const account = getAccountProfile();
  if (account?.isVerified === false) return { ok: false, reason: 'offline' };
  if (account && profileName && profileName !== account.name) return { ok: false, reason: 'unavailable' };
  profileName = account?.name ?? profileName;
  const token = account ? '' : getToken();
  const profileQuery = profileName
    ? `&profile=${encodeURIComponent(profileName)}`
    : '';
  try {
    const resp = await fetch(`${baseUrl}/api/log?limit=${limit}${profileQuery}`, {
      headers: token ? { 'x-calib-token': token } : {},
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-cache',
    });
    if (resp.type === 'opaqueredirect' || resp.redirected || resp.status === 401 || resp.status === 403
      || resp.status >= 300 && resp.status < 400) return { ok: false, reason: 'authentication' };
    if (!resp.ok) return { ok: false, reason: 'unavailable' };
    try {
      const body = (await resp.json()) as { entries?: LogEntry[] } | null;
      if (!Array.isArray(body?.entries) || !body.entries.every((entry) => entry
        && typeof entry.target_id === 'string' && typeof entry.pass_time === 'string'
        && ['shoot', 'skip', 'rate'].includes(entry.action))) return { ok: false, reason: 'unavailable' };
      return { ok: true, entries: body.entries.map((entry) => withoutUnverifiedScore(entry)) };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  } catch {
    return { ok: false, reason: 'offline' };
  }
}

function logTargetName(entry: LogEntry, names: ReadonlyMap<string, string>): string {
  if (entry.target_name) return entry.target_name;
  return names.get(entry.target_id) || entry.target_id;
}

export function mergeLogEntries(entries: LogEntry[], names: ReadonlyMap<string, string> = new Map()): MergedRow[] {
  const byKey = new Map<string, MergedRow>();
  for (const e of entries) {
    const key = `${e.target_id}|${e.pass_time}`;
    if (e.action === 'shoot' || e.action === 'skip') {
      // Don't overwrite an existing entry — keep the first (most recent)
      if (!byKey.has(key)) {
        byKey.set(key, {
          target_id: e.target_id,
          target_name: logTargetName(e, names),
          pass_time: e.pass_time,
          action: e.action,
          score_at_time: withoutUnverifiedScore(e).score_at_time,
          score_provenance: e.score_provenance,
          received_at: e.received_at,
        });
      }
    }
  }
  // Second pass: fold rate events into the matching shoot/skip rows.
  // "Latest rate wins" — tracked per (target, pass) by received_at so the
  // result is order-independent and a downgrade (5 → 2) sticks the same
  // way an upgrade (2 → 5) does.
  const latestRateTs = new Map<string, string>();
  for (const e of entries) {
    if (e.action !== 'rate') continue;
    if (typeof e.rating !== 'number') continue;
    const key = `${e.target_id}|${e.pass_time}`;
    const row = byKey.get(key);
    if (!row) continue;
    const newTs = e.received_at ?? '';
    const lastTs = latestRateTs.get(key) ?? '';
    if (newTs >= lastTs) {
      row.rating = e.rating;
      row.observed_obstruction = e.observed_obstruction;
      latestRateTs.set(key, newTs);
    }
  }
  // Order: most recent received_at desc
  return Array.from(byKey.values()).sort((a, b) => {
    const ar = a.received_at ?? '';
    const br = b.received_at ?? '';
    return br.localeCompare(ar);
  });
}

/** Render the calibration log into the given container. Returns the number of
 *  rows rendered. Call this on tab activate + after each rate submission.
 */
export function renderLog(
  listEl: HTMLElement,
  emptyEl: HTMLElement,
  statsEl: HTMLElement,
  rows: MergedRow[],
  onRate: (row: MergedRow) => void,
): number {
  listEl.replaceChildren();
  if (rows.length === 0) {
    emptyEl.hidden = false;
    statsEl.replaceChildren();
    return 0;
  }
  emptyEl.hidden = true;

  // Stats
  const shoots = rows.filter((r) => r.action === 'shoot').length;
  const rated = rows.filter((r) => r.rating !== undefined).length;
  const stats = document.createDocumentFragment();
  const mkStat = (label: string, value: string) => {
    const span = document.createElement('span');
    span.innerHTML = `${label}: <span class="stat-value">${value}</span>`;
    return span;
  };
  stats.appendChild(mkStat('total', String(rows.length)));
  stats.appendChild(mkStat('shoots', String(shoots)));
  stats.appendChild(mkStat('rated', `${rated}/${shoots}`));
  statsEl.replaceChildren(stats);

  for (const r of rows) {
    listEl.appendChild(renderRow(r, onRate));
  }
  return rows.length;
}

function renderRow(row: MergedRow, onRate: (row: MergedRow) => void): HTMLElement {
  const el = document.createElement('article');
  el.className = 'log-row';

  const left = document.createElement('div');
  const target = document.createElement('div');
  target.className = 'row-target';
  target.textContent = row.target_name;
  const meta = document.createElement('div');
  meta.className = 'row-meta';
  meta.appendChild(span(formatUtcLabel(row.pass_time)));
  if (historicalScoreVisible(row)) {
    meta.appendChild(span(`score ${Math.round(row.score_at_time ?? 0)}`));
  }
  if (row.observed_obstruction) {
    meta.appendChild(span(`observed: ${row.observed_obstruction}`));
  }
  left.append(target, meta);

  const right = document.createElement('div');
  right.style.cssText = 'display:flex;gap:0.5rem;align-items:center;';

  const actionTag = document.createElement('span');
  actionTag.className = `row-action ${row.action}`;
  actionTag.textContent = row.action;
  right.appendChild(actionTag);

  if (row.rating !== undefined) {
    const stars = document.createElement('span');
    stars.className = 'row-rating-stars';
    stars.textContent = '★'.repeat(row.rating) + '☆'.repeat(5 - row.rating);
    right.appendChild(stars);
  } else if (row.action === 'shoot') {
    const btn = document.createElement('button');
    btn.className = 'row-rate-btn';
    btn.type = 'button';
    btn.textContent = 'Rate';
    btn.addEventListener('click', () => onRate(row));
    right.appendChild(btn);
  }

  el.append(left, right);
  return el;
}

function span(text: string): HTMLElement {
  const s = document.createElement('span');
  s.textContent = text;
  return s;
}

/** Open the rating modal. Returns a promise that resolves when the user
 *  submits OR cancels. On submit, posts a Rate event and resolves true.
 */
export function ratingPayload(row: MergedRow): CalibPayload {
  const ratedScore = historicalScoreVisible(row) ? row.score_at_time ?? 0 : undefined;
  return buildPayload('rate', row.target_id, row.pass_time, ratedScore, row.target_name);
}

export function openRateModal(row: MergedRow, baseUrl = ''): Promise<boolean> {
  const initialPayload = ratingPayload(row);
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'modal';

    const h3 = document.createElement('h3');
    h3.textContent = `Rate this shoot: ${row.target_name}`;
    const metaP = document.createElement('p');
    metaP.className = 'modal-meta';
    metaP.textContent = historicalScoreVisible(row)
      ? `Pass at ${formatUtcLabel(row.pass_time)} · predicted score ${Math.round(row.score_at_time ?? 0)}`
      : `Pass at ${formatUtcLabel(row.pass_time)}`;

    const ratingLabel = document.createElement('label');
    ratingLabel.textContent = 'Image quality (1-5)';
    const starRow = document.createElement('div');
    starRow.className = 'star-row';
    let chosenRating = 0;
    const starBtns: HTMLButtonElement[] = [];
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'star-btn';
      b.textContent = String(i);
      b.addEventListener('click', () => {
        chosenRating = i;
        starBtns.forEach((sb, idx) => {
          sb.classList.toggle('active', idx < i);
        });
      });
      starBtns.push(b);
      starRow.appendChild(b);
    }

    const obsLabel = document.createElement('label');
    obsLabel.textContent = 'What did you actually see?';
    const obsSelect = document.createElement('select');
    const blankOpt = document.createElement('option');
    blankOpt.value = '';
    blankOpt.textContent = '— select —';
    obsSelect.appendChild(blankOpt);
    for (const o of OBSTRUCTION_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = o;
      opt.textContent = o;
      obsSelect.appendChild(opt);
    }

    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.className = 'btn btn-skip';
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      backdrop.remove();
      resolve(false);
    });
    const submit = document.createElement('button');
    submit.className = 'btn btn-shoot';
    submit.type = 'button';
    submit.textContent = 'Save';
    submit.addEventListener('click', async () => {
      if (initialPayload.profile !== ratingPayload(row).profile) {
        submit.disabled = true;
        submit.textContent = 'Profile changed — close and reopen this rating';
        return;
      }
      if (chosenRating < 1) {
        submit.textContent = 'Pick a rating first';
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Saving...';
      const payload: CalibPayload = {
        ...initialPayload,
        rating: chosenRating,
        observed_obstruction: obsSelect.value || undefined,
        // Different dedupe key from the original shoot so both events store.
        dedupe_key: `${row.target_id}|${row.pass_time}|rate|${chosenRating}`,
      };
      const result = await postCalib(payload, baseUrl);
      backdrop.remove();
      resolve(result.ok);
    });
    actions.append(cancel, submit);

    modal.append(h3, metaP, ratingLabel, starRow, obsLabel, obsSelect, actions);
    backdrop.appendChild(modal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) {
        backdrop.remove();
        resolve(false);
      }
    });
    document.body.appendChild(backdrop);
  });
}
