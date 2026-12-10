import { installAdapterTransport } from '../src/host/browser';
import { loadMapModule } from '../src/main';
import { nearCatalogUrl, townCatalogUrl } from '../src/iss-view/catalog-urls';
/**
 * Pins every same-origin request the website makes today: URL, method,
 * headers, cache mode, body, credentials and redirect. W-10 moves those
 * calls behind host.request. This file stays green across that move.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('maplibre-gl', async () => {
  const actual = await vi.importActual<typeof import('maplibre-gl')>('maplibre-gl');
  class MapStub {
    dragRotate = { disable() {} };
    touchZoomRotate = { disableRotation() {} };
    setMaxPitch() {}
    setVerticalFieldOfView() {}
    loaded() { return true; }
    isStyleLoaded() { return false; }
    isMoving() { return false; }
    once() {}
    on() {}
    getSource() { return null; }
    addSource() {}
    addLayer() {}
    calculateCameraOptionsFromTo() { return {}; }
    jumpTo() {}
    getVerticalFieldOfView() { return 10; }
    getRoll() { return 0; }
    getCanvas() { return { clientWidth: 0, clientHeight: 0 }; }
    project() { return { x: 0, y: 0 }; }
    getPixelRatio() { return 1; }
    setPixelRatio() {}
    resize() {}
    remove() {}
  }
  class MarkerStub {
    setLngLat() { return this; }
    addTo() { return this; }
    remove() {}
    getElement() { return document.createElement('div'); }
  }
  return { ...actual, Map: MapStub, Marker: MarkerStub };
});

import { fetchAuroraGrid, fetchKpData } from '../src/aurora';
import { postCalib } from '../src/calib';
import { fetchLiveCloud } from '../src/cloud';
import { LaunchCatalogStore } from '../src/launch-catalog';
import { reloadLaunchHazards } from '../src/map/features/launch-corridor';
import { lightning } from '../src/map/features/lightning';
import { createClock } from '../src/map/map-core/clock';
import { createMapCore } from '../src/map/map-core/core';
import { createTrackInset } from '../src/map/adapters/maplibre/track-inset';
import { readChunkStatus, readModuleSource } from '../src/map-import';
import { fetchArtifact, fetchManifest } from '../src/manifest';
import { probeConnectivity } from '../src/network-probe';
import {
  deleteProfileTarget,
  getProfileTargets,
  postProfileTarget,
  putProfileTargets,
  putRemovedCuratedIds,
} from '../src/profile-api';
import { resolveAccountProfile } from '../src/profile-session';
import { LaunchStore } from '../src/launch-store';
import { fetchLogResult } from '../src/log';
import { fetchWx } from '../src/wx';
import type { Manifest } from '../src/types';
import { createVendorDouble } from './vendor-map-double';

type Seen = {
  url: string;
  method: string;
  headers: [string, string][];
  cache: string | null;
  body: string | null;
  credentials: RequestCredentials | null;
  redirect: RequestRedirect | null;
  signal: boolean;
};

const seen: Seen[] = [];
const signals: AbortSignal[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(): void {
  seen.length = 0;
  signals.length = 0;
  installAdapterTransport(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const request = typeof input === 'string' || input instanceof URL ? null : input;
    const headerSource = init?.headers ?? request?.headers;
    const headers = [...new Headers(headerSource).entries()]
      .map(([name, value]): [string, string] => [name.toLowerCase(), value])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const rawBody = init?.body ?? null;
    seen.push({
      url,
      method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
      headers,
      cache: init?.cache ?? null,
      body: typeof rawBody === 'string' ? rawBody : rawBody === null ? null : String(rawBody),
      credentials: init?.credentials ?? null,
      redirect: init?.redirect ?? null,
      signal: Boolean(init?.signal ?? request?.signal),
    });
    const signal = init?.signal ?? request?.signal;
    if (signal) signals.push(signal);
    if (url === '/launch/latest.json') {
      return jsonResponse({
        schema_version: 2,
        revision: 'r1',
        generated_at: '2026-01-01T00:00:00.000Z',
        valid_until: '2026-01-01T00:10:00.000Z',
        path: 'launch/v/r1.json',
        sha256: 'a'.repeat(64),
      });
    }
    if (url === '/launch/catalog/latest.json') {
      return jsonResponse({
        schema_version: 2,
        revision: 'c1',
        generated_at: '2026-01-01T00:00:00.000Z',
        valid_until: '2026-01-01T00:10:00.000Z',
        path: 'launch/catalog/v/c1.json',
        sha256: 'b'.repeat(64),
      });
    }
    if (url.startsWith('/lightning/')) return jsonResponse({ schema: 1, sectors: [] }, 404);
    if (url.startsWith('/glyphs/')) return new Response(new Uint8Array(0), { status: 200 });
    if (url.includes('label-catalog')) return jsonResponse([]);
    if (url.includes('/assets/shell.js')) return new Response('import "./map.js";\n', { status: 200 });
    if (url.includes('/assets/map.js')) return new Response('export const MAP_LAYER = "carto-dark";\n', { status: 200 });
    if (url.includes('/assets/fresh.js')) return new Response('import "./map.js";\nexport const ready = true;\n', { status: 200 });
    if (url.includes('/assets/')) return new Response('export {}\n', { status: 200 });
    return jsonResponse({ ok: true, entries: [], targets: [], count: 0 });
  }));
}

function one(url: string, method = 'GET'): Seen {
  const matches = seen.filter((row) => row.url === url && row.method === method);
  expect(matches, `${method} ${url}`).toHaveLength(1);
  return matches[0]!;
}

const sessionInit = {
  headers: [] as [string, string][],
  cache: 'no-store',
  body: null,
  credentials: 'same-origin' as const,
  redirect: 'manual' as const,
};

const target = {
  id: 'personal:demo:1',
  name: 'Pad',
  lat: 1,
  lon: 2,
  priority: 5,
  createdAt: '2026-01-01T00:00:00.000Z',
};

function expectTrace(rows: string[]): void {
  expect(seen.map((row) => `${row.method} ${row.url} cache=${row.cache} signal=${row.signal}`)).toEqual(rows);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = '';
});

describe('same-origin request contract', () => {
  it('records manifest and artifact reads', async () => {
    installFetch();
    await fetchManifest();
    const manifest = {
      artifacts: { top5: { path: 'v/test/top5.json', sha256: 'ab' } },
    } as unknown as Manifest;
    await fetchArtifact(manifest, 'top5').catch(() => undefined);
    expect(one('/manifest.json')).toMatchObject({
      method: 'GET', headers: [], cache: 'no-cache', body: null, credentials: null, redirect: null,
    });
    expect(one('/v/test/top5.json')).toMatchObject({
      method: 'GET', headers: [], cache: 'force-cache', body: null, credentials: null, redirect: null,
    });
    expectTrace([
      'GET /manifest.json cache=no-cache signal=false',
      'GET /v/test/top5.json cache=force-cache signal=false',
    ]);
  });

  it('records the log post and the log read', async () => {
    installFetch();
    await postCalib({
      target_id: 't',
      pass_time: '2026-01-01T00:00:00Z',
      action: 'shoot',
      score_at_time: 1,
      profile: 'demo',
    });
    await fetchLogResult();
    expect(one('/api/log', 'POST')).toEqual({
      url: '/api/log',
      method: 'POST',
      headers: [['content-type', 'application/json']],
      cache: null,
      body: JSON.stringify({
        target_id: 't',
        pass_time: '2026-01-01T00:00:00Z',
        action: 'shoot',
        score_at_time: 1,
        profile: 'demo',
        dedupe_key: 't|2026-01-01T00:00:00Z|shoot|',
      }),
      credentials: 'same-origin',
      redirect: 'manual',
      signal: false,
    });
    expect(one('/api/log?limit=100')).toEqual({
      url: '/api/log?limit=100',
      method: 'GET',
      headers: [],
      cache: 'no-cache',
      body: null,
      credentials: 'same-origin',
      redirect: 'manual',
      signal: false,
    });
    expectTrace([
      'POST /api/log cache=null signal=false',
      'GET /api/log?limit=100 cache=no-cache signal=false',
    ]);
  });

  it('records the session read', async () => {
    installFetch();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    await resolveAccountProfile('http://localhost/').catch(() => undefined);
    expect(one('/api/browser/session')).toMatchObject({ method: 'GET', ...sessionInit, signal: true });
    expectTrace(['GET /api/browser/session cache=no-store signal=true']);
  });

  it('records profile target routes', async () => {
    installFetch();
    await getProfileTargets('demo');
    await putProfileTargets('demo', [target]);
    await putRemovedCuratedIds('demo', ['curated-1'], '2026-01-02T00:00:00.000Z');
    await postProfileTarget('demo', target);
    await deleteProfileTarget('demo', 'a b');
    expect(one('/api/browser/profiles/demo/targets', 'GET')).toMatchObject({ ...sessionInit, body: null });
    const puts = seen.filter((row) => row.url === '/api/browser/profiles/demo/targets' && row.method === 'PUT');
    expect(puts[0]).toEqual({
      url: '/api/browser/profiles/demo/targets',
      method: 'PUT',
      headers: [['content-type', 'application/json']],
      cache: 'no-store',
      body: JSON.stringify({ targets: [target] }),
      credentials: 'same-origin',
      redirect: 'manual',
      signal: false,
    });
    expect(puts).toHaveLength(2);
    expect(puts[1]).toEqual({
      url: '/api/browser/profiles/demo/targets',
      method: 'PUT',
      headers: [['content-type', 'application/json']],
      cache: 'no-store',
      body: JSON.stringify({
        removedCuratedIds: ['curated-1'],
        removedCuratedUpdatedAt: '2026-01-02T00:00:00.000Z',
      }),
      credentials: 'same-origin',
      redirect: 'manual',
      signal: false,
    });
    expect(one('/api/browser/profiles/demo/targets', 'POST')).toEqual({
      url: '/api/browser/profiles/demo/targets',
      method: 'POST',
      headers: [['content-type', 'application/json']],
      cache: 'no-store',
      body: JSON.stringify(target),
      credentials: 'same-origin',
      redirect: 'manual',
      signal: false,
    });
    expect(one('/api/browser/profiles/demo/targets/a%20b', 'DELETE')).toMatchObject({
      method: 'DELETE', ...sessionInit, signal: false,
    });
    expectTrace([
      'GET /api/browser/profiles/demo/targets cache=no-store signal=false',
      'PUT /api/browser/profiles/demo/targets cache=no-store signal=false',
      'PUT /api/browser/profiles/demo/targets cache=no-store signal=false',
      'POST /api/browser/profiles/demo/targets cache=no-store signal=false',
      'DELETE /api/browser/profiles/demo/targets/a%20b cache=no-store signal=false',
    ]);
  });

  it('records kp, aurora, weather and cloud', async () => {
    installFetch();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    await fetchKpData();
    await fetchAuroraGrid();
    await fetchWx(1.23456, 5.67891);
    await fetchLiveCloud(1.23456, 5.67891);
    expect(one('/api/kp')).toMatchObject({
      method: 'GET', headers: [], cache: null, body: null, credentials: null, redirect: null,
    });
    expect(one('/api/aurora')).toMatchObject({
      method: 'GET', headers: [], cache: null, body: null, credentials: null, redirect: null,
    });
    expect(one('/api/wx?lat=1.2346&lon=5.6789')).toMatchObject({
      method: 'GET', headers: [], cache: null, body: null, credentials: null, redirect: null,
    });
    expect(one('/api/cloud?lat=1.2346&lon=5.6789')).toMatchObject({
      method: 'GET', headers: [], cache: null, body: null, credentials: null, redirect: null, signal: true,
    });
    expectTrace([
      'GET /api/kp cache=null signal=false',
      'GET /api/aurora cache=null signal=false',
      'GET /api/wx?lat=1.2346&lon=5.6789 cache=null signal=true',
      'GET /api/cloud?lat=1.2346&lon=5.6789 cache=null signal=true',
    ]);
  });

  it('records the launch pointer, the launch catalog and hazards', async () => {
    installFetch();
    const launches = new LaunchStore();
    await launches.refresh();
    const catalog = new LaunchCatalogStore();
    await catalog.refresh();
    await reloadLaunchHazards();
    const launchInit = {
      headers: [] as [string, string][],
      body: null,
      credentials: 'same-origin' as const,
      redirect: 'error' as const,
    };
    expect(one('/launch/latest.json')).toMatchObject({ method: 'GET', cache: 'no-store', ...launchInit });
    expect(one('/launch/v/r1.json')).toMatchObject({ method: 'GET', cache: 'force-cache', ...launchInit });
    expect(one('/launch/catalog/latest.json')).toMatchObject({ method: 'GET', cache: 'no-store', ...launchInit });
    expect(one('/launch/catalog/v/c1.json')).toMatchObject({ method: 'GET', cache: 'force-cache', ...launchInit });
    expect(one('/hazards/v2/launches.json')).toMatchObject({ method: 'GET', cache: 'no-store', ...launchInit, signal: false });
    expectTrace([
      'GET /launch/latest.json cache=no-store signal=true',
      'GET /launch/v/r1.json cache=force-cache signal=true',
      'GET /launch/catalog/latest.json cache=no-store signal=true',
      'GET /launch/catalog/v/c1.json cache=force-cache signal=true',
      'GET /hazards/v2/launches.json cache=no-store signal=false',
    ]);
  });

  it('records the lightning feed', async () => {
    installFetch();
    document.body.innerHTML = '<button id="toggle-lightning"></button><div id="lightning-status" hidden></div>';
    lightning.mount(createMapCore(createVendorDouble({}), createClock()));
    document.getElementById('toggle-lightning')!.click();
    await vi.waitFor(() => {
      expect(seen.some((row) => row.url === '/lightning/latest.json')).toBe(true);
    });
    expect(one('/lightning/latest.json')).toMatchObject({
      method: 'GET', headers: [], cache: 'no-store', body: null, credentials: null, redirect: null, signal: true,
    });
    expectTrace(['GET /lightning/latest.json cache=no-store signal=true']);
  });

  it('records the connectivity probe', async () => {
    installFetch();
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    await probeConnectivity();
    expect(one('/__opd_probe?_probe=1700000000000')).toMatchObject({
      method: 'GET', headers: [], cache: 'no-store', body: null, credentials: null, redirect: null, signal: true,
    });
    expectTrace(['GET /__opd_probe?_probe=1700000000000 cache=no-store signal=true']);
  });

  it('records the access session probe', async () => {
    installFetch();
    const { isAccessSessionExpired } = await import('../src/main');
    await isAccessSessionExpired();
    expectTrace(['GET /api/app cache=no-store signal=false']);
    expect(one('/api/app')).toEqual({
      url: '/api/app',
      method: 'GET',
      headers: [],
      cache: 'no-store',
      body: null,
      credentials: 'include',
      redirect: 'manual',
      signal: false,
    });
  });

  it('records inset glyphs, both ISS label catalogs, and map recovery reads', async () => {
    installFetch();
    const frame = document.createElement('div');
    frame.style.width = '200px';
    frame.style.height = '120px';
    document.body.append(frame);
    const marker = document.createElement('div');
    const inset = createTrackInset(frame, marker);
    const { createIssRenderer } = await import('../src/map/adapters/maplibre/iss-view');
    const view = document.createElement('div');
    view.style.width = '200px';
    view.style.height = '120px';
    document.body.append(view);
    const renderer = createIssRenderer(view, { onImagery() {}, onContextLost() {} });
    await renderer.aim({
      pose: {
        preset: 'horizon',
        camera: { latDeg: 10, lonDeg: 20, radiusM: 6_778_000 },
        targetLatDeg: 10,
        targetLonDeg: 20,
        altitudeM: 420_000,
        analyticPitchDeg: 20,
        bearingDeg: 0,
        horizonDepressionDeg: 0,
        limbFromNadirDeg: 0,
        inwardDeg: 0,
      },
      verticalFovDeg: 10,
      widthPx: 148,
      heightPx: 96,
      lightingUtcMs: 1_700_000_000_000,
    }).catch(() => undefined);
    await vi.waitFor(() => {
      const catalogs = seen.filter((row) => row.url.includes('label-catalog'));
      expect(catalogs).toHaveLength(2);
    });
    const glyph = seen.find((row) => row.url === '/glyphs/Open%20Sans%20Regular/0-255.pbf');
    expect(glyph).toEqual({
      url: '/glyphs/Open%20Sans%20Regular/0-255.pbf',
      method: 'GET', headers: [], cache: null, body: null, credentials: null, redirect: null, signal: false,
    });
    const catalogs = seen.filter((row) => row.url.includes('label-catalog'));
    const catalogRecord = (url: string): Seen => ({
      url, method: 'GET', headers: [], cache: 'no-store', body: null, credentials: null, redirect: null, signal: false,
    });
    expect(nearCatalogUrl).toContain('/src/iss-view/label-catalog.json');
    expect(townCatalogUrl).toContain('/src/iss-view/label-catalog-towns.json');
    expect(catalogs).toEqual([
      catalogRecord(nearCatalogUrl),
      catalogRecord(townCatalogUrl),
    ]);
    const beforeRecovery = seen.length;
    const chunk = new URL('/assets/map-chunk.js', location.origin).href;
    const retryQualified = `${chunk}?map-retry=9`;
    await readChunkStatus(retryQualified, 1000, '7');
    await readModuleSource(chunk);
    const recovery = seen.slice(beforeRecovery);
    const probe = new URL(retryQualified);
    probe.searchParams.set('map-probe', '7');
    const recoveryRecord = (url: string): Seen => ({
      url, method: 'GET', headers: [], cache: 'no-store', body: null, credentials: null, redirect: null, signal: true,
    });
    expect(recovery).toEqual([
      recoveryRecord(probe.href),
      recoveryRecord(chunk),
    ]);
    expect(signals.at(-1)?.aborted).toBe(true);
    expect([...probe.searchParams.keys()]).toEqual(['map-retry', 'map-probe']);
    expectTrace([
      'GET /glyphs/Open%20Sans%20Regular/0-255.pbf cache=null signal=false',
      `GET ${nearCatalogUrl} cache=no-store signal=false`,
      `GET ${townCatalogUrl} cache=no-store signal=false`,
      `GET ${probe.href} cache=no-store signal=true`,
      `GET ${chunk} cache=no-store signal=true`,
    ]);
    inset.destroy();
    renderer.destroy();
  });

  it('recovers the map through the shell Retry with a map-only import', async () => {
    const previous = window.location.href;
    (globalThis as { __opdTestMapModuleUrl?: string }).__opdTestMapModuleUrl = import.meta.url.replace(
      '/test/host-request-contract.test.ts',
      '/src/map',
    );
    window.history.replaceState({}, '', '/?map-retry=11');
    const append = Node.prototype.appendChild;
    const appendSpy = vi.spyOn(Node.prototype, 'appendChild').mockImplementation(function (this: Node, node: Node) {
      const result = append.call(this, node);
      if (node instanceof HTMLLinkElement) {
        Object.defineProperty(node, 'sheet', { configurable: true, value: { disabled: false, cssRules: [{}] } });
        queueMicrotask(() => node.dispatchEvent(new Event('load')));
      }
      return result;
    });
    seen.length = 0;
    signals.length = 0;
    installAdapterTransport(async (input: string, init?: RequestInit) => {
      seen.push({
        url: input,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: [...new Headers(init?.headers).entries()].map(([name, value]): [string, string] => [name.toLowerCase(), value]),
        cache: init?.cache ?? null,
        body: typeof init?.body === 'string' ? init.body : null,
        credentials: init?.credentials ?? null,
        redirect: init?.redirect ?? null,
        signal: Boolean(init?.signal),
      });
      if (init?.signal) signals.push(init.signal);
      const path = input.split('?')[0] ?? input;
      if (path.endsWith('/main.ts') || path.endsWith('/src/main')) return new Response('export {}\n', { status: 200 });
      if (path.includes('/map')) return new Response('export const MAP_ONLY = true;\n', { status: 200 });
      return new Response('', { status: 404 });
    });
    let failure = '';
    await loadMapModule().catch((error: unknown) => {
      failure = error instanceof Error ? error.message : String(error);
    });
    appendSpy.mockRestore();
    delete (globalThis as { __opdTestMapModuleUrl?: string }).__opdTestMapModuleUrl;
    window.history.replaceState({}, '', previous);
    const record = (url: string): Seen => ({
      url, method: 'GET', headers: [], cache: 'no-store', body: null, credentials: null, redirect: null, signal: true,
    });
    const shell = seen.find((row) => row.url.includes('/main.ts'));
    const map = seen.find((row) => row.url.includes('map-retry=11'));
    expect(shell?.url, failure).toMatch(/\/src\/main\.ts$/);
    expect(map?.url, failure || seen.map((row) => row.url).join('\n')).toMatch(/\/src\/map\?map-retry=11$/);
    expect(seen).toEqual([record(shell?.url ?? ''), record(map?.url ?? '')]);
    expect(failure).toMatch(/Failed to load url blob:/);
    expect(signals).toHaveLength(seen.length);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('aborts a map read while the response is still pending', async () => {
    let abortedWhilePending = false;
    installAdapterTransport((_input: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        abortedWhilePending = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    }));
    const pending = readChunkStatus(new URL('/assets/map-only.js', location.origin).href, 30, '5');
    await vi.waitFor(() => expect(abortedWhilePending).toBe(true));
    expect(await pending).toBeNull();
  });
});
