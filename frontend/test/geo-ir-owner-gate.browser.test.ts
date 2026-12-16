import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Page, type Route } from 'playwright';

import { gibsIRProbeTimes } from '../src/tile-precache';
import { dispatchAdapterTransport } from './adapter-transport';
import { chromiumExecutablePath } from './chromium-executable';
import { geoIrFixtureFails } from './geo-ir-owner-gate-fixture';
import { viteBoundPort } from './geo-ir-owner-gate-port';

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function gateHour(now: Date): { stamp: string; iso: string; version: string } {
  const pad = (value: number) => String(value).padStart(2, '0');
  const year = now.getUTCFullYear();
  const month = pad(now.getUTCMonth() + 1);
  const day = pad(now.getUTCDate());
  const hour = pad(now.getUTCHours());
  return {
    stamp: `${year}${month}${day}.${hour}0000`,
    iso: `${year}-${month}-${day}T${hour}:00:00Z`,
    version: `${year}${month}${day}T${hour}0000Z`,
  };
}

const gate = gateHour(new Date());
const gateMs = Date.parse(gate.iso);
const westFrame = gibsIRProbeTimes(gateMs)[0] ?? '';
const westStamp = `frame ${westFrame.slice(11, 16)} UTC`;
const iodcProduct = `Met8-SEVIRI-FD-BAND09-enh_${gate.stamp.slice(0, 8)}_${gate.stamp.slice(9)}`;

const MANIFEST = {
  version: gate.version,
  generated_at: gate.iso,
  tle_epoch: gate.iso,
  cloud_composite_hour: gate.iso,
  target_data_version: 'v1',
  build_version: '2.0.0.0',
  freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
  artifacts: {
    passes: { path: 'v/fixture/passes.json', sha256: '', bytes: 2 },
    track: { path: 'v/fixture/track.json', sha256: '', bytes: 2 },
    top5: { path: 'v/fixture/top5.json', sha256: '', bytes: 2 },
    top_24h: { path: 'v/fixture/top_24h.json', sha256: '', bytes: 2 },
  },
};

const TRACK = {
  iss_polynomial: {
    start: gate.iso,
    duration_seconds: 5400,
    lat_coeffs: [0, 0],
    lon_coeffs: [0, 0],
    polynomial_order: 1,
  },
  track_points: [[0, 0, 0]],
  tle_epoch: gate.iso,
  tle_age_hours: 1,
  tle_freshness_factor: 1,
};

type Fulfilled = { url: string; status: number };

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function childAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && typeof child.pid === 'number' && groupAlive(child.pid);
}

