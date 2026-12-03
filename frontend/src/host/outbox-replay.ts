import { getCurrentProfile } from '../main';
import { DEFAULT_PROFILE_NAME } from '../profile';
import { getAccountProfile } from '../profile-session';
import type { CalibAction, CalibPayload } from '../types';
import { getToken } from './calib-token';
import { hostRequest } from './facade';
import {
  currentContext,
  enqueueIn,
  inContext,
  readFor,
  setOutboxDrain,
  writeFor,
} from './outbox-store';

export function shouldQueueOnStatus(status: number): boolean {
  if (status === 429) return true;
  if (status >= 500) return true;
  return false;
}

export function buildPayload(
  action: CalibAction,
  targetId: string,
  passTimeIso: string,
  scoreAtTime: number,
  targetName?: string,
): CalibPayload {
  const profile = getAccountProfile()?.name ?? getCurrentProfile()?.name ?? DEFAULT_PROFILE_NAME;
  return {
    target_id: targetId,
    ...(targetName ? { target_name: targetName } : {}),
    pass_time: passTimeIso,
    action,
    score_at_time: scoreAtTime,
    profile,
  };
}

export async function postCalib(
  payload: CalibPayload,
  baseUrl = '',
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return sendCalib(payload, baseUrl, true);
}

async function sendCalib(
  payload: CalibPayload,
  baseUrl: string,
  queueFailures: boolean,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const account = getAccountProfile();
  const context = currentContext();
  const token = account ? null : getToken();
  const dedupe = payload.dedupe_key ?? `${payload.target_id}|${payload.pass_time}|${payload.action}|${payload.rating ?? ''}`;
  const body = { ...payload, dedupe_key: dedupe };
  const keep = () => { if (queueFailures) enqueueIn(body, context); };
  if (account && payload.profile !== account.name) {
    keep();
    return { ok: false, reason: 'profile_mismatch' };
  }
  if (account?.isVerified === false) {
    keep();
    return { ok: false, reason: 'sign_in_required' };
  }
  try {
    const resp = await hostRequest(`${baseUrl}/api/log`, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-calib-token': token } : {}),
      },
      body: JSON.stringify(body),
    });
    if (resp.type === 'opaqueredirect' || resp.status >= 300 && resp.status < 400) {
      keep();
      return { ok: false, reason: 'sign_in_required' };
    }
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        keep();
        return { ok: false, reason: `server_${resp.status}` };
      }
      if (shouldQueueOnStatus(resp.status)) keep();
      return { ok: false, reason: `server_${resp.status}` };
    }
    let receipt: { ok?: boolean } | null = null;
    try { receipt = await resp.json(); } catch { /* keep the queued record */ }
    if (receipt?.ok !== true) {
      keep();
      return { ok: false, reason: 'sign_in_required' };
    }
    return { ok: true };
  } catch {
    keep();
    return { ok: false, reason: 'network' };
  }
}

export async function drainQueued(baseUrl: string): Promise<number> {
  const context = currentContext();
  if (getAccountProfile()?.isVerified === false) return 0;
  const queued = readFor(context).filter((entry) => inContext(entry, context));
  if (queued.length === 0) return 0;
  let sent = 0;
  for (const payload of queued) {
    if (currentContext().key !== context.key || getAccountProfile()?.isVerified === false) break;
    const result = await sendCalib(payload, baseUrl, false);
    if (result.ok) {
      sent++;
      const latest = readFor(context);
      const index = latest.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(payload));
      if (index >= 0) {
        latest.splice(index, 1);
        writeFor(latest, context);
      }
    }
  }
  return sent;
}

setOutboxDrain((baseUrl) => drainQueued(baseUrl));
