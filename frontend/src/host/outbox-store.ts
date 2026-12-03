import type { CalibPayload } from '../types';
import { getAccountProfile } from '../profile-session';

const QUEUE_KEY = 'opd-calib-queue';
const QUEUE_MAX_ENTRIES = 200;

export type QueueContext = { key: string; profile?: string };
type Drain = (baseUrl: string) => Promise<number>;

export function currentContext(): QueueContext {
  return queueContext();
}

export function readFor(context: QueueContext): CalibPayload[] {
  return readQueueFor(context);
}

export function writeFor(queue: CalibPayload[], context: QueueContext): void {
  writeQueueFor(queue, context);
}

export function inContext(payload: CalibPayload, context: QueueContext): boolean {
  return belongsTo(payload, context);
}

function queueContext(): QueueContext {
  const account = getAccountProfile();
  return account ? { key: `${QUEUE_KEY}:${account.name}`, profile: account.name } : { key: QUEUE_KEY };
}

function belongsTo(payload: CalibPayload, context: QueueContext): boolean {
  return !context.profile || payload.profile === context.profile;
}

function readQueueFor(context: QueueContext): CalibPayload[] {
  try {
    let raw = localStorage.getItem(context.key);
    if (raw === null && context.profile === 'anil') raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry === 'object') : [];
  } catch {
    return [];
  }
}

function writeQueueFor(queue: CalibPayload[], context: QueueContext): void {
  try {
    localStorage.setItem(context.key, JSON.stringify(queue));
  } catch {
    // Quota and private-mode failures leave the previous queue in place.
  }
}

export function enqueueIn(payload: CalibPayload, context: QueueContext): void {
  const queue = readQueueFor(context);
  queue.push(payload);
  let excess = queue.filter((entry) => belongsTo(entry, context)).length - QUEUE_MAX_ENTRIES;
  for (let index = 0; excess > 0 && index < queue.length;) {
    if (belongsTo(queue[index]!, context)) {
      queue.splice(index, 1);
      excess -= 1;
    } else {
      index += 1;
    }
  }
  writeQueueFor(queue, context);
}

export function enqueue(payload: CalibPayload): void {
  enqueueIn(payload, queueContext());
}

export function list(): CalibPayload[] {
  return readQueueFor(queueContext());
}

export function count(): number {
  const context = queueContext();
  return readQueueFor(context).filter((entry) => belongsTo(entry, context)).length;
}

export function replace(queue: CalibPayload[]): void {
  writeQueueFor(queue, queueContext());
}

export function clearQueue(): void {
  try {
    const context = queueContext();
    if (!context.profile) localStorage.removeItem(context.key);
    else writeQueueFor(readQueueFor(context).filter((entry) => !belongsTo(entry, context)), context);
  } catch {
    // Ignore storage failures. The next read treats a bad queue as empty.
  }
}

let drainImpl: Drain = async () => 0;
let flight: Promise<number> | null = null;

export function setOutboxDrain(fn: Drain): void {
  drainImpl = fn;
}

export function drainOutbox(baseUrl = ''): Promise<number> {
  if (!flight) flight = drainImpl(baseUrl).finally(() => { flight = null; });
  return flight;
}
