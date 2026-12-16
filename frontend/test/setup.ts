import { afterEach, vi } from 'vitest';
import { resetAdapterTransport } from './adapter-transport';
import { failOnHostViolations, installHostRuntimeGuard } from './host-runtime-guard';
import '../src/host/install-browser';

// Vitest keeps mock instances across resetModules. Keep only the test recorder
// stable, so re-imports evaluate the real adapter and its dependencies anew.
vi.mock('./adapter-transport', async (importOriginal) => importOriginal());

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
  resetAdapterTransport();
  for (const id of pending) nativeClearTimeout(id);
  pending.clear();
  for (const id of intervals) nativeClearInterval(id);
  intervals.clear();
  failOnHostViolations();
});
