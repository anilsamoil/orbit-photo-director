import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { installAdapterTransport } from './adapter-transport';
import { bundledMapRecovery, devSourcePath, loadMapModule } from '../src/main';
import { chromiumExecutablePath } from './chromium-executable';
import { MANIFEST_FIXTURE, TRACK_FIXTURE } from './maplibre-double';

const ORBIT_MANIFEST = {
  ...MANIFEST_FIXTURE,
  artifacts: {
    ...MANIFEST_FIXTURE.artifacts,
    top5: { path: 'v/fixture/top5.json', sha256: '', bytes: 2 },
    status: { path: 'v/fixture/status.json', sha256: '', bytes: 2 },
  },
};
const ORBIT_STATUS = {
  last_run: '2026-05-04T12:00:00Z',
  tick_minutes: 30,
  tle_age_hours: 0,
  tle_freshness_factor: 1,
  cloud_source: 'gibs',
  cloud_composite_hour: '2026-05-04T11:00:00Z',
  target_count: 0,
  pass_count: 0,
  version: 'fixture',
  build_version: 'fixture',
};
const ORBIT_SESSION = JSON.stringify({
  ok: true,
  profile: { name: 'anil', displayName: 'Anil' },
  profiles: [{ name: 'anil', displayName: 'Anil' }],
  targets: [],
  entries: [],
});

const devModule = vi.hoisted(() => ({ url: '' }));

vi.mock('../src/map-import', async () => {
  const actual = await vi.importActual<typeof import('../src/map-import')>('../src/map-import');
  return {
    ...actual,
    mapModuleUrl: () => devModule.url,
  };
});

function moduleUnderBase(): string {
  return new URL('src/map.ts', new URL(import.meta.env.BASE_URL, 'http://127.0.0.1:5173/')).href;
}

