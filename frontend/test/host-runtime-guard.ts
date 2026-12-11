import { dispatchAdapterTransport } from '../src/host/browser';

const PROVIDERS = new Set([
  'nominatim.openstreetmap.org',
  'celestrak.org',
  'gibs.earthdata.nasa.gov',
  'server.arcgisonline.com',
  'realearth.ssec.wisc.edu',
]);

const violations: string[] = [];

function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return '';
}

function destinationHost(input: unknown): string | null {
  const raw = requestUrl(input);
  if (!raw) return null;
  try {
    const base = typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? location.origin
      : 'http://localhost';
    return new URL(raw, base).host.toLowerCase();
  } catch {
    return null;
  }
}

function record(kind: string): never {
  violations.push(kind);
  throw new Error(kind);
}

function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const host = destinationHost(input);
  if (host && PROVIDERS.has(host)) return dispatchAdapterTransport(input, init);
  return record(`blocked fetch outside the host adapter: ${requestUrl(input) || 'unknown'}`);
}

class BlockedXMLHttpRequest {
  open(): void {
    record('blocked XMLHttpRequest outside the host adapter');
  }
}

class BlockedEventSource {
  constructor() {
    record('blocked EventSource outside the host adapter');
  }
}

class BlockedWebSocket {
  constructor() {
    record('blocked WebSocket outside the host adapter');
  }
}

export function installHostRuntimeGuard(): void {
  const current = globalThis.fetch as typeof fetch & { __opdUnderlying?: typeof fetch };
  const underlying = current.__opdUnderlying ?? current;
  Object.defineProperty(guardedFetch, '__opdUnderlying', { value: underlying });
  globalThis.fetch = guardedFetch as typeof fetch;
  globalThis.XMLHttpRequest = BlockedXMLHttpRequest as unknown as typeof XMLHttpRequest;
  globalThis.EventSource = BlockedEventSource as unknown as typeof EventSource;
  globalThis.WebSocket = BlockedWebSocket as unknown as typeof WebSocket;
  if (typeof navigator !== 'undefined') {
    navigator.sendBeacon = () => {
      record('blocked sendBeacon outside the host adapter');
    };
  }
  (globalThis as typeof globalThis & { importScripts?: (...urls: string[]) => void }).importScripts = () => {
    record('blocked importScripts outside the host adapter');
  };
}

export function drainHostViolations(): string[] {
  return violations.splice(0);
}

export function failOnHostViolations(): void {
  const found = drainHostViolations();
  if (found.length > 0) throw new Error(`host guard violations:\n${found.join('\n')}`);
}
