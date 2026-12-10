import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Page, type Route } from 'playwright';

import { gibsIRProbeTimes } from '../src/tile-precache';
import { chromiumExecutablePath } from './chromium-executable';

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
    passes: { path: 'passes.json', sha256: '', bytes: 2 },
    track: { path: 'track.json', sha256: '', bytes: 2 },
    top5: { path: 'top5.json', sha256: '', bytes: 2 },
    top_24h: { path: 'top_24h.json', sha256: '', bytes: 2 },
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

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function reapDevServer(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
    try { process.kill(-pid, 'SIGTERM'); }
    catch { clearTimeout(timer); finish(); }
  });
}

async function appIsServing(origin: string): Promise<boolean> {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(1_500) });
    if (!response.ok) return false;
    const html = await response.text();
    return html.includes('<title>SNAP (SNAP\'s Not an Astro Photographer)</title>') && html.includes('id="tab-map"');
  } catch {
    return false;
  }
}

async function startFrontend(): Promise<{ origin: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    'bun',
    [resolve(frontendRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: frontendRoot, env: { ...process.env, BROWSER: 'none' }, stdio: 'ignore', detached: true },
  );
  const origin = `http://127.0.0.1:${port}`;
  const stop = () => reapDevServer(child);
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const deadline = Date.now() + 30_000;
  let serving = false;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`frontend dev server exited ${child.exitCode ?? child.signalCode}`);
      }
      serving = await appIsServing(origin);
      if (serving) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    if (spawnError) throw spawnError;
    if (!serving) throw new Error('frontend dev server did not start');
  } catch (error) {
    await stop();
    throw error;
  }
  return { origin, stop };
}

function tileQuery(url: string): { z: string | null; x: string | null } {
  const parsed = new URL(url);
  return { z: parsed.searchParams.get('z'), x: parsed.searchParams.get('x') };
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
  if (parsed.pathname === '/passes.json' || parsed.pathname === '/top5.json' || parsed.pathname === '/top_24h.json' || parsed.pathname === '/cupola_windows.json') {
    await route.fulfill({ json: [] });
    return;
  }
  if (parsed.pathname === '/track.json') {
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
  const fail = (gibs && url.includes('GOES-East_ABI') && !url.includes('opdProbe=1'))
    || (realearthImage && url.includes('Met8-SEVIRI'));
  const status = fail ? 404 : 200;
  requests.push({ url, status });
  await route.fulfill(fail
    ? { status: 404, body: '' }
    : { status: 200, contentType: 'image/png', body: PNG });
}

async function openIr(page: Page, origin: string, center: [number, number]): Promise<void> {
  await page.addInitScript((fixed: number) => {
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
  }, gateMs);
  await page.goto(`${origin}/?e2e`);
  await page.locator('#tab-map').click();
  await page.waitForFunction(() => {
    const map = (window as unknown as { __opdMap?: { isStyleLoaded?: () => boolean } }).__opdMap;
    return map?.isStyleLoaded?.() === true;
  });
  await page.evaluate((at) => {
    const follow = document.getElementById('toggle-follow-iss');
    if (follow?.getAttribute('aria-pressed') === 'true') follow.click();
    const map = (window as unknown as { __opdMap: { jumpTo: (camera: { center: number[]; zoom: number }) => void } }).__opdMap;
    map.jumpTo({ center: at, zoom: 3 });
  }, center);
  await page.evaluate(() => {
    const ir = document.getElementById('toggle-ir');
    if (ir && ir.getAttribute('aria-pressed') !== 'true') ir.click();
  });
}

async function waitUntilHandled(page: Page, matches: (response: { url: () => string; status: () => number }) => boolean): Promise<void> {
  await page.waitForResponse((response) => matches(response), { timeout: 20_000 });
  const settled = await page.evaluate(() => new Promise<boolean>((resolve) => {
    const map = (window as unknown as {
      __opdMap: { on: (event: string, listener: () => void) => void; triggerRepaint: () => void };
    }).__opdMap;
    let finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      resolve(ok);
    };
    map.on('idle', () => finish(true));
    const started = performance.now();
    const pump = () => {
      if (finished) return;
      if (performance.now() - started > 10_000) {
        finish(false);
        return;
      }
      map.triggerRepaint();
      requestAnimationFrame(pump);
    };
    pump();
  }));
  expect(settled).toBe(true);
}

describe('GEO IR ownership gate in Chrome', () => {
  let origin = '';
  let stop = async (): Promise<void> => undefined;

  beforeAll(async () => {
    const server = await startFrontend();
    origin = server.origin;
    stop = server.stop;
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
      await page.route('**/*', (route) => fulfillIr(route, requests));
      const handled = waitUntilHandled(page, (response) => {
        const tile = tileQuery(response.url());
        return response.url().includes(`products=${iodcProduct}`) && tile.z === '4' && tile.x === '9' && response.status() === 404;
      });
      await openIr(page, origin, [33.75, 0]);
      await handled;
      const ideal = requests.filter((item) => {
        if (!item.url.includes(`products=${iodcProduct}`)) return false;
        const tile = tileQuery(item.url);
        return tile.z === '4' && tile.x === '9';
      });
      expect(ideal.length).toBeGreaterThan(0);
      expect(ideal.every((item) => item.status === 404)).toBe(true);
      const parent = requests.filter((item) => {
        if (!item.url.includes(`products=${iodcProduct}`)) return false;
        const tile = tileQuery(item.url);
        return tile.z === '3' && tile.x === '4';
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
      await page.route('**/*', (route) => fulfillIr(route, requests));
      const handled = waitUntilHandled(page, (response) => (
        response.url().includes('GOES-East_ABI')
        && response.url().includes(westFrame)
        && /\/4\/\d+\/3\.png/.test(response.url())
        && response.status() === 404
      ));
      await openIr(page, origin, [-101.25, 0]);
      await handled;
      await page.waitForFunction((stamp) => {
        const text = document.querySelector('.map-imagery-date')?.textContent ?? '';
        return text.split(/IR · /).some((row) => row.startsWith('GOES-West') && row.includes(stamp));
      }, westStamp, { timeout: 20_000 });
      const text = await page.locator('.map-imagery-date').innerText();
      const west = text.split(/IR · /).find((row) => row.startsWith('GOES-West'));
      expect(west).toContain(westStamp);
      const ownedParent = requests.filter((item) => item.url.includes('GOES-West_ABI') && item.url.includes(westFrame) && /\/3\/\d+\/1\.png/.test(item.url));
      expect(ownedParent.length).toBeGreaterThan(0);
      const foreignParent = requests.filter((item) => item.url.includes('GOES-East_ABI') && /\/3\/\d+\/1\.png/.test(item.url));
      expect(foreignParent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
