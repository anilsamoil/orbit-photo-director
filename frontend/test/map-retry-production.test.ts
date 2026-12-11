import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, type Page } from 'playwright';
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

type FetchRecord = {
  url: string;
  method: string;
  headers: [string, string][];
  cache: string | null;
  body: string | null;
  signal: boolean;
  aborted: boolean;
};

type NetworkRecord = { url: string; resourceType: string; method: string };

function moduleSpecifiers(code: string): { specifier: string; dynamic: boolean }[] {
  const found: { specifier: string; dynamic: boolean }[] = [];
  for (const match of code.matchAll(/import\s*\(\s*["']([^"']+)["']/g)) found.push({ specifier: match[1] ?? '', dynamic: true });
  for (const match of code.matchAll(/(?:^|[^\w$])import\s*["']([^"']+)["']/g)) found.push({ specifier: match[1] ?? '', dynamic: false });
  for (const match of code.matchAll(/from\s*["']([^"']+)["']/g)) found.push({ specifier: match[1] ?? '', dynamic: false });
  return found.filter((reference) => reference.specifier.length > 0);
}

function graphPaths(origin: string, outDir: string, start: string, preserved: ReadonlySet<string>, includeDynamic: boolean): string[] {
  const seen = new Set<string>();
  const queue = [start];
  const paths: string[] = [];
  while (queue.length > 0) {
    const path = queue.pop() ?? '';
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
    const code = readFileSync(join(outDir, path.slice(1)), 'utf8');
    for (const reference of moduleSpecifiers(code)) {
      if (reference.dynamic && !includeDynamic) continue;
      const next = new URL(reference.specifier, `${origin}${path}`).pathname;
      if (!next.startsWith('/assets/') || !next.endsWith('.js')) continue;
      if (includeDynamic && preserved.has(next)) continue;
      queue.push(next);
    }
  }
  return paths;
}

function modulePreloads(html: string): string[] {
  return [...html.matchAll(/<link\b[^>]*>/g)].flatMap((match) => {
    const tag = match[0] ?? '';
    if (!/\brel="modulepreload"/.test(tag)) return [];
    const href = tag.match(/\bhref="([^"]+)"/)?.[1];
    return href ? [href] : [];
  });
}

function buildProduction(root: string, outDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['x', 'vite', 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'silent'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err || `vite build exited ${code}`));
    });
  });
}

