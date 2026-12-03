import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { geoIRSourceForCoveringTile } from '../src/tile-precache';
import { mercatorCoveringTiles } from './mercator-cover';
import { initialZoomForViewport } from '../src/map/map-core/camera';
import { chromiumExecutablePath } from './chromium-executable';

import { openHelpModal } from '../src/help';
import {
  MANIFEST_FIXTURE,
  TRACK_FIXTURE,
  buildMapDock,
  renderedMap,
  resetMaplibreDouble,
  setRecordedZoom,
  stubArtifactFetch,
} from './maplibre-double';

vi.mock('maplibre-gl', async () => (await import('./maplibre-double')).maplibreModuleMock());

// Feature C, the live geostationary-IR overlay. Every test renders the map
// through the recording double and observes the geo-ir source, the
// geo-ir-meteosat-0-layer, the dock buttons and the imagery badge. The design-review
// items each pin holds (R3/R5/R7/R9, Codex #1-#3) are named per test. R1,
// the IR exclusion inside the basemap arbiter, is pinned on the pure
// basemapVisibility in map-basemap.test.ts; this file pins the toggle wiring
// that feeds it.
let mapModule: typeof import('../src/map');

// The clock is 12:10Z, so the newest published frame is 11:40Z (30 min
// publish backoff, floored to the 10-min grid) and rolls to 11:50Z at 12:20Z.
const GOES_EAST_1140 = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';
const GOES_EAST_1150 = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/2026-05-04T11:50:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';
const HIMAWARI_1140 = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/Himawari_AHI_Band13_Clean_Infrared/default/2026-05-04T11:40:00Z/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';
const METEOSAT_1100 = 'https://realearth.ssec.wisc.edu/api/image?products=Met11-SEVIRI-FD-BAND09-enh_20260504_110000&x={x}&y={y}&z={z}';
const METEOSAT_LINE = 'IR · Meteosat-11 · frame 11:00 UTC · ~70m old · misses low cloud';

const DAILY_BADGE = 'Imagery: 2026-05-03 daily · ~1 day old';

function click(id: string): void {
  document.getElementById(id)!.dispatchEvent(new Event('click'));
}

function pressed(id: string): string | null {
  return document.getElementById(id)!.getAttribute('aria-pressed');
}

function badge(): string {
  const node = document.querySelector('.map-imagery-date');
  if (!node) return '';
  const rows = [...node.querySelectorAll('.map-imagery-date-row')];
  if (rows.length > 0) return rows.map((row) => row.textContent ?? '').join('\n');
  return node.textContent ?? '';
}

function legendRowsStack(badgeHtml: string): { firstBottom: number; secondTop: number; rowCount: number } {
  const output = execFileSync('bun', ['-e', `
    const { readFileSync } = require('node:fs');
    const { chromium } = require('playwright');
    const css = readFileSync(process.env.LEGEND_CSS, 'utf8');
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.LEGEND_CHROME,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run'],
    });
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent('<!doctype html><style>' + css + '</style><div class="map-legend"><div class="map-legend-panel">' + process.env.LEGEND_BADGE + '</div></div>', { waitUntil: 'domcontentloaded' });
    const box = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('.map-imagery-date-row'));
      const first = rows[0] ? rows[0].getBoundingClientRect() : null;
      const second = rows[1] ? rows[1].getBoundingClientRect() : null;
      return { firstBottom: first ? first.bottom : 0, secondTop: second ? second.top : 0, rowCount: rows.length };
    });
    await browser.close();
    console.log(JSON.stringify(box));
  `], {
    encoding: 'utf8',
    env: {
      ...process.env,
      LEGEND_BADGE: badgeHtml,
      LEGEND_CSS: resolve('src/style.css'),
      LEGEND_CHROME: chromiumExecutablePath(),
    },
  });
  const line = output.trim().split('\n').at(-1) ?? '';
  return JSON.parse(line) as { firstBottom: number; secondTop: number; rowCount: number };
}

function irTiles(source = 'geo-ir-meteosat-0'): string[][] {
  return renderedMap().tilesSetOn(source);
}

