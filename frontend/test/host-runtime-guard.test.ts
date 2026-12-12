import { describe, expect, it } from 'vitest';

import { dispatchAdapterTransport, installAdapterTransport } from './adapter-transport';
import { installedHost } from '../src/host/facade';
import { drainHostViolations, failOnHostViolations } from './host-runtime-guard';

describe('host runtime guard', () => {
  it('blocks page fetch and lets the installed adapter through', async () => {
    expect(() => { void fetch('/api/log'); }).toThrow(/blocked fetch outside the host adapter/);
    expect(drainHostViolations().join('\n')).toMatch(/blocked fetch/);
    const seen: string[] = [];
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('ok');
    });
    expect(await (await installedHost().request('/manifest.json')).text()).toBe('ok');
    expect(seen).toEqual(['/manifest.json']);
    expect(drainHostViolations()).toEqual([]);
  });

  it('keeps the native fallback distinct from the page guard without a recorder', async () => {
    const controller = new AbortController();
    controller.abort();
    const request = Promise.resolve().then(() => installedHost().request(new URL('/manifest.json', location.origin).href, { signal: controller.signal }));
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(drainHostViolations()).toEqual([]);
  });

  it('fails the guard check when a caller catches the blocked fetch', () => {
    try {
      void fetch('/api/secret');
    } catch {
      /* the caller swallowed the throw */
    }
    expect(() => failOnHostViolations()).toThrow(/blocked fetch outside the host adapter/);
  });

  it('blocks sendBeacon, EventSource, WebSocket, and importScripts', () => {
    expect(() => navigator.sendBeacon('/api/log')).toThrow(/blocked sendBeacon/);
    expect(() => new EventSource('/api/log')).toThrow(/blocked EventSource/);
    expect(() => new WebSocket('ws://example.test')).toThrow(/blocked WebSocket/);
    expect(() => (globalThis as { importScripts?: () => void }).importScripts?.()).toThrow(/blocked importScripts/);
    expect(drainHostViolations()).toHaveLength(4);
  });

  it('matches a provider host exactly and sends it through the adapter transport', async () => {
    const seen: string[] = [];
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('tle');
    });
    expect(await (await dispatchAdapterTransport('https://celestrak.org/NORAD/elements/gp.php')).text()).toBe('tle');
    expect(await (await fetch('https://celestrak.org/NORAD/elements/gp.php?CATNR=1')).text()).toBe('tle');
    expect(() => { void fetch('https://celestrak.org.evil.com/gp.php'); }).toThrow(/blocked fetch/);
    expect(seen).toEqual([
      'https://celestrak.org/NORAD/elements/gp.php',
      'https://celestrak.org/NORAD/elements/gp.php?CATNR=1',
    ]);
    drainHostViolations();
  });
});
