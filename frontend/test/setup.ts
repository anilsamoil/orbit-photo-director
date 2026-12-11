import { afterEach, beforeEach, vi } from 'vitest';
import { resetAdapterTransport } from './adapter-transport';
import { failOnHostViolations, installHostRuntimeGuard } from './host-runtime-guard';
import { transportHarness } from './transport-harness';

const browserFactory = vi.hoisted(() => async (importOriginal: () => Promise<typeof import('../src/host/browser')>) => {
  if (!transportHarness.native) transportHarness.native = globalThis.fetch;
  const previous = globalThis.fetch;
  globalThis.fetch = transportHarness.native;
  try {
    const actual = await importOriginal();
    const native = transportHarness.native ?? globalThis.fetch;
    const delegating = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (transportHarness.current) return transportHarness.current(url, init);
      return Reflect.apply(native, globalThis, [url, init]);
    }) as typeof fetch;
    const make = () => actual.createBrowserHost(delegating);
    return {
      ...actual,
      browserHost: make(),
      createBrowserHost: () => make(),
    };
  } finally {
    globalThis.fetch = previous;
  }
});

vi.mock('../src/host/browser', browserFactory);

const resetModules = vi.resetModules.bind(vi);
vi.resetModules = () => {
  vi.doUnmock('../src/host/browser');
  const result = resetModules();
  vi.doMock('../src/host/browser', browserFactory);
  return result;
};

if (!transportHarness.native) transportHarness.native = globalThis.fetch;

import '../src/host/install-browser';

beforeEach(async () => {
  await import('../src/host/install-browser');
});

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