function owned(id: string, upstream: string): string {
  return `geo-ir://${id}/{z}/{x}/{y}?u=${encodeURIComponent(upstream)}`;
}

function coveringNow() {
  return renderedMap().coveringTiles({ tileSize: 256, maxzoom: 6, roundZoom: true }).map((tile) => ({
    z: tile.canonical.z,
    x: tile.canonical.x,
    y: tile.canonical.y,
    wrap: tile.wrap,
  }));
}

function ownedTiles(sourceKey: string) {
  return coveringNow().filter((tile) => geoIRSourceForCoveringTile(tile)?.id === sourceKey);
}

function filled(template: string, tile: { z: number; x: number; y: number }): string {
  return template.replaceAll('{z}', String(tile.z)).replaceAll('{x}', String(tile.x)).replaceAll('{y}', String(tile.y));
}

function tileEvent(sourceId: string, frameUrl: string, state: 'loaded' | 'errored', sourceKey: string, index = 0, wrap = ownedTiles(sourceKey)[index]?.wrap ?? 0) {
  const tile = ownedTiles(sourceKey)[index];
  if (!tile) throw new Error(`no visible tile ${index} for ${sourceKey}`);
  const url = filled(frameUrl, tile);
  return {
    sourceId,
    requestUrl: frameUrl,
    error: state === 'errored' ? { url } : undefined,
    tile: { state, tileID: { canonical: { z: tile.z, x: tile.x, y: tile.y }, wrap } },
  };
}

async function flushReconcile(): Promise<void> {
  await Promise.resolve();
}

async function failOwned(sourceId: string, sourceKey: string, template: string): Promise<void> {
  const tiles = ownedTiles(sourceKey);
  tiles.forEach((_tile, index) => {
    renderedMap().fire('error', tileEvent(sourceId, template, 'errored', sourceKey, index));
  });
  await flushReconcile();
}

async function showRendered(
  sourceId: string,
  tiles: { z: number; x: number; y: number; wrap: number }[],
  template: string,
): Promise<void> {
  const { beginGeoIRAttempt } = await import('../src/tile-precache');
  for (const tile of tiles) {
    beginGeoIRAttempt(sourceId, tile.z, tile.x, tile.y, tile.wrap, filled(template, tile));
    renderedMap().fire('data', {
      sourceId,
      tile: { state: 'loaded', tileID: { canonical: { z: tile.z, x: tile.x, y: tile.y }, wrap: tile.wrap } },
    });
  }
  await flushReconcile();
}

function panTo(lng: number, lat: number): void {
  renderedMap().viewBounds = null;
  renderedMap().center = { lng, lat };
  renderedMap().fire('moveend');
}

function stubMapFetches(): void {
  stubArtifactFetch({ 'passes.json': [], 'track.json': TRACK_FIXTURE });
  const artifacts = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const frame = /\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\//.exec(url);
    if (url.includes('Band13_Clean_Infrared') && frame?.[1]) {
      const published = Date.parse(frame[1]) <= Date.now() - 30 * 60_000;
      return new Response(null, { status: published ? 200 : 404 });
    }
    if (url.includes('/api/latest')) {
      const product = new URL(url).searchParams.get('products') ?? '';
      return new Response(JSON.stringify({ [product]: '20260504.110000' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return artifacts(input, init);
  });
}

async function settleIr(): Promise<void> {
  for (let step = 0; step < 40; step += 1) await Promise.resolve();
}

/** map.ts reads the IR pref at import, so a persisted session needs a fresh
 *  module graph loaded after the pref is stored. */
async function importWithStoredPrefs(prefs: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(prefs)) localStorage.setItem(key, value);
  vi.resetModules();
  const mapDouble = await import('./maplibre-double');
  mapDouble.resetMaplibreDouble();
  mapDouble.setRecordedZoom(5);
  mapModule = await import('../src/map');
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-04T12:10:00Z'));
  buildMapDock();
  stubMapFetches();
  vi.resetModules();
  resetMaplibreDouble();
  setRecordedZoom(5);
  mapModule = await import('../src/map');
});

