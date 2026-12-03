import { describe, expect, it } from 'vitest';

import { chromium, type Page, type Route } from 'playwright';

import { chromiumExecutablePath } from './chromium-executable';

const APP = 'http://127.0.0.1:43147/?e2e';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function tileQuery(url: string): { z: string | null; x: string | null } {
  const parsed = new URL(url);
  return { z: parsed.searchParams.get('z'), x: parsed.searchParams.get('x') };
}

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
  iss_polynomial: { start: '2026-12-03T22:00:00Z', duration_seconds: 5400, lat_coeffs: [0, 0], lon_coeffs: [0, 0], polynomial_order: 1 },
  track_points: [[0, 0, 0]],
  tle_epoch: '2026-12-03T00:00:00Z',
  tle_age_hours: 1,
  tle_freshness_factor: 1,
};

async function fulfillIr(route: Route, requests: string[]): Promise<void> {
  const url = route.request().url();
  const path = new URL(url).pathname;
  if (path === '/manifest.json') {
    await route.fulfill({ json: MANIFEST });
    return;
  }
  if (path === '/passes.json' || path === '/top5.json' || path === '/top_24h.json' || path === '/cupola_windows.json') {
    await route.fulfill({ json: [] });
    return;
  }
  if (path === '/track.json') {
    await route.fulfill({ json: TRACK });
    return;
  }
  if (path === '/status.json') {
    await route.fulfill({
      json: {
        last_run: '2026-12-03T22:00:00Z',
        tick_minutes: 30,
        tle_age_hours: 1,
        tle_freshness_factor: 1,
        cloud_source: 'gibs',
        cloud_composite_hour: '2026-12-03T21:00:00Z',
        target_count: 0,
        pass_count: 0,
        version: 'gate',
        build_version: 'gate',
      },
    });
    return;
  }
  if (path === '/api/browser/session') {
    await route.fulfill({ json: { ok: true, profile: { name: 'gate', displayName: 'Gate' } } });
    return;
  }
  if (path.startsWith('/api/')) {
    await route.fulfill({ json: { ok: true } });
    return;
  }
  if (url.includes('realearth.ssec.wisc.edu/api/latest')) {
    const product = new URL(url).searchParams.get('products') ?? '';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ [product]: '20261203.220000' }),
    });
    return;
  }
  const gibs = url.includes('gibs.earthdata.nasa.gov') && url.includes('Band13_Clean_Infrared');
  const realearth = url.includes('realearth.ssec.wisc.edu/api/image');
  if (!gibs && !realearth) {
    if (/\.(png|jpe?g|webp)$/.test(path) || url.includes('/MapServer/tile/')) {
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
      return;
    }
    await route.continue();
    return;
  }
  requests.push(url);
  const goesEastTile = url.includes('GOES-East_ABI') && !url.includes('opdProbe=1');
  const iodc = url.includes('Met8-SEVIRI');
  const fail = goesEastTile || iodc;
  await route.fulfill(fail
    ? { status: 404, body: '' }
    : { status: 200, contentType: 'image/png', body: PNG });
}

async function openIr(page: Page, center: [number, number]): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('opd-map-ir-visible', '1');
  });
  await page.goto(APP);
  await page.locator('#tab-map').click();
  await page.waitForFunction(() => {
    const map = (window as unknown as { __opdMap?: { jumpTo?: unknown } }).__opdMap;
    return typeof map?.jumpTo === 'function';
  });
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

function legend(page: Page): Promise<string> {
  return page.locator('.map-imagery-date').innerText();
}

describe('GEO IR ownership gate in Chrome', () => {
  it('marks IODC down when z4/x9 404s and does not fetch the Meteosat parent', async () => {
    const requests: string[] = [];
    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath(),
      args: ['--no-sandbox', '--enable-webgl', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      await page.route('**/*', (route) => fulfillIr(route, requests));
      await openIr(page, [33.75, 0]);
      await page.waitForFunction(() => (document.querySelector('.map-imagery-date')?.textContent ?? '').includes('Meteosat IODC · feed unavailable'), undefined, { timeout: 25_000 });
      const text = await legend(page);
      expect(text).toContain('Meteosat IODC');
      expect(text).toContain('feed unavailable');
      const parent = requests.filter((url) => {
        if (!url.includes('Met8-SEVIRI')) return false;
        const { z, x } = tileQuery(url);
        return z === '3' && x === '4';
      });
      expect(parent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it('marks GOES-East down at the seam and does not mark GOES-West down for the ownership 404', async () => {
    const requests: string[] = [];
    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath(),
      args: ['--no-sandbox', '--enable-webgl', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      await page.route('**/*', (route) => fulfillIr(route, requests));
      await openIr(page, [-101.25, 0]);
      await page.waitForFunction(() => (document.querySelector('.map-imagery-date')?.textContent ?? '').includes('GOES-East · feed unavailable'), undefined, { timeout: 20_000 });
      const text = await legend(page);
      const rows = text.split(/IR · /).filter((row) => row.length > 0);
      const east = rows.find((row) => row.startsWith('GOES-East'));
      const west = rows.find((row) => row.startsWith('GOES-West'));
      expect(east).toContain('feed unavailable');
      expect(west).toBeDefined();
      expect(west).not.toContain('feed unavailable');
      const foreignParent = requests.filter((url) => url.includes('GOES-East_ABI') && /\/3\/\d+\/1\.png/.test(url));
      expect(foreignParent).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
