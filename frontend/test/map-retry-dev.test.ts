import { beforeEach, describe, expect, it, vi } from 'vitest';

import { installAdapterTransport } from '../src/host/browser';
import { bundledMapRecovery, devSourcePath, loadMapModule } from '../src/main';

const devModule = vi.hoisted(() => ({ url: '' }));

vi.mock('../src/map-import', async () => {
  const actual = await vi.importActual<typeof import('../src/map-import')>('../src/map-import');
  return {
    ...actual,
    mapModuleUrl: () => devModule.url,
  };
});

describe('dev map retry', () => {
  beforeEach(() => {
    devModule.url = new URL('src/map.ts', new URL(import.meta.env.BASE_URL, 'http://127.0.0.1:5173/')).href;
  });

  it('treats a base-prefixed dev module as source and a production asset as bundled', () => {
    expect(devSourcePath('http://127.0.0.1:5173/orbit/src/map.ts', '/orbit/')).toBe(true);
    expect(devSourcePath('http://127.0.0.1:5173/src/map.ts', '/')).toBe(true);
    expect(devSourcePath('http://127.0.0.1:5173/assets/map.js', '/')).toBe(false);
    expect(bundledMapRecovery('development', 'http://127.0.0.1:5173/assets/map.js')).toBe(false);
    expect(bundledMapRecovery('production', 'http://127.0.0.1:5173/assets/map.js')).toBe(true);
    expect(bundledMapRecovery('test', 'http://127.0.0.1:5173/orbit/src/map.ts', '/orbit/')).toBe(false);
    expect(bundledMapRecovery('production', null)).toBe(false);
  });

  it('retries a dev module URL through the live import', async () => {
    const previous = window.location.href;
    window.history.replaceState({}, '', '/orbit/?map-retry=11');
    const seen: string[] = [];
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('', { status: 404 });
    });
    const loaded = await loadMapModule();
    window.history.replaceState({}, '', previous);
    expect(seen).toEqual([]);
    expect(typeof loaded.renderMap).toBe('function');
  });
});
