import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Manifest } from '../../../types';
import { createVendorDouble, type VendorDouble } from '../../../../test/vendor-map-double';
import type { LayerId } from '../../map-core/catalog';
import { createClock } from '../../map-core/clock';
import { createMapCore } from '../../map-core/core';
import type { LayerSpec } from '../../map-core/layer-spec';
import { PREF_KEYS } from '../../map-core/prefs';

const loaded: { mod: typeof import('./index') | null } = { mod: null };

function api(): typeof import('./index') {
  const mod = loaded.mod;
  if (!mod) throw new Error('basemap module was not loaded');
  return mod;
}

const LAYERS: LayerSpec[] = [
  { id: 'carto-dark-layer', type: 'raster', source: 'carto-dark' },
  { id: 'esri-imagery-layer', type: 'raster', source: 'esri-imagery' },
  { id: 'gibs-clouds-layer', type: 'raster', source: 'gibs-clouds' },
  { id: 'fcst-clouds-layer', type: 'raster', source: 'fcst-clouds' },
  { id: 'geo-ir-goes-west-layer', type: 'raster', source: 'geo-ir-goes-west' },
  { id: 'geo-ir-goes-east-layer', type: 'raster', source: 'geo-ir-goes-east' },
  { id: 'geo-ir-meteosat-0-layer', type: 'raster', source: 'geo-ir-meteosat-0' },
  { id: 'geo-ir-meteosat-iodc-layer', type: 'raster', source: 'geo-ir-meteosat-iodc' },
  { id: 'geo-ir-himawari-layer', type: 'raster', source: 'geo-ir-himawari' },
];

const MANIFEST: Manifest = {
  version: '20260504T120000Z',
  generated_at: '2026-05-04T12:00:00Z',
  tle_epoch: '2026-05-04T00:00:00Z',
  cloud_composite_hour: '2001-01-01T03:37:00Z',
  target_data_version: 'v1',
  build_version: '2.0.0.0',
  freshness: { tle_hours: 12, cloud_hours: 1, ok: true },
  artifacts: {},
};

function click(id: string): void {
  const button = document.getElementById(id);
  if (!button) throw new Error(`missing #${id}`);
  button.dispatchEvent(new Event('click'));
}

function shown(vendor: VendorDouble, id: LayerId): string | undefined {
  return vendor.visibilityOf(id);
}

