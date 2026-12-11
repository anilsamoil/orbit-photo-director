import { transportHarness, type TestTransport } from './transport-harness';

export function installAdapterTransport(next: unknown): void {
  if (typeof next !== 'function') throw new TypeError('adapter transport');
  transportHarness.current = next as TestTransport;
}

export function resetAdapterTransport(): void {
  transportHarness.current = null;
}

export function dispatchAdapterTransport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const call = transportHarness.current ?? transportHarness.native;
  if (!call) throw new Error('installed host has no transport');
  return call(url, init) as Promise<Response>;
}