async function installFetchRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const stored = sessionStorage.getItem('opd-fetch-log');
    const records: FetchRecord[] = stored ? JSON.parse(stored) as FetchRecord[] : [];
    const save = () => sessionStorage.setItem('opd-fetch-log', JSON.stringify(records));
    (window as unknown as { __opdFetches?: FetchRecord[] }).__opdFetches = records;
    const native = window.fetch.bind(window);
    const bodyText = (value: BodyInit | null | undefined): string | null => {
      if (value == null) return null;
      if (typeof value === 'string') return value;
      if (value instanceof URLSearchParams) return value.toString();
      return `[${value.constructor?.name || 'body'}]`;
    };
    const carriedBody = async (request: Request | null, init?: RequestInit): Promise<string | null> => {
      if (init && 'body' in init) return bodyText(init.body);
      if (request?.body) return request.clone().text();
      return null;
    };
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = request ? request.url : typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const signal = init && 'signal' in init ? init.signal ?? null : request?.signal ?? null;
      const record: FetchRecord = {
        url,
        method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
        headers: [...new Headers(init?.headers ?? request?.headers).entries()].sort(([left], [right]) => left.localeCompare(right)),
        cache: init?.cache ?? request?.cache ?? null,
        body: null,
        signal: Boolean(signal),
        aborted: false,
      };
      signal?.addEventListener('abort', () => { record.aborted = true; save(); });
      record.body = await carriedBody(request, init);
      records.push(record);
      save();
      return native(input, init);
    };
  });
}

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
    await buildProduction(root, outDir);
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
    const network: NetworkRecord[] = [];
    let mapFailures = 0;
    const preserved = new Set(graphPaths(origin, outDir, shellSrc!, new Set(), false));
    const discovered = graphPaths(origin, outDir, mapEntry, preserved, true);
    expect(discovered.includes(mapEntry)).toBe(true);
    expect(discovered.some((path) => path !== mapEntry)).toBe(true);
    try {
      const page = await browser.newPage();
      await installFetchRecorder(page);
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
      page.on('request', (request) => {
        seen.push(request.url());
        network.push({ url: request.url(), resourceType: request.resourceType(), method: request.method() });
      });
      await page.goto(`${origin}/?e2e`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#status-banner button')?.textContent === 'Retry', undefined, { timeout: 20000 });
      await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>('#status-banner button');
        button?.click();
      });
      await page.waitForURL(/map-retry=\d+/, { waitUntil: 'commit', timeout: 20000 });
      const nonce = new URL(page.url()).searchParams.get('map-retry');
      expect(nonce).toMatch(/^\d+$/);
      await page.waitForFunction(() => {
        const map = (window as unknown as { __opdMap?: unknown }).__opdMap;
        const cleared = sessionStorage.getItem('opd-map-import-retry') == null
          && !new URL(location.href).searchParams.has('map-retry');
        return map != null && document.querySelector('#map .maplibregl-canvas') != null && cleared;
      }, undefined, { timeout: 20000 });
      const fetches = await page.evaluate(() => (window as unknown as { __opdFetches: FetchRecord[] }).__opdFetches);
      const graph = new Set([...preserved, ...discovered]);
      const recordFor = (path: string, retry: boolean): FetchRecord => ({
        url: `${origin}${path}${retry ? `?map-retry=${nonce}` : ''}`,
        method: 'GET',
        headers: [],
        cache: 'no-store',
        body: null,
        signal: true,
        aborted: true,
      });
      const expected = [
        ...[...preserved].map((path) => recordFor(path, false)),
        ...discovered.map((path) => recordFor(path, true)),
      ].sort((left, right) => left.url.localeCompare(right.url));
      const moduleReads = fetches.filter((row) => {
        const url = new URL(row.url, origin);
        return url.pathname.endsWith('.js') && !url.searchParams.has('map-probe');
      }).map((row) => ({ ...row, headers: [...row.headers].sort(([left], [right]) => left.localeCompare(right)) }))
        .sort((left, right) => left.url.localeCompare(right.url));
      expect(moduleReads).toEqual(expected);
      const failedDocuments = 2;
      const probeShape = {
        pathname: mapEntry,
        keys: ['map-probe'],
        method: 'GET',
        headers: [] as [string, string][],
        cache: 'no-store',
        body: null,
        signal: true,
      };
      const probes = fetches.filter((row) => new URL(row.url, origin).searchParams.has('map-probe'));
      expect(probes.map((row) => {
        const url = new URL(row.url, origin);
        expect(url.searchParams.get('map-probe')).toMatch(/^\d+$/);
        return {
          pathname: url.pathname,
          keys: [...url.searchParams.keys()].sort(),
          method: row.method,
          headers: [...row.headers].sort(([left], [right]) => left.localeCompare(right)),
          cache: row.cache,
          body: row.body,
          signal: row.signal,
        };
      })).toEqual([probeShape, probeShape]);
      const documents = network.filter((row) => row.resourceType === 'document');
      expect(documents).toHaveLength(failedDocuments + 1);
      const pathnameOf = (url: string) => new URL(url).pathname;
      expect(network.filter((row) => row.resourceType === 'script' && pathnameOf(row.url) === shellSrc)).toHaveLength(documents.length);
      const nativeMapImports = network.filter((row) => row.resourceType === 'script' && pathnameOf(row.url) === mapEntry && !new URL(row.url).searchParams.has('map-retry'));
      expect(nativeMapImports).toHaveLength(failedDocuments * 2);
      expect(new Set(nativeMapImports.map((row) => pathnameOf(row.url)))).toEqual(new Set([mapEntry]));
      expect(network.filter((row) => row.resourceType === 'script' && pathnameOf(row.url) === mapEntry && new URL(row.url).searchParams.has('map-retry'))).toHaveLength(0);
      const preloads = modulePreloads(html);
      expect(network.filter((row) => preloads.includes(pathnameOf(row.url)))).toHaveLength(preloads.length * documents.length);
      expect(network.filter((row) => {
        const url = new URL(row.url);
        return row.resourceType === 'fetch' && graph.has(url.pathname) && !url.searchParams.has('map-probe');
      }).map((row) => row.url).sort()).toEqual(expected.map((row) => row.url));
      expect(network.filter((row) => new URL(row.url).searchParams.has('map-probe') && row.resourceType === 'fetch' && row.method === 'GET')).toHaveLength(failedDocuments);
      await page.evaluate(async () => {
        const controller = new AbortController();
        await fetch(new Request('/api/browser/session?carried=1', { method: 'POST', body: 'carried-body', signal: controller.signal }));
      });
      const carriedLog = await page.evaluate(() => (window as unknown as { __opdFetches: FetchRecord[] }).__opdFetches);
      const carried = carriedLog.find((row) => row.url.includes('carried=1'));
      expect(carried).toMatchObject({ method: 'POST', body: 'carried-body', signal: true, cache: 'default' });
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
