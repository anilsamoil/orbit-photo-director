import { afterEach, vi } from 'vitest';
import { failOnHostViolations, installHostRuntimeGuard } from './host-runtime-guard';

type Transport = (input: string, init?: RequestInit) => Promise<unknown>;

const transportHarness = vi.hoisted(() => {
  const installs = new Set<(next: unknown) => void>();
  const resets = new Set<() => void>();
  return {
    native: null as typeof fetch | null,
    current: null as Transport | null,
    installs,
    resets,
    apply(next: unknown) {
      for (const install of installs) install(next);
    },
    clear() {
      for (const reset of resets) reset();
    },
  };
});

vi.mock('../src/host/browser', async (importOriginal) => {
  if (!transportHarness.native) transportHarness.native = globalThis.fetch;
  const previous = globalThis.fetch;
  globalThis.fetch = transportHarness.native;
  const actual = await importOriginal<typeof import('../src/host/browser')>();
  globalThis.fetch = previous;
  const install = (next: unknown) => actual.installAdapterTransport(next);
  const reset = () => actual.resetAdapterTransport();
  transportHarness.installs.add(install);
  transportHarness.resets.add(reset);
  if (transportHarness.current) install(transportHarness.current);
  return {
    ...actual,
    installAdapterTransport(next: unknown) {
      transportHarness.current = typeof next === 'function' ? next as Transport : null;
      transportHarness.apply(next);
    },
    resetAdapterTransport() {
      transportHarness.current = null;
      transportHarness.clear();
    },
  };
});

import '../src/host/install-browser';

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
  transportHarness.current = null;
  transportHarness.clear();
  for (const id of pending) nativeClearTimeout(id);
  pending.clear();
  for (const id of intervals) nativeClearInterval(id);
  intervals.clear();
  failOnHostViolations();
});
