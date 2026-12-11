import '../src/host/install-browser';
import { resetAdapterTransport, transportSlot } from '../src/host/browser';
import { failOnHostViolations, installHostRuntimeGuard } from './host-runtime-guard';
import { afterEach, vi } from 'vitest';

const retainedTransport = transportSlot();
const resetModules = vi.resetModules.bind(vi);
vi.resetModules = () => {
  const result = resetModules();
  (globalThis as { __opdPendingSlot?: typeof retainedTransport }).__opdPendingSlot = retainedTransport;
  return result;
};

installHostRuntimeGuard();

const pending = new Set<number>();
const intervals = new Set<number>();
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);

globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
  const box = { id: 0 };
  box.id = nativeSetTimeout(() => {
    pending.delete(box.id);
    if (typeof handler === 'function') handler(...args);
  }, timeout) as unknown as number;
  pending.add(box.id);
  return box.id;
}) as typeof setTimeout;

globalThis.clearTimeout = ((id?: number) => {
  if (id !== undefined) pending.delete(id);
  nativeClearTimeout(id);
}) as typeof clearTimeout;

globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
  const id = nativeSetInterval(handler, timeout, ...args) as unknown as number;
  intervals.add(id);
  return id;
}) as typeof setInterval;

globalThis.clearInterval = ((id?: number) => {
  if (id !== undefined) intervals.delete(id);
  nativeClearInterval(id);
}) as typeof clearInterval;

afterEach(() => {
  for (const id of pending) nativeClearTimeout(id);
  pending.clear();
  for (const id of intervals) nativeClearInterval(id);
  intervals.clear();
  resetAdapterTransport();
  failOnHostViolations();
});
