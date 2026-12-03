const savedFetch = globalThis.fetch;

export function callCapturedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const owner = typeof window !== 'undefined' ? window : globalThis;
  return Reflect.apply(savedFetch, owner, [input, init]) as Promise<Response>;
}

export const capturedSendBeacon = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
  ? navigator.sendBeacon.bind(navigator)
  : null;

export const CapturedXMLHttpRequest = globalThis.XMLHttpRequest;
export const CapturedEventSource = globalThis.EventSource;
export const CapturedWebSocket = globalThis.WebSocket;

const workerGlobal = globalThis as typeof globalThis & { importScripts?: (...urls: string[]) => void };

export const capturedImportScripts = typeof workerGlobal.importScripts === 'function'
  ? workerGlobal.importScripts.bind(workerGlobal)
  : null;
