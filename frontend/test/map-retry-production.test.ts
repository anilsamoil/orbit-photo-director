import { createReadStream, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, type Request } from 'playwright';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';

import { BUNDLED_ISS_TLE } from '../src/iss-tle';
import { chromiumExecutablePath } from './chromium-executable';
import { MANIFEST_FIXTURE, TRACK_FIXTURE } from './maplibre-double';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

describe('production map Retry', () => {
  let outDir = '';
  let server: Server | null = null;

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  it('loads the built map through Retry and requests the emitted catalogs', async () => {
    const root = join(__dirname, '..');
    outDir = await mkdtemp(join(tmpdir(), 'opd-dist-'));
    await build({
      root,
      mode: 'production',
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    });
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const shellSrc = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    expect(shellSrc).toBeTruthy();
    const shellCode = await readFile(join(outDir, shellSrc!.slice(1)), 'utf8');
    const imported = [...shellCode.matchAll(/import\(["'](\.\/[^"']+\.js)["']\)/g)].map((match) => `/assets/${match[1]!.slice(2)}`);
    const assetNames = await readdir(join(outDir, 'assets'));
    let mapEntry = '';
    for (const path of imported) {
      const code = await readFile(join(outDir, path.slice(1)), 'utf8');
      if (code.includes('__opdMap')) mapEntry = path;
    }
    expect(mapEntry).toMatch(/^\/assets\/.+\.js$/);
    const near = assetNames.find((name) => name.startsWith('label-catalog-') && !name.includes('towns') && name.endsWith('.json'));
    const towns = assetNames.find((name) => name.startsWith('label-catalog-towns-') && name.endsWith('.json'));
    expect(near).toBeTruthy();
    expect(towns).toBeTruthy();

    const served: string[] = [];
    const origin = await new Promise<string>((resolve, reject) => {
      server = createServer((req, res) => {
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const note = (status: number) => served.push(`${status} ${req.url}`);
        if (path === '/manifest.json') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            ...MANIFEST_FIXTURE,
            artifacts: {
              ...MANIFEST_FIXTURE.artifacts,
              top5: { path: 'v/fixture/top5.json', sha256: '', bytes: 2 },
              status: { path: 'v/fixture/status.json', sha256: '', bytes: 2 },
            },
          }));
          return;
        }
        if (path === '/v/fixture/passes.json' || path === '/v/fixture/top5.json') {
          res.setHeader('content-type', 'application/json');
          res.end('[]');
          return;
        }
        if (path === '/v/fixture/status.json') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ last_run: '2026-05-04T12:00:00Z', tick_minutes: 30, tle_age_hours: 0, tle_freshness_factor: 1, cloud_source: 'gibs', cloud_composite_hour: '2026-05-04T11:00:00Z', target_count: 0, pass_count: 0, version: 'fixture', build_version: 'fixture' }));
          return;
        }
        if (path === '/v/fixture/track.json') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ...TRACK_FIXTURE, tle: BUNDLED_ISS_TLE, tle_epoch: '2026-09-27T04:10:50Z' }));
          return;
        }
        if (path === '/sw.js' || path === '/registerSW.js' || path === '/sw-shell.js' || path.startsWith('/workbox-')) {
          note(404);
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('no service worker');
          return;
        }
        if (path.startsWith('/api/')) {
          res.setHeader('content-type', 'application/json');
          const profile = { name: 'anil', displayName: 'Anil' };
          res.end(JSON.stringify({ ok: true, profile, profiles: [profile], targets: [], entries: [] }));
          return;
        }
        const file = join(outDir, path === '/' ? 'index.html' : path);
        if (!existsSync(file)) {
          note(404);
          res.writeHead(404);
          res.end('missing');
          return;
        }
        note(200);
        res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream');
        const stream = createReadStream(file);
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server?.address() as AddressInfo;
        resolve(`http://127.0.0.1:${address.port}`);
      });
      server.on('clientError', (_error, socket) => socket.destroy());
      server.on('error', reject);
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: chromiumExecutablePath(),
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader'],
    });
    const seen: string[] = [];
    let mapFailures = 0;
    try {
      const page = await browser.newPage();
      const mapBytes = await readFile(join(outDir, mapEntry.slice(1)));
      await page.route(`**${mapEntry}*`, async (route) => {
        const url = route.request().url();
        if (!url.includes('map-retry=')) {
          mapFailures += 1;
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing' });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: mapBytes });
      });
      page.on('request', (request: Request) => {
        seen.push(request.url());
      });
      await page.goto(`${origin}/?e2e`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#status-banner button')?.textContent === 'Retry', undefined, { timeout: 20000 });
      const beforeRetry = seen.length;
      await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>('#status-banner button');
        button?.click();
      });
      await page.waitForURL(/map-retry=\d+/, { waitUntil: 'commit', timeout: 20000 });
      await page.waitForFunction(() => {
        const map = (window as unknown as { __opdMap?: unknown }).__opdMap;
        return map != null && document.querySelector('#map .maplibregl-canvas') != null;
      }, undefined, { timeout: 20000 });
      const recovery = seen.slice(beforeRetry).map((url) => new URL(url));
      const shell = recovery.filter((url) => url.pathname === shellSrc);
      const entry = recovery.filter((url) => url.pathname === mapEntry && url.searchParams.has('map-retry'));
      const dependency = recovery.filter((url) => url.pathname.endsWith('.js') && url.pathname !== mapEntry && url.pathname !== shellSrc && url.searchParams.has('map-retry'));
      expect(shell.map((url) => url.pathname)).toContain(shellSrc);
      expect(entry.length).toBeGreaterThan(0);
      expect(dependency.length).toBeGreaterThan(0);
      await page.locator('#tab-iss').click();
      await page.waitForSelector('[data-iss-fov-state="live"]', { timeout: 20000 });
      await page.locator('#tab-iss').focus();
      const catalogPaths = (): string[] => seen.map((url) => new URL(url).pathname).filter((path) => path.includes('/assets/label-catalog'));
      for (let step = 0; step < 60 && !catalogPaths().includes(`/assets/${towns}`); step += 1) {
        await page.keyboard.press('+');
        await page.waitForTimeout(50);
      }
      const catalogs = catalogPaths();
      expect(catalogs).toContain(`/assets/${near}`);
      expect(catalogs).toContain(`/assets/${towns}`);
    } finally {
      await browser.close();
    }
  }, 180_000);
});
