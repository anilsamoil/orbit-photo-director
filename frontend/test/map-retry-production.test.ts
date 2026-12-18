import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium, type Page } from 'playwright';
import ts from 'typescript';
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
  documentUrl: string;
  url: string;
  method: string;
  headers: [string, string][];
  cache: string | null;
  body: string | null;
  signal: boolean;
  aborted: boolean;
};

type NetworkRecord = {
  requestId: string;
  loaderId: string;
  url: string;
  resourceType: string;
  method: string;
  status: number | null;
};

type Preload = { documentUrl: string; url: string; suppressed: boolean };

async function observeMainFrame(page: Page): Promise<NetworkRecord[]> {
  const client = await page.context().newCDPSession(page);
  const { frameTree } = await client.send('Page.getFrameTree');
  const network: NetworkRecord[] = [];
  const pending = new Map<string, NetworkRecord>();
  client.on('Network.requestWillBeSent', (event) => {
    if (event.frameId !== frameTree.frame.id) return;
    const row = {
      requestId: event.requestId,
      loaderId: event.loaderId,
      url: event.request.url,
      resourceType: event.type ?? 'Other',
      method: event.request.method,
      status: null,
    };
    network.push(row);
    pending.set(event.requestId, row);
  });
  client.on('Network.responseReceived', (event) => {
    const row = pending.get(event.requestId);
    if (row && row.loaderId === event.loaderId && row.url === event.response.url) {
      row.status = event.response.status;
    }
  });
  await client.send('Network.enable');
  return network;
}

// Vite's runtime adds a preload just before import(). Keep every other link
// intact, including vendor JS and CSS. A failed preload and import of the
// same URL can coalesce or issue two requests depending on the browser.
async function observeRuntimePreloads(page: Page, entry: string): Promise<void> {
  await page.addInitScript((mapUrl) => {
    const append = HTMLHeadElement.prototype.appendChild;
    const documentUrl = location.href;
    HTMLHeadElement.prototype.appendChild = function <T extends Node>(node: T): T {
      if (node instanceof HTMLLinkElement && (node.rel === 'modulepreload' || (node.rel === 'preload' && node.as === 'script'))) {
        const preloads = JSON.parse(sessionStorage.getItem('opd-preloads') ?? '[]') as Preload[];
        const suppressed = node.href === mapUrl;
        preloads.push({ documentUrl, url: node.href, suppressed });
        sessionStorage.setItem('opd-preloads', JSON.stringify(preloads));
        if (suppressed) return node;
      }
      return append.call(this, node) as T;
    };
  }, entry);
}

