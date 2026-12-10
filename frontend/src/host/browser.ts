import { probeConnectivity } from '../network-probe';
import { getAccountProfile } from '../profile-session';
import type { CalibPayload } from '../types';
import { getToken } from './calib-token';
import { installedHost } from './facade';
import {
  type QueueContext,
  count,
  currentContext,
  drainOutbox,
  enqueue,
  enqueueIn,
  inContext,
  list,
  readFor,
  setOutboxDrain,
  writeFor,
} from './outbox-store';
import { clearSnapshot, readSnapshot, writeSnapshot } from './snapshot-store';
import { classifyRequest } from './routes';
import { catalogueTileUrl } from './tiles';
import type { Host, TileLayerId } from './types';

type Transport = (input: string, init?: RequestInit) => Promise<unknown>;

const ADAPTER_STATE = Symbol.for('opd.adapterState');

type AdapterState = { native: Transport; current: Transport };

function adapterState(): AdapterState {
  const holder = globalThis as Record<symbol, AdapterState | undefined>;
  const existing = holder[ADAPTER_STATE];
  if (existing) return existing;
  const owner = typeof window !== 'undefined' ? window : globalThis;
  const savedFetch = globalThis.fetch;
  const native: Transport = (input, init) => Reflect.apply(savedFetch, owner, [input, init]) as Promise<unknown>;
  const created: AdapterState = { native, current: native };
  holder[ADAPTER_STATE] = created;
  return created;
}

const capturedScopes = new WeakMap<CalibPayload, QueueContext>();

export function installAdapterTransport(next: unknown): void {
  if (typeof next !== 'function') throw new TypeError('adapter transport');
  adapterState().current = next as Transport;
}

export function resetAdapterTransport(): void {
  const state = adapterState();
  state.current = state.native;
}

export function dispatchAdapterTransport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return adapterState().current(url, init) as Promise<Response>;
}

function queueOnStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function store(payload: CalibPayload): void {
  const scope = capturedScopes.get(payload);
  if (scope) {
    capturedScopes.delete(payload);
    enqueueIn(payload, scope);
    return;
  }
  enqueue(payload);
}

async function submitCalib(
  payload: CalibPayload,
  baseUrl = '',
  queueFailures = true,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const account = getAccountProfile();
  const context = currentContext();
  const token = account ? null : getToken();
  const dedupe = payload.dedupe_key ?? `${payload.target_id}|${payload.pass_time}|${payload.action}|${payload.rating ?? ''}`;
  const body = { ...payload, dedupe_key: dedupe };
  const keep = () => {
    if (!queueFailures) return Promise.resolve();
    capturedScopes.set(body, context);
    return installedHost().outbox.enqueue(body);
  };
  if (account && payload.profile !== account.name) {
    await keep();
    return { ok: false, reason: 'profile_mismatch' };
  }
  if (account?.isVerified === false) {
    await keep();
    return { ok: false, reason: 'sign_in_required' };
  }
  try {
    const resp = await dispatchAdapterTransport(`${baseUrl}/api/log`, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-calib-token': token } : {}),
      },
      body: JSON.stringify(body),
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      await keep();
      return { ok: false, reason: 'sign_in_required' };
    }
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        await keep();
        return { ok: false, reason: `server_${resp.status}` };
      }
      if (queueOnStatus(resp.status)) await keep();
      return { ok: false, reason: `server_${resp.status}` };
    }
    let receipt: { ok?: boolean } | null = null;
    try { receipt = await resp.json(); } catch { /* keep the queued record */ }
    if (receipt?.ok !== true) {
      await keep();
      return { ok: false, reason: 'sign_in_required' };
    }
    return { ok: true };
  } catch {
    await keep();
    return { ok: false, reason: 'network' };
  }
}

async function drainQueued(baseUrl: string): Promise<number> {
  const context = currentContext();
  if (getAccountProfile()?.isVerified === false) return 0;
  const queued = readFor(context).filter((entry) => inContext(entry, context));
  if (queued.length === 0) return 0;
  let sent = 0;
  for (const payload of queued) {
    if (currentContext().key !== context.key || getAccountProfile()?.isVerified === false) break;
    const result = await submitCalib(payload, baseUrl, false);
    if (!result.ok) continue;
    sent += 1;
    const latest = readFor(context);
    const index = latest.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(payload));
    if (index >= 0) {
      latest.splice(index, 1);
      writeFor(latest, context);
    }
  }
  return sent;
}

setOutboxDrain((baseUrl) => drainQueued(baseUrl));

function createBrowserHost(): Host {
  const host: Host = {
  kind: 'browser',
  capabilities: new Set(['plans.v1', 'tiles.v1']),
  request(path, init) {
    const route = classifyRequest(path, init?.method ?? 'GET');
    if (!route && !path.startsWith('file:')) throw new Error(`unclassified path ${path}`);
    return adapterState().current(path, init) as Promise<Response>;
  },
  online(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  },
  probe(): Promise<boolean> {
    return probeConnectivity();
  },
  on(event, cb) {
    if (event !== 'connectivity' || typeof window === 'undefined') return () => {};
    const listener = () => cb();
    window.addEventListener('online', listener);
    window.addEventListener('offline', listener);
    return () => {
      window.removeEventListener('online', listener);
      window.removeEventListener('offline', listener);
    };
  },
  snapshot: {
    read: () => readSnapshot(),
    write: (snapshot) => writeSnapshot(snapshot),
    clear: () => clearSnapshot(),
  },
  outbox: {
    enqueue(payload: CalibPayload): Promise<void> {
      store(payload);
      return Promise.resolve();
    },
    submit: (payload, baseUrl) => submitCalib(payload, baseUrl),
    count,
    drain: (baseUrl?: string) => drainOutbox(baseUrl),
    list,
  },
  tileUrl(layer: TileLayerId, upstream: string): string {
    return catalogueTileUrl(layer, upstream);
  },
  };
  return host;
}

adapterState();
export const browserHost: Host = createBrowserHost();