function mounted(): VendorDouble {
  const vendor = createVendorDouble({
    layers: LAYERS,
    sources: [
      ['carto-dark', { type: 'raster', tiles: ['https://c/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['esri-imagery', { type: 'raster', tiles: ['https://e/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['gibs-clouds', { type: 'raster', tiles: ['https://g/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['fcst-clouds', { type: 'raster', tiles: ['https://f/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['geo-ir-goes-west', { type: 'raster', tiles: ['https://ir/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['geo-ir-goes-east', { type: 'raster', tiles: ['https://ir/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['geo-ir-meteosat-0', { type: 'raster', tiles: ['https://ir/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['geo-ir-meteosat-iodc', { type: 'raster', tiles: ['https://ir/{z}/{x}/{y}.png'], tileSize: 256 }],
      ['geo-ir-himawari', { type: 'raster', tiles: ['https://ir/{z}/{x}/{y}.png'], tileSize: 256 }],
    ],
  });
  const clock = createClock();
  const { attachBasemap, basemap, bindBasemapClock, refreshBasemap } = api();
  bindBasemapClock(clock);
  const core = createMapCore(vendor, clock);
  attachBasemap(core);
  basemap.mount(core);
  refreshBasemap();
  return vendor;
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  document.body.innerHTML = '<button id="toggle-clouds" type="button"></button><button id="toggle-ir" type="button"></button>';
  vi.resetModules();
  loaded.mod = await import('./index');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = '';
  loaded.mod = null;
});

async function settleIr(): Promise<void> {
  for (let step = 0; step < 40; step += 1) await Promise.resolve();
}

describe('basemap', () => {
  it('opens with clouds on the dark basemap', () => {
    const vendor = mounted();
    expect(shown(vendor, 'gibs-clouds-layer')).toBe('visible');
    expect(shown(vendor, 'carto-dark-layer')).toBe('visible');
    expect(shown(vendor, 'esri-imagery-layer')).toBe('none');
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(document.getElementById('toggle-clouds')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('hides clouds and shows Esri imagery', () => {
    const vendor = mounted();
    click('toggle-clouds');
    expect(shown(vendor, 'gibs-clouds-layer')).toBe('none');
    expect(shown(vendor, 'esri-imagery-layer')).toBe('visible');
    expect(shown(vendor, 'carto-dark-layer')).toBe('none');
    expect(document.getElementById('toggle-clouds')?.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(PREF_KEYS.cloudsVisible)).toBe('0');
  });

  it('turns clouds off when IR turns on', async () => {
    vi.setSystemTime(new Date('2026-05-04T12:10:00Z'));
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/latest')) {
        const product = new URL(url).searchParams.get('products') ?? '';
        return { status: 200, json: async () => ({ [product]: '20260504.110000' }) };
      }
      return { status: 200, body: null, json: async () => ({}) };
    });
    const vendor = mounted();
    vendor.setZoom(5);
    click('toggle-ir');
    await settleIr();
    expect(document.getElementById('toggle-ir')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('toggle-clouds')?.getAttribute('aria-pressed')).toBe('false');
    expect(shown(vendor, 'geo-ir-meteosat-0-layer')).toBe('visible');
    expect(shown(vendor, 'gibs-clouds-layer')).toBe('none');
    expect(shown(vendor, 'carto-dark-layer')).toBe('visible');
    expect(shown(vendor, 'esri-imagery-layer')).toBe('none');
    expect(localStorage.getItem(PREF_KEYS.irVisible)).toBe('1');
    expect(localStorage.getItem(PREF_KEYS.cloudsVisible)).toBe('0');
  });

  it('keeps Carto for the session after an Esri tile error', () => {
    const vendor = mounted();
    click('toggle-clouds');
    vendor.fire('error', { sourceId: 'esri-imagery' });
    expect(shown(vendor, 'esri-imagery-layer')).toBe('none');
    expect(shown(vendor, 'carto-dark-layer')).toBe('visible');
    click('toggle-clouds');
    click('toggle-clouds');
    expect(shown(vendor, 'esri-imagery-layer')).toBe('none');
    expect(shown(vendor, 'carto-dark-layer')).toBe('visible');
  });

  it('rewrites the imagery badge when the bound clock scrubs', () => {
    const clock = createClock(() => Date.parse('2026-05-04T12:10:00Z'));
    api().bindBasemapClock(clock);
    api().setCloudTileDate('2026-05-03');
    const host = document.createElement('div');
    api().ensureImageryDateBadge(host, MANIFEST);
    expect(host.querySelector('.map-imagery-date')?.textContent).toBe('Imagery: 2026-05-03 daily · ~1 day old');
    clock.setViewTime({ kind: 'scrubbed', atMs: clock.now() + 6 * 3_600_000 });
    expect(host.querySelector('.map-imagery-date')?.textContent).toBe('Clouds: observed 2026-05-03 — not forecast');
  });

  it('writes the legend line from the resolved frame time', () => {
    const now = Date.parse('2026-12-03T21:00:00Z');
    expect(api().gibsIrLegendLine('GOES-West', '2026-12-03T19:20:00Z', now, false)).toBe(
      'IR · GOES-West · frame 19:20 UTC · ~2h old · misses low cloud',
    );
    expect(api().gibsIrLegendLine('GOES-West', '2026-12-03T19:20:00Z', now, true)).toBe(
      'IR · GOES-West · frame 19:20 UTC · ~2h old · LIVE now (not the scrubbed time) · misses low cloud',
    );
  });

  it('hides the IR layer once the last good frame is past the 3 hour hold', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    const gate = { status: 200 };
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: gate.status })));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    expect(host.querySelector('.map-imagery-date')?.textContent).toBe(
      'IR · GOES-West · frame 20:40 UTC · ~20m old · misses low cloud',
    );
    const heldTiles = vendor.tilesSetOn.get('geo-ir-goes-west')?.length ?? 0;
    gate.status = 404;
    vi.setSystemTime(new Date(Date.parse('2026-12-03T21:00:00Z') + 3 * 60 * 60 * 1000 + 1));
    vi.advanceTimersByTime(120_000);
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
    expect(vendor.tilesSetOn.get('geo-ir-goes-west')?.length ?? 0).toBe(heldTiles);
  });

  it('hides the IR layer at the hold deadline while a probe is still pending', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    const waiters: Array<(value: { status: number; body: null }) => void> = [];
    let mode: 'ok' | 'hang' | 'miss' = 'ok';
    vi.stubGlobal('fetch', vi.fn(() => {
      if (mode === 'hang') {
        return new Promise((resolve) => {
          waiters.push(resolve);
        });
      }
      return Promise.resolve({ status: mode === 'ok' ? 200 : 404, body: null });
    }));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    mode = 'hang';
    api().refreshBasemap();
    await settleIr();
    expect(waiters.length).toBeGreaterThan(0);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000 + 1);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
    mode = 'miss';
    for (const release of waiters) release({ status: 404, body: null });
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
  });

  it('replaces the previous satellite frame line while the next probe is pending', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    let hang = false;
    vi.stubGlobal('fetch', vi.fn(() => (
      hang ? new Promise(() => undefined) : Promise.resolve({ status: 200, body: null })
    )));
    const vendor = mounted();
    vendor.setCenter([-75, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('GOES-East');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    hang = true;
    vendor.setCenter([140, 0]);
    vendor.fire('moveend', undefined);
    const text = host.querySelector('.map-imagery-date')?.textContent ?? '';
    expect(text).toContain('Himawari');
    expect(text).not.toContain('GOES-East');
    expect(text).not.toContain('20:40');
  });

  it('keeps one IR scan across a tick and aborts it when the satellite changes', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    const urls: string[] = [];
    const signals: AbortSignal[] = [];
    const pending: Array<(value: { status: number; body: null }) => void> = [];
    vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
      urls.push(String(input));
      if (init?.signal) signals.push(init.signal);
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    }));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(urls.length).toBeGreaterThan(0);
    const started = urls.length;
    const first = signals[0];
    expect(first).toBeDefined();
    vi.advanceTimersByTime(20_000);
    await settleIr();
    expect(urls).toHaveLength(started);
    expect(first?.aborted).toBe(false);
    vendor.setCenter([140, 0]);
    vendor.fire('moveend', undefined);
    await settleIr();
    expect(first?.aborted).toBe(true);
    expect(urls.some((url) => url.includes('Himawari_AHI_Band13_Clean_Infrared'))).toBe(true);
    const himawari = pending.length - 1;
    pending[himawari]?.({ status: 200, body: null });
    await settleIr();
    pending[0]?.({ status: 200, body: null });
    await settleIr();
    const himawariTiles = vendor.tilesSetOn.get('geo-ir-himawari') ?? [];
    expect(himawariTiles.at(-1)?.[0]).toContain('Himawari_AHI_Band13_Clean_Infrared');
    expect(vendor.tilesSetOn.get('geo-ir-goes-west') ?? []).toEqual([]);
    const text = host.querySelector('.map-imagery-date')?.textContent ?? '';
    expect(text).toContain('Himawari');
    expect(text).not.toContain('GOES-West');
  });

  it('drops a probe response that arrives after the scan deadline', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    const pending: Array<{ signal: AbortSignal | undefined; resolve: (value: { status: number; body: null }) => void }> = [];
    let hang = false;
    vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: RequestInit) => {
      if (!hang) return Promise.resolve({ status: 200, body: null });
      return new Promise((resolve) => {
        pending.push({ signal: init?.signal ?? undefined, resolve });
      });
    }));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    const shownTiles = () => vendor.tilesSetOn.get('geo-ir-goes-west')?.length ?? 0;
    const before = shownTiles();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    hang = true;
    api().refreshBasemap();
    await settleIr();
    expect(pending.length).toBeGreaterThan(0);
    const late = pending[0];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(late?.signal?.aborted).toBe(true);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    late?.resolve({ status: 200, body: null });
    await settleIr();
    expect(shownTiles()).toBe(before);
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000 - 60_000 + 1);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
  });

  it('rejects a reply that arrives after the deadline before the timer runs', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    const gate: { release: (value: { status: number; body: null }) => void } = {
      release: () => undefined,
    };
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => {
      gate.release = resolve;
    })));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    vi.setSystemTime(new Date(Date.parse('2026-12-03T21:00:00Z') + 60_000));
    gate.release({ status: 200, body: null });
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(vendor.tilesSetOn.get('geo-ir-goes-west')?.length ?? 0).toBe(0);
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
  });

  it('replaces a timed-out scan with the held frame, or feed unavailable when there is none', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    let hang = false;
    vi.stubGlobal('fetch', vi.fn(() => (
      hang ? new Promise(() => undefined) : Promise.resolve({ status: 200, body: null })
    )));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    hang = true;
    click('toggle-ir');
    await settleIr();
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('loading');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');

    hang = false;
    click('toggle-ir');
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    hang = true;
    vendor.setCenter([140, 0]);
    vendor.fire('moveend', undefined);
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('loading');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('Himawari');
    vendor.setCenter([-137, 0]);
    vendor.fire('moveend', undefined);
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    const text = host.querySelector('.map-imagery-date')?.textContent ?? '';
    expect(text).toContain('GOES-West');
    expect(text).toContain('frame 20:40 UTC');
    expect(text).not.toContain('Himawari');
  });

  it('reports Meteosat unavailable on idle while a GIBS probe is still pending', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    vendor.setZoom(5);
    vendor.setCenter([15, 50]);
    vendor.fire('moveend', undefined);
    vendor.fire('idle', undefined);
    expect(host.querySelector('.map-imagery-date')?.textContent).toBe('IR · Meteosat-11 · loading');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
  });

  it('clears the hold timer when IR turns off and arms it again for the displayed frame', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    let hang = false;
    vi.stubGlobal('fetch', vi.fn(() => (
      hang ? new Promise(() => undefined) : Promise.resolve({ status: 200, body: null })
    )));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    click('toggle-ir');
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    await vi.advanceTimersByTimeAsync(30_000);
    hang = true;
    click('toggle-ir');
    await settleIr();
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('visible');
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000 - 30_000 + 1);
    expect(shown(vendor, 'geo-ir-goes-west-layer')).toBe('none');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('feed unavailable');
    expect(host.querySelector('.map-imagery-date')?.textContent ?? '').not.toContain('frame ');
  });

  it('keeps a held frame when a re-probe hangs and the map idles with no failed tile', async () => {
    vi.setSystemTime(new Date('2026-12-03T21:00:00Z'));
    let hang = false;
    vi.stubGlobal('fetch', vi.fn(() => (
      hang ? new Promise(() => undefined) : Promise.resolve({ status: 200, body: null })
    )));
    const vendor = mounted();
    vendor.setCenter([-137, 0]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    api().ensureImageryDateBadge(host, MANIFEST);
    click('toggle-ir');
    await settleIr();
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    hang = true;
    api().refreshBasemap();
    await settleIr();
    vendor.fire('idle', undefined);
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    expect(host.querySelector('.map-imagery-date')?.textContent).not.toContain('feed unavailable');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(host.querySelector('.map-imagery-date')?.textContent).toContain('frame 20:40 UTC');
    expect(host.querySelector('.map-imagery-date')?.textContent).not.toContain('feed unavailable');
  });

  it.each([null, 'not a date', '2026-02-30'])('hides the imagery badge for tile date %s', (date) => {
    api().bindBasemapClock(createClock());
    api().setCloudTileDate(date);
    const host = document.createElement('div');
    api().ensureImageryDateBadge(host, MANIFEST);
    const badge = host.querySelector<HTMLElement>('.map-imagery-date');
    expect(badge?.hidden).toBe(true);
    expect(badge?.textContent).toBe('');
  });
});