async function reapDevServer(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const signal = (name: NodeJS.Signals) => {
    try { process.kill(-pid, name); } catch { /* the group is already gone */ }
  };
  if (!groupAlive(pid)) return;
  signal('SIGTERM');
  const termDeadline = performance.now() + 2_000;
  while (performance.now() < termDeadline) {
    if (!groupAlive(pid)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  signal('SIGKILL');
  const killDeadline = performance.now() + 1_000;
  while (performance.now() < killDeadline) {
    if (!groupAlive(pid)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  if (groupAlive(pid)) throw new Error(`dev server process group ${pid} is still alive`);
}

const START_BUDGET_MS = 32_000;

function reportedPort(child: ChildProcess, deadline: number): Promise<number> {
  return new Promise((resolvePort, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error('vite did not report a port'))),
      Math.max(0, deadline - performance.now()),
    );
    const take = (chunk: Buffer) => {
      buffer += chunk.toString();
      const port = viteBoundPort(buffer);
      if (port === null) return;
      finish(() => resolvePort(port));
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.once('error', (error) => finish(() => reject(error)));
    child.once('exit', (code) => finish(() => reject(new Error(`vite exited ${code} before reporting a port`))));
  });
}

async function startFrontend(registerStop: (stop: () => Promise<void>) => void): Promise<string> {
  const deadline = performance.now() + START_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - performance.now());
  const marker = `opd-gate-${randomUUID()}`;
  const markerPath = resolve(frontendRoot, 'public', marker);
  await writeFile(markerPath, marker);
  const child: ChildProcess = spawn(
    'bun',
    [resolve(frontendRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '0'],
    { cwd: frontendRoot, env: { ...process.env, BROWSER: 'none', FORCE_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  const stop = async () => {
    try {
      await reapDevServer(child);
    } finally {
      await rm(markerPath, { force: true });
    }
  };
  registerStop(stop);
  try {
    const port = await reportedPort(child, deadline);
    const origin = `http://127.0.0.1:${port}`;
    let marked = false;
    while (performance.now() < deadline) {
      if (!childAlive(child)) throw new Error('frontend dev server exited before the marker responded');
      const fetchBudget = Math.min(1_500, remaining());
      if (fetchBudget <= 0) break;
      try {
        const response = await dispatchAdapterTransport(`${origin}/${marker}`, { signal: AbortSignal.timeout(fetchBudget) });
        marked = response.ok && (await response.text()) === marker;
      } catch {
        marked = false;
      }
      if (marked && childAlive(child)) break;
      const pause = Math.min(100, remaining());
      if (pause <= 0) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, pause));
    }
    if (!marked || !childAlive(child)) throw new Error('frontend dev server did not serve its marker');
    return origin;
  } catch (error) {
    await stop();
    throw error;
  }
}

function realEarthTile(url: string): { z: string | null; x: string | null; y: string | null; product: string | null } {
  const parsed = new URL(url);
  return {
    z: parsed.searchParams.get('z'),
    x: parsed.searchParams.get('x'),
    y: parsed.searchParams.get('y'),
    product: parsed.searchParams.get('products'),
  };
}

function gibsTile(url: string): { z: string; y: string; x: string } | null {
  const match = /\/(\d+)\/(\d+)\/(\d+)\.png/.exec(url);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return { z: match[1], y: match[2], x: match[3] };
}

async function fulfillIr(route: Route, requests: Fulfilled[]): Promise<void> {
  const url = route.request().url();
  const parsed = new URL(url);
  if (parsed.hostname === 'realearth.ssec.wisc.edu' && parsed.pathname.startsWith('/api/latest')) {
    const product = parsed.searchParams.get('products') ?? '';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ [product]: gate.stamp }),
    });
    return;
  }
  if (parsed.pathname === '/manifest.json') {
    await route.fulfill({ json: MANIFEST });
    return;
  }
  if (parsed.pathname === '/v/fixture/passes.json' || parsed.pathname === '/v/fixture/top5.json' || parsed.pathname === '/v/fixture/top_24h.json' || parsed.pathname === '/cupola_windows.json') {
    await route.fulfill({ json: [] });
    return;
  }
  if (parsed.pathname === '/v/fixture/track.json') {
    await route.fulfill({ json: TRACK });
    return;
  }
  if (parsed.pathname === '/status.json') {
    await route.fulfill({ json: { last_run: gate.iso, tick_minutes: 30, tle_age_hours: 1, tle_freshness_factor: 1, cloud_source: 'gibs', cloud_composite_hour: gate.iso, target_count: 0, pass_count: 0, version: 'gate', build_version: 'gate' } });
    return;
  }
  if (parsed.hostname !== 'realearth.ssec.wisc.edu' && parsed.pathname.startsWith('/api/')) {
    if (parsed.pathname === '/api/browser/session') {
      await route.fulfill({ json: { ok: true, profile: { name: 'gate', displayName: 'Gate' } } });
      return;
    }
    await route.fulfill({ json: { ok: true } });
    return;
  }
  const gibs = parsed.hostname === 'gibs.earthdata.nasa.gov' && url.includes('Band13_Clean_Infrared');
  const realearthImage = parsed.hostname === 'realearth.ssec.wisc.edu' && parsed.pathname.startsWith('/api/image');
  if (!gibs && !realearthImage) {
    if (/\.(png|jpe?g|webp)$/.test(parsed.pathname) || url.includes('/MapServer/tile/')) {
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      return;
    }
    await route.continue();
    return;
  }
  const fail = geoIrFixtureFails(url, iodcProduct, westFrame);
  const status = fail ? 404 : 200;
  await route.fulfill(fail
    ? { status: 404, body: '' }
    : { status: 200, contentType: 'image/png', body: PNG });
  requests.push({ url, status });
}

function freezeDate(fixed: number): void {
  const NativeDate = Date;
  function FrozenDate(this: unknown, ...args: unknown[]) {
    const called = args.length === 0 ? [fixed] : args;
    return Reflect.construct(NativeDate, called, new.target ?? NativeDate);
  }
  FrozenDate.now = () => fixed;
  FrozenDate.parse = NativeDate.parse;
  FrozenDate.UTC = NativeDate.UTC;
  FrozenDate.prototype = NativeDate.prototype;
  (window as unknown as { Date: DateConstructor }).Date = FrozenDate as unknown as DateConstructor;
}