function moduleSpecifiers(code: string, fileName: string): { specifier: string; dynamic: boolean }[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const found: { specifier: string; dynamic: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ specifier: node.moduleSpecifier.text, dynamic: false });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) found.push({ specifier: arg.text, dynamic: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function graphUrls(origin: string, outDir: string, start: string, preserved: ReadonlySet<string>, includeDynamic: boolean): string[] {
  const seen = new Set<string>();
  const queue = [new URL(start, origin)];
  while (queue.length > 0) {
    const url = queue.pop()!;
    if (seen.has(url.href) || preserved.has(url.href)) continue;
    if (url.origin !== origin) throw new Error('cross-origin module in the emitted graph');
    seen.add(url.href);
    const code = readFileSync(join(outDir, url.pathname.slice(1)), 'utf8');
    for (const reference of moduleSpecifiers(code, url.pathname)) {
      if (reference.dynamic && !includeDynamic) continue;
      const next = new URL(reference.specifier, url);
      if (next.pathname.startsWith('/assets/') && next.pathname.endsWith('.js')) queue.push(next);
    }
  }
  return [...seen];
}

function tuple(row: NetworkRecord): string {
  return [row.method, row.resourceType, row.url].join(' ');
}

function modulePreloads(html: string): string[] {
  return [...html.matchAll(/<link\b[^>]*>/g)].flatMap((match) => {
    const tag = match[0] ?? '';
    if (!/\brel="modulepreload"/.test(tag)) return [];
    const href = tag.match(/\bhref="([^"]+)"/)?.[1];
    return href ? [href] : [];
  });
}

function withoutMapEntryPreload(html: string, mapEntry: string): { html: string; removed: string[] } {
  const removed: string[] = [];
  const next = html.replace(/<link\b[^>]*>/g, (tag) => {
    if (!/\brel="modulepreload"/.test(tag)) return tag;
    const href = tag.match(/\bhref="([^"]+)"/)?.[1];
    if (!href || new URL(href, 'http://localhost').href !== new URL(mapEntry, 'http://localhost').href) return tag;
    removed.push(href);
    return '';
  });
  return { html: next, removed };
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
    const documentUrl = location.href;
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
        documentUrl,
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

  it('retains distinct query identities and ignores import lookalikes in the emitted graph', async () => {
    const root = await mkdtemp(join(tmpdir(), 'opd-graph-'));
    const origin = 'http://localhost';
    try {
      await mkdir(join(root, 'assets'));
      await writeFile(join(root, 'assets/entry.js'), [
        "import './dep.js?v=1';",
        "export * from './dep.js?v=2';",
        "import('./dep.js?v=3');",
        `const text = "import './lookalike.js'";`,
        "// import './comment.js'",
      ].join('\n'));
      await writeFile(join(root, 'assets/dep.js'), 'export const value = 1;');
      const fixed = [origin + '/assets/entry.js', origin + '/assets/dep.js?v=1', origin + '/assets/dep.js?v=2'];
      const statics = graphUrls(origin, root, '/assets/entry.js', new Set(), false);
      expect(statics.sort()).toEqual(fixed.sort());
      const all = graphUrls(origin, root, '/assets/entry.js', new Set([origin + '/assets/dep.js?v=1']), true);
      expect(all.sort()).toEqual([origin + '/assets/entry.js', origin + '/assets/dep.js?v=2', origin + '/assets/dep.js?v=3'].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('loads the built map through Retry and requests the emitted catalogs', async () => {
    const root = join(__dirname, '..');
    outDir = await mkdtemp(join(tmpdir(), 'opd-dist-'));
    await buildProduction(root, outDir);
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const shellSrc = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    expect(shellSrc).toBeTruthy();
    const shellCode = await readFile(join(outDir, shellSrc!.slice(1)), 'utf8');
    const imported = moduleSpecifiers(shellCode, shellSrc!)
      .filter((row) => row.dynamic)
      .map(({ specifier }) => new URL(specifier, 'http://localhost' + shellSrc))
      .filter((url) => url.origin === 'http://localhost' && url.pathname.endsWith('.js'))
      .map((url) => url.pathname + url.search);
    const assetNames = await readdir(join(outDir, 'assets'));
    let mapEntry = '';
    for (const path of imported) {
      const code = await readFile(join(outDir, new URL(path, 'http://localhost').pathname.slice(1)), 'utf8');
      if (code.includes('__opdMap')) mapEntry = path;
    }
    expect(mapEntry).toMatch(/^\/assets\/.+\.js$/);
    const near = assetNames.find((name) => name.startsWith('label-catalog-') && !name.includes('towns') && name.endsWith('.json'));
    const towns = assetNames.find((name) => name.startsWith('label-catalog-towns-') && name.endsWith('.json'));
    expect(near).toBeTruthy();
    expect(towns).toBeTruthy();

    const servedHtml = withoutMapEntryPreload(html, mapEntry);
    expect(servedHtml.removed).toEqual(modulePreloads(html).filter((href) => href === mapEntry));
    expect(modulePreloads(servedHtml.html)).toEqual(modulePreloads(html).filter((href) => href !== mapEntry));
    const origin = await new Promise<string>((resolve, reject) => {
      server = createServer((req, res) => {
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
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
        if (path === '/' || path === '/index.html') {
          res.setHeader('content-type', MIME['.html'] ?? 'text/html; charset=utf-8');
          res.end(servedHtml.html);
          return;
        }
        const file = join(outDir, path === '/' ? 'index.html' : path);
        if (!existsSync(file)) {
          res.writeHead(404);
          res.end('missing');
          return;
        }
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
    const mapUrl = new URL(mapEntry, origin).href;
    const shellUrl = new URL(shellSrc!, origin).href;
    const preserved = new Set(graphUrls(origin, outDir, shellUrl, new Set(), false));
    const discovered = graphUrls(origin, outDir, mapUrl, preserved, true);
    expect(discovered).toContain(mapUrl);
    expect(discovered.some((url) => url !== mapUrl)).toBe(true);
    try {
      const page = await browser.newPage();
      await installFetchRecorder(page);
      await observeRuntimePreloads(page, mapUrl);
      const network = await observeMainFrame(page);
      // MapLibre waits for visible imagery before Retry clears. Keep the
      // real modules and catalogs on the fixture server, with local rasters.
      const raster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg5+L9DwABWAEegV7pegAAAABJRU5ErkJggg==', 'base64');
      await page.route('https://**/*', async (route) => {
        const url = new URL(route.request().url());
        if ((url.hostname === 'server.arcgisonline.com' && url.pathname.includes('/MapServer/tile/'))
          || (url.hostname === 'gibs.earthdata.nasa.gov' && url.pathname.startsWith('/wmts/'))
          || url.href === 'https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_HMIIC.jpg') {
          return route.fulfill({ contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: raster });
        }
        return route.abort();
      });
      const mapBytes = await readFile(join(outDir, mapEntry.slice(1)));
      await page.route(`**${mapEntry}*`, async (route) => {
        const url = new URL(route.request().url());
        if (!url.searchParams.has('map-retry')) {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing' });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: mapBytes });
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
          && sessionStorage.getItem('opd-map-import-url') == null
          && !new URL(location.href).searchParams.has('map-chunk')
          && !new URL(location.href).searchParams.has('map-retry');
        return map != null && document.querySelector('#map .maplibregl-canvas') != null && cleared;
      }, undefined, { timeout: 20000 });
      const fetches = await page.evaluate(() => (window as unknown as { __opdFetches: FetchRecord[] }).__opdFetches);
      const preloads = await page.evaluate(() => JSON.parse(sessionStorage.getItem('opd-preloads') ?? '[]') as Preload[]);
      for (const hostname of ['server.arcgisonline.com', 'gibs.earthdata.nasa.gov']) {
        expect(network.some((row) => new URL(row.url).hostname === hostname && row.status === 200), hostname).toBe(true);
      }
      const documents = network.filter((row) => row.resourceType === 'Document');
      expect(documents).toHaveLength(3);
      expect(documents.map(tuple)).toEqual([
        `GET Document ${origin}/?e2e`,
        `GET Document ${origin}/?e2e=&u=anil&map-chunk=1`,
        `GET Document ${origin}/?e2e=&u=anil&map-chunk=1&map-retry=${nonce}`,
      ]);
      expect(documents.map((row) => row.status)).toEqual([200, 200, 200]);
      const recordFor = (path: string, retry: boolean): FetchRecord => {
        const url = new URL(path);
        if (retry) url.searchParams.set('map-retry', nonce!);
        return {
          documentUrl: documents[2]!.url,
          url: url.href,
          method: 'GET',
          headers: [],
          cache: 'no-store',
          body: null,
          signal: true,
          aborted: true,
        };
      };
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
      const probes = fetches.filter((row) => new URL(row.url, origin).searchParams.has('map-probe'));
      expect(probes.map((row) => row.url).sort()).toEqual(network.filter((row) => new URL(row.url).searchParams.has('map-probe')).map((row) => row.url).sort());
      const probeShape = {
        origin,
        pathname: mapEntry,
        keys: ['map-probe'],
        method: 'GET',
        headers: [] as [string, string][],
        cache: 'no-store',
        body: null,
        signal: true,
      };
      expect(probes.map((row) => {
        const url = new URL(row.url, origin);
        expect(url.searchParams.get('map-probe')).toMatch(/^\d+$/);
        return {
          origin: url.origin,
          pathname: url.pathname,
          keys: [...url.searchParams.keys()].sort(),
          method: row.method,
          headers: [...row.headers].sort(([left], [right]) => left.localeCompare(right)),
          cache: row.cache,
          body: row.body,
          signal: row.signal,
        };
      })).toEqual([probeShape, probeShape]);
      expect(probes.map((probe) => probe.documentUrl)).toEqual(documents.slice(0, 2).map((row) => row.url));
      const staticPreloads = modulePreloads(servedHtml.html).map((href) => new URL(href, origin).href);
      const profileImports = new Set(imported.filter((path) => path.startsWith('/assets/profile-crud-')).map((path) => new URL(path, origin).href));
      expect(profileImports.size).toBe(1);
      const requiredPreloads = graphUrls(origin, outDir, mapUrl, preserved, false);
      const graphPaths = new Set([...preserved, ...discovered, ...staticPreloads].map((url) => new URL(url).pathname));
      const relevant = network.filter((row) => {
        const url = new URL(row.url);
        return graphPaths.has(url.pathname) || url.searchParams.has('map-probe')
          || (row.resourceType !== 'Document' && url.searchParams.has('map-retry'))
          || (row.resourceType === 'Fetch' && url.pathname.endsWith('.js'));
      });
      const loaders = new Set(documents.map((row) => row.loaderId));
      expect(loaders.size).toBe(3);
      expect(relevant.filter((row) => !loaders.has(row.loaderId))).toEqual([]);
      expect(new Set(relevant.map((row) => row.requestId)).size).toBe(relevant.length);
      expect(network.filter((row) => row.resourceType === 'Script' && new URL(row.url).searchParams.has('map-retry'))).toEqual([]);
      expect(preloads.filter((row) => row.suppressed)).toEqual(documents.slice(0, 2).map((doc) => ({
        documentUrl: doc.url, url: mapUrl, suppressed: true,
      })));
      for (const [index, doc] of documents.entries()) {
        const failed = index < 2;
        const requests = relevant.filter((row) => row.loaderId === doc.loaderId);
        const native = requests.filter((row) => row.resourceType === 'Script' && new URL(row.url).pathname === mapEntry);
        const failure = (row: NetworkRecord) => [tuple(row), row.status];
        expect(native.map(failure)).toEqual(failed ? [[`GET Script ${mapUrl}`, 404]] : []);
        const probe = requests.filter((row) => new URL(row.url).searchParams.has('map-probe'));
        expect(probe.map(failure)).toEqual(failed ? [[`GET Fetch ${probes[index]!.url}`, 404]] : []);
        const runtime = preloads.filter((row) => row.documentUrl === doc.url);
        const preloadUrls = requiredPreloads.filter((url) => !staticPreloads.includes(url));
        expect(runtime.map((row) => row.url).sort()).toEqual(failed ? preloadUrls.sort() : []);
        // Chromium can use one module request for a direct import and its
        // preload (notably profile-crud). Attribute both to the same full URL.
        const roles = new Map<string, string[]>();
        const add = (url: string, role: string) => roles.set(url, [...(roles.get(url) ?? []), role]);
        for (const url of preserved) add(url, 'shell');
        for (const url of profileImports) add(url, 'profile import');
        for (const url of staticPreloads) add(url, 'HTML preload');
        for (const row of runtime) if (!row.suppressed) add(row.url, 'Vite preload');
        if (failed) add(mapUrl, 'native Map');
        const scripts = [...roles.keys()].map((url) => `GET Script ${url}`);
        const reads = failed ? [`GET Fetch ${probes[index]!.url}`] : expected.map((row) => `GET Fetch ${row.url}`);
        expect(requests.map(tuple).sort(), JSON.stringify([...roles])).toEqual([...scripts, ...reads].sort());
        if (!failed) expect(requests.filter((row) => row.resourceType === 'Fetch' && row.status !== 200)).toEqual([]);
      }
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
      const catalogPaths = (): string[] => network.map(({ url }) => new URL(url).pathname).filter((path) => path.includes('/assets/label-catalog'));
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
