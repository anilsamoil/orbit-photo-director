import { callCapturedFetch, CapturedXMLHttpRequest } from '../src/host/transport';

const PROVIDERS = [
  'nominatim.openstreetmap.org',
  'celestrak.org',
  'celestrak.com',
  'gibs.earthdata.nasa.gov',
  'server.arcgisonline.com',
  'realearth.ssec.wisc.edu',
];

function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return '';
}

function providerDestination(input: unknown): boolean {
  const url = requestUrl(input);
  return PROVIDERS.some((host) => url.includes(host));
}

function fromAdapter(): boolean {
  const stack = new Error().stack ?? '';
  return stack.includes('/host/browser.') || stack.includes('/host/outbox-replay.');
}

export let adapterBypassCount = 0;

function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (fromAdapter()) {
    adapterBypassCount += 1;
    return callCapturedFetch(input, init);
  }
  if (providerDestination(input)) return callCapturedFetch(input, init);
  throw new Error('blocked fetch outside the host adapter');
}

class BlockedXMLHttpRequest {
  open(): void {
    throw new Error('blocked XMLHttpRequest outside the host adapter');
  }
}

class BlockedEventSource {
  constructor() {
    throw new Error('blocked EventSource outside the host adapter');
  }
}

class BlockedWebSocket {
  constructor() {
    throw new Error('blocked WebSocket outside the host adapter');
  }
}

export function installHostRuntimeGuard(): void {
  globalThis.fetch = guardedFetch as typeof fetch;
  globalThis.XMLHttpRequest = BlockedXMLHttpRequest as unknown as typeof XMLHttpRequest;
  globalThis.EventSource = BlockedEventSource as unknown as typeof EventSource;
  globalThis.WebSocket = BlockedWebSocket as unknown as typeof WebSocket;
  if (typeof navigator !== 'undefined') {
    navigator.sendBeacon = () => {
      throw new Error('blocked sendBeacon outside the host adapter');
    };
  }
  (globalThis as typeof globalThis & { importScripts?: (...urls: string[]) => void }).importScripts = () => {
    throw new Error('blocked importScripts outside the host adapter');
  };
}

export function runtimeGuardInstalled(): boolean {
  return globalThis.fetch !== callCapturedFetch && globalThis.XMLHttpRequest !== CapturedXMLHttpRequest;
}
