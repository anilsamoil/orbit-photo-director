import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { installAdapterTransport } from '../src/host/browser';
import { bundledMapRecovery, devSourcePath, loadMapModule } from '../src/main';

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
});
