import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Page, type Route } from 'playwright';

import { chromiumExecutablePath } from './chromium-executable';

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const MANIFEST = {
  version: '20261203T220000Z',
  generated_at: '2026-12-03T22:00:00Z',
  tle_epoch: '2026-12-03T00:00:00Z',
  cloud_composite_hour: '2026-12-03T21:00:00Z',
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
    start: '2026-12-03T22:00:00Z',
    duration_seconds: 5400,
    lat_coeffs: [0, 0],
    lon_coeffs: [0, 0],
    polynomial_order: 1,
  },
  track_points: [[0, 0, 0]],
  tle_epoch: '2026-12-03T00:00:00Z',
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

async function startFrontend(): Promise<{ origin: string; stop: () => void }> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    'bun',
    ['run', 'dev', '--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: frontendRoot, env: { ...process.env, BROWSER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const origin = `http://127.0.0.1:${port}`;
  await new Promise<void>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error('frontend dev server did not start')), 30_000);
    const watch = (chunk: Buffer) => {
      if (chunk.toString().includes(String(port))) {
        clearTimeout(timer);
        ready();
      }
    };
    child.stdout?.on('data', watch);
    child.stderr?.on('data', watch);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`frontend dev server exited ${code}`));
    });
  });
  return {
    origin,
    stop: () => {
      if (child.pid) child.kill('SIGTERM');
    },
  };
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
      body: JSON.stringify({ [product]: '20261203.220000' }),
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
    await route.fulfill({ json: { last_run: '2026-12-03T22:00:00Z', tick_minutes: 30, tle_age_hours: 1, tle_freshness_factor: 1, cloud_source: 'gibs', cloud_composite_hour: '2026-12-03T21:00:00Z', target_count: 0, pass_count: 0, version: 'gate', build_version: 'gate' } });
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
  await page.addInitScript(() => {
    localStorage.setItem('opd-map-ir-visible', '1');
  });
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
    const ir = document.getElementById('toggle-ir');
    if (ir && ir.getAttribute('aria-pressed') !== 'true') ir.click();
  }, center);
}

describe('GEO IR ownership gate in Chrome', () => {
  let origin = '';
  let stop = (): void => undefined;

  beforeAll(async () => {
    const server = await startFrontend();
    origin = server.origin;
    stop = server.stop;
  }, 40_000);

  afterAll(() => {
    stop();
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
      await openIr(page, origin, [33.75, 0]);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !requests.some((item) => {
        const tile = tileQuery(item.url);
        return item.url.includes('Met8-SEVIRI') && tile.z === '4' && tile.x === '9';
      })) {
        await page.waitForTimeout(200);
      }
      const ideal = requests.filter((item) => {
        if (!item.url.includes('Met8-SEVIRI')) return false;
        const tile = tileQuery(item.url);
        return tile.z === '4' && tile.x === '9';
      });
      expect(ideal.length).toBeGreaterThan(0);
      expect(ideal.every((item) => item.status === 404)).toBe(true);
      const parent = requests.filter((item) => {
        if (!item.url.includes('Met8-SEVIRI')) return false;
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
      await openIr(page, origin, [-101.25, 0]);
      await page.waitForFunction(() => /GOES-West[\s\S]*frame \d{2}:\d{2} UTC/.test(document.querySelector('.map-imagery-date')?.textContent ?? ''), undefined, { timeout: 20_000 });
      const text = await page.locator('.map-imagery-date').innerText();
      const west = text.split(/IR · /).find((row) => row.startsWith('GOES-West'));
      expect(west).toMatch(/frame \d{2}:\d{2} UTC/);
      const foreignParent = requests.filter((item) => item.url.includes('GOES-East_ABI') && /\/3\/\d+\/1\.png/.test(item.url));
      expect(foreignParent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