async function prepareMap(page: Page, origin: string, center: [number, number], zoom = 3): Promise<void> {
  await page.clock.install({ time: new Date(gate.iso) });
  await page.clock.resume();
  await page.addInitScript(freezeDate, gateMs);
  await page.goto(`${origin}/?e2e`);
  await page.locator('#tab-map').click();
  await page.waitForFunction(() => {
    const map = (window as unknown as { __opdMap?: { isStyleLoaded?: () => boolean } }).__opdMap;
    const follow = document.getElementById('toggle-follow-iss');
    return map?.isStyleLoaded?.() === true && follow?.hasAttribute('aria-pressed');
  });
  await page.evaluate(({ at, zoom: cameraZoom }) => {
    const follow = document.getElementById('toggle-follow-iss');
    if (follow?.getAttribute('aria-pressed') === 'true') follow.click();
    const map = (window as unknown as { __opdMap: { jumpTo: (camera: { center: number[]; zoom: number }) => void } }).__opdMap;
    map.jumpTo({ center: at, zoom: cameraZoom });
  }, { at: center, zoom });
  // Style readiness precedes the app's controls, and jumpTo schedules a new
  // tile cover. Finish that render before the 404s can race a cover change.
  await settle(page);
  const pose = await page.evaluate(() => {
    const map = (window as unknown as {
      __opdMap: {
        getCenter: () => { lng: number; lat: number };
        getZoom: () => number;
        isMoving: () => boolean;
        areTilesLoaded: () => boolean;
      };
    }).__opdMap;
    const { lng, lat } = map.getCenter();
    return {
      follow: document.getElementById('toggle-follow-iss')?.getAttribute('aria-pressed'),
      moving: map.isMoving(), loaded: map.areTilesLoaded(), lng, lat, zoom: map.getZoom(),
    };
  });
  expect(pose).toEqual({ follow: 'false', moving: false, loaded: true, lng: center[0], lat: center[1], zoom });
  await page.evaluate(freezeDate, gateMs);
}

async function enableIr(page: Page): Promise<void> {
  const arm = performance.now() + 15_000;
  let armed = false;
  while (performance.now() < arm) {
    armed = await page.evaluate(() => {
      const ir = document.getElementById('toggle-ir');
      if (ir && ir.getAttribute('aria-pressed') !== 'true') ir.click();
      return ir?.getAttribute('aria-pressed') === 'true';
    });
    if (armed) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  if (!armed) throw new Error('IR toggle did not arm');
}

function watchResponse(page: Page, matches: (response: { url: () => string; status: () => number }) => boolean, mark: (place: number) => void, place: { next: number }): Promise<void> {
  return page.waitForResponse((response) => {
    if (!matches({ url: () => response.url(), status: () => response.status() })) return false;
    place.next += 1;
    mark(place.next);
    return true;
  }, { timeout: 20_000 }).then(() => undefined);
}

async function openThen(page: Page, origin: string, center: [number, number], arm: (page: Page) => Promise<void>[], zoom = 3): Promise<void> {
  await prepareMap(page, origin, center, zoom);
  await Promise.all([...arm(page), enableIr(page)]);
}

async function settle(page: Page): Promise<void> {
  const settled = await page.evaluate(() => new Promise<boolean>((resolve) => {
    const map = (window as unknown as {
      __opdMap: {
        on: (event: string, listener: () => void) => void;
        off: (event: string, listener: () => void) => void;
        triggerRepaint: () => void;
      };
    }).__opdMap;
    let finished = false;
    const onIdle = () => finish(true);
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      map.off('idle', onIdle);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 10_000);
    map.on('idle', onIdle);
    const pump = () => {
      if (finished) return;
      map.triggerRepaint();
      setTimeout(pump, 50);
    };
    pump();
  }));
  expect(settled).toBe(true);
}

