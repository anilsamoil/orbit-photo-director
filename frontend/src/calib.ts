import { getCurrentProfile } from './main';
import { DEFAULT_PROFILE_NAME } from './profile';
import { getAccountProfile } from './profile-session';
import type { CalibAction, CalibPayload } from './types';
import { clearToken, getToken, setToken } from './host/calib-token';
import { installedHost } from './host/facade';
import { clearQueue as clearStoredQueue, currentContext, writeFor } from './host/outbox-store';

export { clearToken, getToken, setToken };

export function shouldQueueOnStatus(status: number): boolean {
  if (status === 429) return true;
  if (status >= 500) return true;
  return false;
}

export function buildPayload(
  action: CalibAction,
  targetId: string,
  passTimeIso: string,
  scoreAtTime?: number,
  targetName?: string,
): CalibPayload {
  const profile = getAccountProfile()?.name ?? getCurrentProfile()?.name ?? DEFAULT_PROFILE_NAME;
  return {
    target_id: targetId,
    ...(targetName ? { target_name: targetName } : {}),
    pass_time: passTimeIso,
    action,
    ...(typeof scoreAtTime === 'number' ? { score_at_time: scoreAtTime } : {}),
    profile,
  };
}

export function postCalib(
  payload: CalibPayload,
  baseUrl = '',
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return installedHost().outbox.submit(payload, baseUrl);
}

export function enqueue(p: CalibPayload): void {
  void installedHost().outbox.enqueue(p);
}

export function readQueue(): CalibPayload[] {
  return installedHost().outbox.list();
}

export function writeQueue(q: CalibPayload[]): void {
  writeFor(q, currentContext());
}

export function clearQueue(): void {
  clearStoredQueue();
}

export function queuedCalibCount(): number {
  return installedHost().outbox.count();
}

export function drainQueue(baseUrl = ''): Promise<number> {
  return installedHost().outbox.drain(baseUrl);
}

export function makeDedupeKey(p: CalibPayload): string {
  return `${p.target_id}|${p.pass_time}|${p.action}|${p.rating ?? ''}`;
}