afterEach(() => {
  setRecordedZoom(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('Feature C, live IR overlay', () => {
  it('ships the IR layer hidden and never re-points the geo-ir source until the button is pressed (R5)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    expect(map.getLayer('geo-ir-meteosat-0-layer')?.layout).toEqual({ visibility: 'none' });
    expect(map.visibilityOf('geo-ir-meteosat-0-layer')).toBe('none');
    expect(irTiles()).toEqual([]);
    click('toggle-ir');
    await settleIr();
    expect(map.visibilityOf('geo-ir-meteosat-0-layer')).toBe('visible');
    expect(irTiles()).toEqual([[owned('meteosat-0', METEOSAT_1100)]]);
  });

  it('opens with IR on only when opd-map-ir-visible is exactly "1"', async () => {
    await importWithStoredPrefs({ 'opd-map-ir-visible': 'true' });
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('none');
    expect(pressed('toggle-ir')).toBe('false');
    expect((await import('../src/map/features/basemap')).readIrVisible()).toBe(false);

    await importWithStoredPrefs({ 'opd-map-ir-visible': '1' });
    await mapModule.renderMap(MANIFEST_FIXTURE);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('visible');
    expect(pressed('toggle-ir')).toBe('true');
    expect((await import('../src/map/features/basemap')).readIrVisible()).toBe(true);
  });

  it('turning IR on turns the daily clouds off, and turning clouds on turns IR off', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    const state = () => ({
      ir: pressed('toggle-ir'),
      clouds: pressed('toggle-clouds'),
      irPref: localStorage.getItem('opd-map-ir-visible'),
      cloudsPref: localStorage.getItem('opd-map-clouds-visible'),
      'geo-ir-meteosat-0-layer': map.visibilityOf('geo-ir-meteosat-0-layer'),
      'gibs-clouds-layer': map.visibilityOf('gibs-clouds-layer'),
      'esri-imagery-layer': map.visibilityOf('esri-imagery-layer'),
      'carto-dark-layer': map.visibilityOf('carto-dark-layer'),
    });
    expect(state()).toEqual({
      ir: 'false',
      clouds: 'true',
      irPref: null,
      cloudsPref: null,
      'geo-ir-meteosat-0-layer': 'none',
      'gibs-clouds-layer': 'visible',
      'esri-imagery-layer': 'none',
      'carto-dark-layer': 'visible',
    });
    click('toggle-ir');
    await settleIr();
    expect(state()).toEqual({
      ir: 'true',
      clouds: 'false',
      irPref: '1',
      cloudsPref: '0',
      'geo-ir-meteosat-0-layer': 'visible',
      'gibs-clouds-layer': 'none',
      'esri-imagery-layer': 'none',
      'carto-dark-layer': 'visible',
    });
    click('toggle-clouds');
    expect(state()).toEqual({
      ir: 'false',
      clouds: 'true',
      irPref: '0',
      cloudsPref: '1',
      'geo-ir-meteosat-0-layer': 'none',
      'gibs-clouds-layer': 'visible',
      'esri-imagery-layer': 'none',
      'carto-dark-layer': 'visible',
    });
  });

  it('panning with IR off fetches nothing; panning with IR on re-points the source at the covering satellite (R5)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    panTo(-75, 0);
    expect(irTiles()).toEqual([]);
    expect(badge()).toBe(DAILY_BADGE);
    click('toggle-ir');
    await settleIr();
    expect(irTiles('geo-ir-goes-east')).toEqual([[owned('goes-east', GOES_EAST_1140)]]);
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('visible');
    panTo(140, 0);
    await settleIr();
    expect(irTiles('geo-ir-himawari')).toEqual([[owned('himawari', HIMAWARI_1140)]]);
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('none');
    expect(renderedMap().visibilityOf('geo-ir-himawari-layer')).toBe('visible');
    expect(badge()).toBe('IR · Himawari · frame 11:40 UTC · ~30m old · misses low cloud');
  });

  it('hides the raster in a no-coverage gap and says so in the badge, instead of blank or stale tiles (R7)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('visible');
    renderedMap().viewBounds = { west: -2, south: 82, east: 2, north: 85 };
    renderedMap().fire('moveend');
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('none');
    expect(pressed('toggle-ir')).toBe('true');
    expect(badge()).toBe('IR: no geostationary coverage here');
    expect(irTiles()).toEqual([[owned('meteosat-0', METEOSAT_1100)]]);
    panTo(-75, 0);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('none');
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('visible');
    expect(irTiles()).toEqual([[owned('meteosat-0', METEOSAT_1100)]]);
    expect(irTiles('geo-ir-goes-east')).toEqual([[owned('goes-east', GOES_EAST_1140)]]);
  });

  it('badges a GIBS satellite with its frame age and the low-cloud caveat (R3/R9, Codex #1)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().center = { lng: -75, lat: 0 };
    click('toggle-ir');
    await settleIr();
    expect(badge()).toBe('IR · GOES-East · frame 11:40 UTC · ~30m old · misses low cloud');
  });

  it('serves Meteosat from the resolved RealEarth frame and badges that time', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    expect(irTiles()).toEqual([[owned('meteosat-0', METEOSAT_1100)]]);
    expect(badge()).toBe(METEOSAT_LINE);
  });

  it('badges LIVE now under a scrubbed view, never as a forecast for the scrubbed time (Codex #2)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    mapModule.setLookahead(360, false);
    expect(badge()).toBe('IR · Meteosat-11 · frame 11:00 UTC · ~70m old · LIVE now (not the scrubbed time) · misses low cloud');
    mapModule.setLookahead(0, false);
    expect(badge()).toBe(METEOSAT_LINE);
  });

  it('a persisted IR-on session badges the covering satellite on first paint, not a false no-coverage flash (Codex #3)', async () => {
    await importWithStoredPrefs({ 'opd-map-ir-visible': '1' });
    await mapModule.renderMap(MANIFEST_FIXTURE);
    await settleIr();
    expect(badge()).toBe(METEOSAT_LINE);
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('visible');
    expect(irTiles()).toEqual([[owned('meteosat-0', METEOSAT_1100)]]);
  });

  it('advances the frame on the 10-min rollover from the ticker, with no pan (Codex #1)', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().center = { lng: -75, lat: 0 };
    click('toggle-ir');
    await settleIr();
    expect(irTiles('geo-ir-goes-east')).toEqual([[owned('goes-east', GOES_EAST_1140)]]);
    vi.advanceTimersByTime(8 * 60_000);
    await settleIr();
    expect(irTiles('geo-ir-goes-east')).toEqual([[owned('goes-east', GOES_EAST_1140)]]);
    expect(badge()).toBe('IR · GOES-East · frame 11:40 UTC · ~38m old · misses low cloud');
    vi.advanceTimersByTime(2 * 60_000);
    await settleIr();
    expect(irTiles('geo-ir-goes-east')).toEqual([[owned('goes-east', GOES_EAST_1140)], [owned('goes-east', GOES_EAST_1150)]]);
    expect(badge()).toBe('IR · GOES-East · frame 11:50 UTC · ~30m old · misses low cloud');
  });

  it('stays healthy while tiles are in flight, then goes down only once every owned request for the frame has failed', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().fire('idle');
    expect(badge()).toBe(DAILY_BADGE);
    click('toggle-ir');
    await settleIr();
    renderedMap().fire('idle');
    expect(badge()).toBe(METEOSAT_LINE);
    await failOwned('geo-ir-meteosat-0', 'meteosat-0', METEOSAT_1100);
    expect(badge()).toBe('IR · Meteosat-11 · feed unavailable');
    await showRendered('geo-ir-meteosat-0', ownedTiles('meteosat-0').slice(0, 1), METEOSAT_1100);
    expect(badge()).toBe(METEOSAT_LINE);
    renderedMap().fire('idle');
    expect(badge()).toBe(METEOSAT_LINE);
  });

  it('marks a source down after a pan into tiles that 404, without waiting for the map to idle', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    const westLine = 'IR · GOES-West · frame 11:40 UTC · ~30m old · misses low cloud';
    map.viewBounds = { west: -150, south: -5, east: -140, north: 5 };
    click('toggle-ir');
    await settleIr();
    const leftBehind = tileEvent('geo-ir-goes-west', GOES_EAST_1140, 'errored', 'goes-west');
    map.viewBounds = { west: -128, south: -5, east: -108, north: 5 };
    map.fire('moveend');
    await settleIr();
    map.fire('error', leftBehind);
    expect(badge()).toContain(westLine);
    expect(badge()).not.toContain('feed unavailable');
    await failOwned('geo-ir-goes-west', 'goes-west', GOES_EAST_1140);
    expect(badge()).toContain('IR · GOES-West · feed unavailable');
    await showRendered('geo-ir-goes-west', ownedTiles('goes-west').slice(0, 1), GOES_EAST_1140);
    expect(badge()).toContain(westLine);
    expect(badge()).not.toContain('feed unavailable');
    map.fire('error', tileEvent('geo-ir-goes-west', GOES_EAST_1140, 'errored', 'goes-west', 1));
    expect(badge()).not.toContain('feed unavailable');
  });

  it('opens a 390px view on the owners of the tiles MapLibre requests', async () => {
    const mapEl = document.getElementById('map')!;
    Object.defineProperty(mapEl, 'clientWidth', { configurable: true, value: 390 });
    Object.defineProperty(mapEl, 'clientHeight', { configurable: true, value: 700 });
    setRecordedZoom(null);
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const zoom = initialZoomForViewport(390);
    const independent = mercatorCoveringTiles({
      width: 390,
      height: 700,
      lng: renderedMap().center.lng,
      lat: renderedMap().center.lat,
      zoom,
    });
    click('toggle-ir');
    await settleIr();
    expect(renderedMap().coveringOptions.some((options) => (
      options.tileSize === 256 && options.maxzoom === 6 && options.roundZoom === true
    ))).toBe(true);
    expect(renderedMap().coveringTiles({ tileSize: 256, maxzoom: 6, roundZoom: true }).map((tile) => ({
      z: tile.canonical.z,
      x: tile.canonical.x,
      y: tile.canonical.y,
      wrap: tile.wrap,
    }))).toEqual(independent);
    expect(independent.some((tile) => tile.z === 2)).toBe(true);
    expect(independent.some((tile) => tile.z === 0)).toBe(false);
    for (const id of ['goes-west', 'goes-east', 'meteosat-0', 'meteosat-iodc', 'himawari'] as const) {
      const wanted = independent.some((tile) => geoIRSourceForCoveringTile(tile)?.id === id);
      expect(renderedMap().visibilityOf(`geo-ir-${id}-layer`)).toBe(wanted ? 'visible' : 'none');
    }
  });

  it('counts a tile that loads during a drag, before moveend', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    map.viewBounds = { west: -150, south: -2, east: -140, north: 2 };
    click('toggle-ir');
    await settleIr();
    await failOwned('geo-ir-goes-west', 'goes-west', GOES_EAST_1140);
    expect(badge()).toContain('feed unavailable');
    await showRendered('geo-ir-goes-west', ownedTiles('goes-west').slice(0, 1), GOES_EAST_1140);
    expect(badge()).toContain('frame 11:40 UTC');
    expect(badge()).not.toContain('feed unavailable');
  });

  it('keeps a loaded world copy when the other copy 404s', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    map.viewBounds = { west: -137.4, south: -0.4, east: -136.6, north: 0.4 };
    click('toggle-ir');
    await settleIr();
    await showRendered('geo-ir-goes-west', ownedTiles('goes-west'), GOES_EAST_1140);
    for (const tile of ownedTiles('goes-west')) {
      map.fire('error', {
        sourceId: 'geo-ir-goes-west',
        error: { url: filled(GOES_EAST_1140, tile) },
        tile: { state: 'errored', tileID: { canonical: { z: tile.z, x: tile.x, y: tile.y }, wrap: tile.wrap === 0 ? 1 : 0 } },
      });
    }
    await flushReconcile();
    expect(badge()).toContain('frame 11:40 UTC');
    expect(badge()).not.toContain('feed unavailable');
  });

  it('keeps the new frame when a late 500 still names the previous request', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -76, south: -0.4, east: -74, north: 0.4 };
    click('toggle-ir');
    await settleIr();
    renderedMap().fire('data', tileEvent('geo-ir-goes-east', GOES_EAST_1140, 'loaded', 'goes-east'));
    vi.advanceTimersByTime(10 * 60_000);
    await settleIr();
    expect(badge()).toContain('frame 11:50 UTC');
    for (const tile of ownedTiles('goes-east')) {
      renderedMap().fire('error', {
        sourceId: 'geo-ir-goes-east',
        error: { url: filled(GOES_EAST_1140, tile) },
        source: { tiles: [GOES_EAST_1150] },
        tile: { state: 'errored', tileID: { canonical: { z: tile.z, x: tile.x, y: tile.y }, wrap: tile.wrap } },
      });
    }
    await flushReconcile();
    expect(badge()).toContain('frame 11:50 UTC');
    expect(badge()).not.toContain('feed unavailable');
  });

  it('stays healthy when a 200 body never decodes, and goes down only on the decode failure', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    renderedMap().fire('idle');
    expect(badge()).toBe(METEOSAT_LINE);
    await failOwned('geo-ir-meteosat-0', 'meteosat-0', METEOSAT_1100);
    expect(badge()).toBe('IR · Meteosat-11 · feed unavailable');
    await showRendered('geo-ir-meteosat-0', ownedTiles('meteosat-0').slice(0, 1), METEOSAT_1100);
    expect(badge()).toBe(METEOSAT_LINE);
  });

  it('marks the source down on a real 404 when no parent or child is left to draw', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    const { createGeoIRTileHandler } = await import('../src/map/adapters/maplibre/geo-ir-tiles');
    const handler = createGeoIRTileHandler(async () => new Response(null, { status: 404, statusText: 'Not Found' }));
    for (const tile of ownedTiles('meteosat-0')) {
      const url = `geo-ir://meteosat-0/${tile.z}/${tile.x}/${tile.y}?u=${encodeURIComponent(METEOSAT_1100)}`;
      await expect(handler({ url }, new AbortController())).rejects.toMatchObject({ status: 404 });
    }
    renderedMap().fire('idle');
    await flushReconcile();
    expect(badge()).toBe('IR · Meteosat-11 · feed unavailable');
  });

  it('drops a 404 once a new attempt for that tile has started', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    await failOwned('geo-ir-meteosat-0', 'meteosat-0', METEOSAT_1100);
    expect(badge()).toBe('IR · Meteosat-11 · feed unavailable');
    const { beginGeoIRAttempt } = await import('../src/tile-precache');
    for (const tile of ownedTiles('meteosat-0')) {
      beginGeoIRAttempt('geo-ir-meteosat-0', tile.z, tile.x, tile.y, tile.wrap, filled(METEOSAT_1100, tile));
    }
    renderedMap().fire('idle');
    await flushReconcile();
    expect(badge()).toBe(METEOSAT_LINE);
  });

  it('ignores an error that carries no request URL', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -76, south: -0.4, east: -74, north: 0.4 };
    click('toggle-ir');
    await settleIr();
    vi.advanceTimersByTime(10 * 60_000);
    await settleIr();
    expect(badge()).toContain('frame 11:50 UTC');
    const tile = ownedTiles('goes-east')[0];
    if (!tile) throw new Error('no GOES-East tile');
    renderedMap().fire('error', {
      sourceId: 'geo-ir-goes-east',
      source: { tiles: [GOES_EAST_1150] },
      tile: { state: 'errored', tileID: { canonical: { z: tile.z, x: tile.x, y: tile.y }, wrap: tile.wrap } },
    });
    await flushReconcile();
    expect(badge()).toContain('frame 11:50 UTC');
    expect(badge()).not.toContain('feed unavailable');
  });

  it('keeps a fetch failure that arrived during a drag after the view settles', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    map.viewBounds = { west: -150, south: -2, east: -140, north: 2 };
    click('toggle-ir');
    await settleIr();
    map.moving = true;
    map.viewBounds = { west: -128, south: -2, east: -118, north: 2 };
    await failOwned('geo-ir-goes-west', 'goes-west', GOES_EAST_1140);
    map.moving = false;
    map.fire('moveend');
    await flushReconcile();
    expect(badge()).toContain('feed unavailable');
  });

  it('treats an empty 200 as missing even though the cache marks the tile loaded', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    const { createGeoIRTileHandler } = await import('../src/map/adapters/maplibre/geo-ir-tiles');
    const handler = createGeoIRTileHandler(async () => new Response(new ArrayBuffer(0), { status: 200 }));
    const tiles = ownedTiles('meteosat-0');
    for (const tile of tiles) {
      const url = `geo-ir://meteosat-0/${tile.z}/${tile.x}/${tile.y}?u=${encodeURIComponent(METEOSAT_1100)}`;
      const result = await handler({ url }, new AbortController());
      expect(result.data.byteLength).toBe(0);
    }
    renderedMap().fire('idle');
    await flushReconcile();
    expect(badge()).toBe('IR · Meteosat-11 · feed unavailable');
  });

  it('marks a later view down when its tiles 500 after an earlier view had decoded', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    map.viewBounds = { west: -150, south: -5, east: -140, north: 5 };
    click('toggle-ir');
    await settleIr();
    await showRendered('geo-ir-goes-west', ownedTiles('goes-west'), GOES_EAST_1140);
    expect(badge()).toContain('frame 11:40 UTC');
    map.viewBounds = { west: -128, south: -5, east: -108, north: 5 };
    map.fire('moveend');
    await settleIr();
    await failOwned('geo-ir-goes-west', 'goes-west', GOES_EAST_1140);
    expect(badge()).toContain('feed unavailable');
  });

  it('shows the satellite that owns the seam tile', async () => {
    setRecordedZoom(6);
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -106.8, south: -1, east: -106.2, north: 1 };
    click('toggle-ir');
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-goes-west-layer')).toBe('none');
    expect(badge()).toContain('GOES-East');
    expect(badge()).not.toContain('GOES-West');
  });

  it('keeps a source healthy when a pan stays on tiles that already loaded', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    map.viewBounds = { west: -140, south: -5, east: -120, north: 5 };
    click('toggle-ir');
    await settleIr();
    map.fire('data', tileEvent('geo-ir-goes-west', GOES_EAST_1140, 'loaded', 'goes-west'));
    expect(badge()).toContain('GOES-West');
    map.viewBounds = { west: -139, south: -4, east: -121, north: 4 };
    map.fire('moveend');
    map.fire('idle');
    expect(badge()).toContain('frame 11:40 UTC');
    expect(badge()).not.toContain('feed unavailable');
  });

  it('the dock button is shipped inactive in index.html and reflects the IR state once bound', async () => {
    // A template fragment stays inert, so the document's scripts and
    // stylesheets are parsed but never fetched.
    const shippedDocument = document.createElement('template');
    shippedDocument.innerHTML = await readFile(resolve(__dirname, '../index.html'), 'utf-8');
    const shipped = shippedDocument.content.querySelector('#toggle-ir');
    expect(shipped?.tagName).toBe('BUTTON');
    expect(shipped?.classList.contains('active')).toBe(false);

    await mapModule.renderMap(MANIFEST_FIXTURE);
    const button = document.getElementById('toggle-ir')!;
    expect([pressed('toggle-ir'), button.classList.contains('active')]).toEqual(['false', false]);
    click('toggle-ir');
    expect([pressed('toggle-ir'), button.classList.contains('active')]).toEqual(['true', true]);
  });

  it('help and attribution name Meteosat, with no stale GOES/Himawari-only claim', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().sources.get('geo-ir-meteosat-0')?.spec.attribution).toBe(
      'Live IR: <a href="https://earthdata.nasa.gov">NASA GIBS</a> (GOES-East, GOES-West, Himawari) + <a href="https://realearth.ssec.wisc.edu">SSEC RealEarth</a> (Meteosat-11, Meteosat IODC)',
    );
    openHelpModal();
    const help = document.querySelector('.help-body')?.textContent ?? '';
    expect(help).toContain('Meteosat IODC');
    expect(help).toContain('at once');
    expect(help).not.toContain('blank over Europe/Africa');
  });

  it('draws every GEO IR source whose win band meets a view that crosses a seam', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -130, south: -10, east: -80, north: 10 };
    click('toggle-ir');
    await settleIr();
    const map = renderedMap();
    expect(map.visibilityOf('geo-ir-goes-west-layer')).toBe('visible');
    expect(map.visibilityOf('geo-ir-goes-east-layer')).toBe('visible');
    expect(irTiles('geo-ir-goes-west')[0]?.[0]).toContain('GOES-West_ABI_Band13_Clean_Infrared');
    expect(irTiles('geo-ir-goes-east')[0]?.[0]).toContain('GOES-East_ABI_Band13_Clean_Infrared');
    const west = map.sources.get('geo-ir-goes-west')?.spec.bounds as number[];
    const east = map.sources.get('geo-ir-goes-east')?.spec.bounds as number[];
    expect(west[0]).toBeLessThanOrEqual(-120);
    expect(west[2]).toBeGreaterThanOrEqual(-120);
    expect(west[2]).toBeLessThan(-90);
    expect(east[0]).toBeLessThanOrEqual(-90);
    expect(east[2]).toBeGreaterThanOrEqual(-90);
    expect(east[0]).toBeGreaterThan(-120);
  });

  it('gives an overlap to the source with the lower view angle', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    click('toggle-ir');
    await settleIr();
    const show = (lng: number, lat: number) => {
      renderedMap().viewBounds = { west: lng - 0.4, south: lat - 0.4, east: lng + 0.4, north: lat + 0.4 };
      renderedMap().fire('moveend');
    };
    show(-90, 0);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-goes-west-layer')).toBe('none');
    expect(badge()).toContain('GOES-East');
    expect(badge()).not.toContain('GOES-West');
    show(-120, 0);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-goes-west-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('none');
    show(30, 0);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-meteosat-iodc-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('none');
    show(10, 0);
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-meteosat-0-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-meteosat-iodc-layer')).toBe('none');
  });

  it('keeps the other sources up when one feed is down and says so', async () => {
    stubArtifactFetch({ 'passes.json': [], 'track.json': TRACK_FIXTURE });
    const artifacts = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('GOES-East_ABI_Band13_Clean_Infrared')) return new Response(null, { status: 404 });
      if (url.includes('Band13_Clean_Infrared')) {
        const frame = /\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\//.exec(url)?.[1];
        const published = !!frame && Date.parse(frame) <= Date.now() - 30 * 60_000;
        return new Response(null, { status: published ? 200 : 404 });
      }
      return artifacts(input, init);
    });
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -130, south: -10, east: -80, north: 10 };
    click('toggle-ir');
    await settleIr();
    expect(renderedMap().visibilityOf('geo-ir-goes-west-layer')).toBe('visible');
    expect(renderedMap().visibilityOf('geo-ir-goes-east-layer')).toBe('none');
    expect(badge()).toContain('IR · GOES-West · frame 11:40 UTC · ~30m old');
    expect(badge()).toContain('IR · GOES-East · feed unavailable');
  });

  it('lists each in-view source in the legend with its name, frame time, and age', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    renderedMap().viewBounds = { west: -130, south: -10, east: -80, north: 10 };
    click('toggle-ir');
    await settleIr();
    const lines = [
      'IR · GOES-West · frame 11:40 UTC · ~30m old · misses low cloud',
      'IR · GOES-East · frame 11:40 UTC · ~30m old · misses low cloud',
    ];
    const rows = [...document.querySelectorAll<HTMLElement>('.map-imagery-date-row')];
    expect(rows.map((row) => row.textContent)).toEqual(lines);
    const badgeHtml = document.querySelector('.map-imagery-date')?.outerHTML ?? '';
    const stacked = legendRowsStack(badgeHtml);
    expect(stacked.rowCount).toBe(2);
    expect(stacked.secondTop).toBeGreaterThanOrEqual(stacked.firstBottom);
    expect(stacked.firstBottom).toBeGreaterThan(0);
  }, 20_000);
});
