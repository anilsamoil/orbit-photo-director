import type { HostRequestInit } from './types';

export function browserRequest(path: string, init?: HostRequestInit): Promise<Response> {
  return fetch(path, init);
}

export const sameOriginFetch: typeof fetch = (input, init) => {
  const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return browserRequest(path, init);
};