describe('dev map retry', () => {
  beforeEach(() => {
    devModule.url = moduleUnderBase();
  });

  it('treats a base-prefixed dev module as source and a production asset as bundled', () => {
    expect(devSourcePath('http://127.0.0.1:5173/orbit/src/map.ts', '/orbit/')).toBe(true);
    expect(devSourcePath('http://127.0.0.1:5173/src/map.ts', '/')).toBe(true);
    expect(devSourcePath('http://127.0.0.1:5173/assets/map.js', '/')).toBe(false);
    expect(bundledMapRecovery(true, 'http://127.0.0.1:5173/assets/map.js')).toBe(true);
    expect(bundledMapRecovery(false, 'http://127.0.0.1:5173/assets/map.js')).toBe(true);
    expect(bundledMapRecovery(false, 'http://127.0.0.1:5173/orbit/src/map.ts', '/orbit/')).toBe(false);
    expect(bundledMapRecovery(false, null)).toBe(false);
  });

  it('retries a dev module URL through the live import', async () => {
    const previous = window.location.href;
    window.history.replaceState({}, '', '/orbit/?map-retry=11');
    const seen: string[] = [];
    installAdapterTransport(async (input: string) => {
      seen.push(input);
      return new Response('', { status: 404 });
    });
    expect(devSourcePath('http://127.0.0.1:5173/orbit/src/map.ts')).toBe(false);
    const loaded = await loadMapModule();
    window.history.replaceState({}, '', previous);
    expect(seen).toEqual([]);
    expect(typeof loaded.renderMap).toBe('function');
  });

  it('compiles the loader with a non-root base under the build command', async () => {
    const root = join(__dirname, '..');
    const outDir = await mkdtemp(join(tmpdir(), 'opd-base-'));
    const source = `
      import { build } from 'vite';
      import { resolve } from 'node:path';
      await build({
        configFile: false,
        root: ${JSON.stringify(root)},
        base: '/orbit/',
        mode: 'development',
        logLevel: 'silent',
        build: {
          ssr: true,
          outDir: ${JSON.stringify(outDir)},
          emptyOutDir: true,
          rollupOptions: { input: resolve(${JSON.stringify(root)}, 'src/map-retry-mode.ts') },
        },
      });
    `;
    try {
      await new Promise<void>((resolveRun, rejectRun) => {
        const child = spawn('bun', ['--input-type=module', '-e', source], {
          cwd: root,
          env: { ...process.env, NODE_ENV: 'production' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let err = '';
        child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
        child.on('exit', (code) => {
          if (code === 0) resolveRun();
          else rejectRun(new Error(err || `base build exited ${code}`));
        });
      });
      const files = await readdir(outDir);
      const built = files.find((name) => name.endsWith('map-retry-mode.js'));
      expect(built, files.join(',')).toBeTruthy();
      const printed = await new Promise<string>((resolveRun, rejectRun) => {
        const child = spawn('bun', ['--input-type=module', '-e', `
          const mod = await import(${JSON.stringify(pathToFileURL(join(outDir, built ?? '')).href)});
          console.log(JSON.stringify({
            source: mod.devSourcePath('http://127.0.0.1:5173/orbit/src/map.ts'),
            root: mod.devSourcePath('http://127.0.0.1:5173/src/map.ts'),
            asset: mod.bundledMapRecovery(false, 'http://127.0.0.1:5173/orbit/assets/map.js'),
            dev: mod.bundledMapRecovery(false, 'http://127.0.0.1:5173/orbit/src/map.ts'),
          }));
        `], { cwd: root, env: { ...process.env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
        child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
        child.on('exit', (code) => code === 0 ? resolveRun(out.trim()) : rejectRun(new Error(err || out)));
      });
      const compiled = JSON.parse(printed);
      expect(compiled.source).toBe(true);
      expect(compiled.root).toBe(false);
      expect(compiled.asset).toBe(true);
      expect(compiled.dev).toBe(false);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('runs the built loader from an /orbit/ client build in development mode', async () => {
    const root = join(__dirname, '..');
    const outDir = await mkdtemp(join(tmpdir(), 'opd-orbit-build-'));
    const network: string[] = [];
    const consoleText: string[] = [];
    let server: Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    try {
      await runChild('bun', ['x', 'vite', 'build', '--base', '/orbit/', '--mode', 'development', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'silent'], {
        ...process.env,
        NODE_ENV: 'production',
      }, root);
      const origin = await serveOrbit(outDir, (ready) => { server = ready; });
      browser = await chromium.launch({
        headless: true,
        executablePath: chromiumExecutablePath(),
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(20_000);
      page.on('console', (message) => consoleText.push(`${message.type()}: ${message.text()}`));
      page.on('pageerror', (error) => consoleText.push(`pageerror: ${error.message}`));
      page.on('request', (request) => network.push(request.url()));
      const mapEntryPath = await mapAssetPath(outDir);
      await page.route(`**${mapEntryPath}*`, async (route) => {
        const url = route.request().url();
        if (!url.includes('map-retry=')) {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing' });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: await readBuilt(outDir, mapEntryPath) });
      });
      await page.goto(`${origin}/orbit/?e2e`, { waitUntil: 'domcontentloaded' });
      const retryShown = await page.waitForFunction(() => document.querySelector('#status-banner button')?.textContent === 'Retry', undefined, { timeout: 20000 }).then(() => true, () => false);
      expect(retryShown).toBe(true);
      await page.evaluate(() => document.querySelector<HTMLButtonElement>('#status-banner button')?.click());
      const recovered = await page.waitForFunction(() => {
        const map = (window as unknown as { __opdMap?: unknown }).__opdMap;
        const cleared = sessionStorage.getItem('opd-map-import-retry') == null
          && !new URL(location.href).searchParams.has('map-retry');
        return map != null && document.querySelector('#map .maplibregl-canvas') != null && cleared;
      }, undefined, { timeout: 20000 }).then(() => true, () => false);
      expect(recovered).toBe(true);
      expect(await page.locator('#map .maplibregl-canvas').count()).toBeGreaterThan(0);
      expect(network.some((url) => new URL(url).pathname.startsWith('/orbit/src/'))).toBe(false);
    } catch (error) {
      const sample = network.filter((url) => !url.includes('.woff')).slice(0, 80);
      throw new Error(`${sample.join('\n')}\n${consoleText.slice(-20).join('\n')}\n${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await browser?.close();
      if (server) await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
      await rm(outDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('runs the dev-server loader for /orbit/ when mode is custom and NODE_ENV is production', async () => {
    const root = join(__dirname, '..');
    const port = await freePort();
    const network: string[] = [];
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    const child = spawn('bun', ['x', 'vite', '--base', '/orbit/', '--mode', 'staging', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    try {
      await waitForUrl(`http://127.0.0.1:${port}/orbit/`);
      browser = await chromium.launch({
        headless: true,
        executablePath: chromiumExecutablePath(),
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(20_000);
      await page.route('**/*', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith('/api/')) {
          await route.fulfill({ contentType: 'application/json', body: ORBIT_SESSION });
          return;
        }
        if (path === '/manifest.json') {
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(ORBIT_MANIFEST) });
          return;
        }
        if (path === '/v/fixture/passes.json' || path === '/v/fixture/top5.json') {
          await route.fulfill({ contentType: 'application/json', body: '[]' });
          return;
        }
        if (path === '/v/fixture/track.json') {
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(TRACK_FIXTURE) });
          return;
        }
        if (path === '/v/fixture/status.json') {
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify(ORBIT_STATUS) });
          return;
        }
        await route.continue();
      });
      page.on('request', (request) => network.push(request.url()));
      const sourceSeen = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname === '/orbit/src/map/index.ts' && !url.searchParams.has('map-retry');
      });
      await page.goto(`http://127.0.0.1:${port}/orbit/?map-retry=11&e2e`, { waitUntil: 'domcontentloaded' });
      const sawSource = await sourceSeen.then(() => true, () => false);
      const canvasReady = await page.waitForFunction(() => document.querySelector('#map .maplibregl-canvas') != null, undefined, { timeout: 20000 }).then(() => true, () => false);
      expect(sawSource).toBe(true);
      expect(canvasReady).toBe(true);
      const recovery = network.filter((url) => {
        const parsed = new URL(url);
        return parsed.searchParams.has('map-retry') && parsed.pathname !== '/orbit/' && parsed.pathname !== '/orbit';
      });
      expect(recovery).toEqual([]);
      expect(await page.locator('#map .maplibregl-canvas').count()).toBeGreaterThan(0);
    } catch (error) {
      const sample = network.filter((url) => url.includes('/map') || url.includes('map-retry')).slice(0, 40);
      throw new Error(`${sample.join('\n')}\n${log.slice(-2000)}\n${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await browser?.close();
      await stopChild(child);
    }
  }, 120_000);
});

const ORBIT_MIME: Record<string, string> = {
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

async function mapAssetPath(outDir: string): Promise<string> {
  const html = await readFile(join(outDir, 'index.html'), 'utf8');
  const shell = html.match(/src="(\/orbit\/assets\/[^"]+\.js)"/)?.[1];
  if (!shell) throw new Error('shell missing');
  const shellCode = await readFile(join(outDir, shell.slice('/orbit/'.length)), 'utf8');
  const imported = [...shellCode.matchAll(/import\(["'](\.\/[^"']+\.js)["']\)/g)].map((match) => `/orbit/assets/${match[1]!.slice(2)}`);
  for (const asset of imported) {
    const code = await readFile(join(outDir, asset.slice('/orbit/'.length)), 'utf8');
    if (code.includes('__opdMap')) return asset;
  }
  throw new Error(`map entry missing in ${imported.join(',')}`);
}

function readBuilt(outDir: string, assetPath: string): Promise<Buffer> {
  return readFile(join(outDir, assetPath.replace(/^\/orbit\//, '')));
}

function runChild(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.stdout?.on('data', () => undefined);
    child.on('exit', (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(err || `${command} exited ${code}`));
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      probe.close(() => resolvePort(address.port));
    });
    probe.on('error', rejectPort);
  });
}

function waitForUrl(url: string): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    const started = Date.now();
    const attempt = () => {
      const req = httpRequest(url, (response) => {
        response.resume();
        if ((response.statusCode ?? 500) < 500) resolveReady();
        else retry(new Error(`${url} returned ${response.statusCode}`));
      });
      req.on('error', (error) => retry(error));
      req.end();
    };
    const retry = (error: Error) => {
      if (Date.now() - started > 60_000) rejectReady(error);
      else setTimeout(attempt, 250);
    };
    attempt();
  });
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolveStop) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveStop();
      return;
    }
    child.once('exit', () => resolveStop());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
  });
}

function serveOrbit(outDir: string, retain: (server: Server) => void): Promise<string> {
  return new Promise((resolveOrigin, rejectOrigin) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/manifest.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(ORBIT_MANIFEST));
        return;
      }
      if (path.startsWith('/api/')) {
        res.setHeader('content-type', 'application/json');
        res.end(ORBIT_SESSION);
        return;
      }
      if (path === '/v/fixture/passes.json' || path === '/v/fixture/top5.json') {
        res.setHeader('content-type', 'application/json');
        res.end('[]');
        return;
      }
      if (path === '/v/fixture/track.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(TRACK_FIXTURE));
        return;
      }
      if (path === '/v/fixture/status.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(ORBIT_STATUS));
        return;
      }
      if (path === '/sw.js' || path === '/registerSW.js' || path === '/orbit/sw.js' || path === '/orbit/registerSW.js' || path.startsWith('/workbox-')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('no service worker');
        return;
      }
      const relative = path === '/orbit' || path === '/orbit/' ? 'index.html' : path.startsWith('/orbit/') ? path.slice('/orbit/'.length) : path.replace(/^\//, '');
      const file = join(outDir, relative === '' ? 'index.html' : relative);
      if (!existsSync(file)) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      res.setHeader('content-type', ORBIT_MIME[extname(file)] ?? 'application/octet-stream');
      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
    retain(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolveOrigin(`http://127.0.0.1:${address.port}`);
    });
    server.on('error', rejectOrigin);
  });
}
