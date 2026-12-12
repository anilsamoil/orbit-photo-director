type TestTransport = (input: string, init?: RequestInit) => Promise<unknown>;

// Captured during setup collection, before the page guard is installed.
const native = globalThis.fetch.bind(globalThis);
let current: TestTransport | null = null;

export function installAdapterTransport(next: unknown): void {
  if (typeof next !== 'function') throw new TypeError('adapter transport');
  current = next as TestTransport;
}

export function resetAdapterTransport(): void {
  current = null;
}

export function dispatchAdapterTransport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const call = current ?? native;
  return call(url, init) as Promise<Response>;
}