describe('GEO IR ownership gate in Chrome', () => {
  let origin = '';
  let stop = async (): Promise<void> => undefined;

  beforeAll(async () => {
    origin = await startFrontend((next) => { stop = next; });
  }, 40_000);

  afterAll(async () => {
    await stop();
  });

  it('requests an IODC z4/x9 upstream 404 and does not fetch the Meteosat parent', async () => {
    const requests: Fulfilled[] = [];
    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath(),
      args: ['--no-sandbox', '--enable-webgl', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      const attempts: string[] = [];
      page.on('request', (request) => { attempts.push(request.url()); });
      await page.route('**/*', (route) => fulfillIr(route, requests));
      const place = { next: 0 };
      let childAt = 0;
      let parentAt = 0;
      await openThen(page, origin, [56.25, -11], (armed) => [
        watchResponse(armed, (response) => {
          const tile = realEarthTile(response.url());
          return response.status() === 404 && tile.product === iodcProduct && tile.z === '4' && tile.x === '10' && tile.y === '8';
        }, (at) => { childAt = at; }, place),
        watchResponse(armed, (response) => {
          const tile = realEarthTile(response.url());
          return response.status() === 200 && tile.product === iodcProduct && tile.z === '3' && tile.x === '5' && tile.y === '4';
        }, (at) => { parentAt = at; }, place),
      ]);
      expect(childAt).toBeGreaterThan(0);
      expect(parentAt).toBeGreaterThan(childAt);
      await settle(page);
      const ideal = requests.filter((item) => {
        const tile = realEarthTile(item.url);
        return tile.product === iodcProduct && tile.z === '4' && tile.y === '8' && (tile.x === '9' || tile.x === '10');
      });
      expect(ideal.filter((item) => realEarthTile(item.url).x === '9').length).toBeGreaterThan(0);
      expect(ideal.filter((item) => realEarthTile(item.url).x === '10').length).toBeGreaterThan(0);
      expect(ideal.every((item) => item.status === 404)).toBe(true);
      const owned = requests.filter((item) => {
        const tile = realEarthTile(item.url);
        return item.status === 200 && tile.product === iodcProduct && tile.z === '3' && tile.x === '5' && tile.y === '4';
      });
      expect(owned.length).toBeGreaterThan(0);
      const parent = attempts.filter((url) => {
        const tile = realEarthTile(url);
        return tile.product === iodcProduct && tile.z === '3' && tile.x === '4' && tile.y === '4';
      });
      expect(parent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it('keeps the GOES-West frame timestamp at the seam', async () => {
    const requests: Fulfilled[] = [];
    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath(),
      args: ['--no-sandbox', '--enable-webgl', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      const attempts: string[] = [];
      page.on('request', (request) => { attempts.push(request.url()); });
      await page.route('**/*', (route) => fulfillIr(route, requests));
      const place = { next: 0 };
      let childAt = 0;
      let parentAt = 0;
      await openThen(page, origin, [-78.75, -11], (armed) => [
        watchResponse(armed, (response) => {
          const tile = gibsTile(response.url());
          return response.status() === 404 && response.url().includes('GOES-East_ABI') && response.url().includes(westFrame) && !response.url().includes('opdProbe=1') && tile?.z === '4' && tile.y === '8' && tile.x === '4';
        }, (at) => { childAt = at; }, place),
        watchResponse(armed, (response) => {
          const tile = gibsTile(response.url());
          return response.status() === 200 && response.url().includes('GOES-East_ABI') && response.url().includes(westFrame) && tile?.z === '3' && tile.y === '4' && tile.x === '2';
        }, (at) => { parentAt = at; }, place),
      ]);
      expect(childAt).toBeGreaterThan(0);
      expect(parentAt).toBeGreaterThan(childAt);
      await page.waitForFunction((stamp) => {
        const text = document.querySelector('.map-imagery-date')?.textContent ?? '';
        return text.split(/IR · /).some((row) => row.startsWith('GOES-West') && row.includes(stamp));
      }, westStamp, { timeout: 20_000 });
      const text = await page.locator('.map-imagery-date').textContent() ?? '';
      const west = text.split(/IR · /).find((row) => row.startsWith('GOES-West'));
      expect(west ?? '').toContain(westStamp);
      await settle(page);
      const child = requests.filter((item) => {
        const tile = gibsTile(item.url);
        return item.url.includes('GOES-East_ABI') && item.url.includes(westFrame) && tile?.z === '4' && tile.y === '8' && (tile.x === '3' || tile.x === '4');
      });
      expect(child.filter((item) => gibsTile(item.url)?.x === '3').length).toBeGreaterThan(0);
      expect(child.filter((item) => gibsTile(item.url)?.x === '4').length).toBeGreaterThan(0);
      expect(child.every((item) => item.status === 404)).toBe(true);
      const owned = requests.filter((item) => {
        const tile = gibsTile(item.url);
        return item.status === 200 && item.url.includes('GOES-East_ABI') && item.url.includes(westFrame) && tile?.z === '3' && tile.y === '4' && tile.x === '2';
      });
      expect(owned.length).toBeGreaterThan(0);
      const foreignParent = attempts.filter((url) => {
        const tile = gibsTile(url);
        return url.includes('GOES-East_ABI') && tile?.z === '3' && tile.y === '4' && tile.x === '1';
      });
      expect(foreignParent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
