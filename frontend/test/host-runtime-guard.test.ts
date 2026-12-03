import { describe, expect, it } from 'vitest';

import { installedHost } from '../src/host/facade';
import { adapterBypassCount, runtimeGuardInstalled } from './host-runtime-guard';

describe('host runtime guard', () => {
  it('blocks page fetch and lets the installed adapter through', async () => {
    expect(runtimeGuardInstalled()).toBe(true);
    expect(() => { void fetch('/api/log'); }).toThrow(/blocked fetch outside the host adapter/);
    await expect(new Promise((resolve, reject) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/log');
        resolve(xhr);
      } catch (error) {
        reject(error);
      }
    })).rejects.toThrow(/blocked XMLHttpRequest/);
    const before = adapterBypassCount;
    await installedHost().request('/manifest.json').catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toMatch(/blocked fetch/);
    });
    expect(adapterBypassCount).toBe(before + 1);
  });

  it('blocks sendBeacon, EventSource, WebSocket, and importScripts', () => {
    expect(() => navigator.sendBeacon('/api/log')).toThrow(/blocked sendBeacon/);
    expect(() => new EventSource('/api/log')).toThrow(/blocked EventSource/);
    expect(() => new WebSocket('ws://example.test')).toThrow(/blocked WebSocket/);
    expect(() => (globalThis as { importScripts?: () => void }).importScripts?.()).toThrow(/blocked importScripts/);
  });
});
