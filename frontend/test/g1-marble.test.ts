import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { chromiumExecutablePath } from './chromium-executable';

describe('g1 standalone entry', () => {
  it('installs the host and requests Blue Marble and Black Marble', async () => {
    const root = resolve(__dirname, '..');
    const entry = resolve(root, 'probe/g1.html');
    const output = await build({
      configFile: false,
      root,
      logLevel: 'silent',
      build: { write: false, rollupOptions: { input: entry } },
    });
    const bundle = Array.isArray(output) ? output[0] : output;
    if (!bundle || !('output' in bundle)) throw new Error('missing g1 bundle');
    const assets = new Map(bundle.output.map((asset) => [asset.fileName, asset.type === 'chunk' ? asset.code : asset.source]));
    const html = bundle.output.find((asset) => asset.type === 'asset' && asset.fileName.endsWith('.html'));
    if (!html || html.type !== 'asset') throw new Error('missing g1 html');
    expect(readFileSync(entry, 'utf8')).toContain('install-browser');
    expect([...assets.values()].some((body) => String(body).includes('plans.v1'))).toBe(true);
    expect(existsSync(chromiumExecutablePath())).toBe(true);
    const browser = await chromium.launch({
      executablePath: chromiumExecutablePath(),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'],
    });
    const marble: string[] = [];
    const seen: string[] = [];
    try {
      const page = await browser.newPage();
      page.on('pageerror', (error) => seen.push(`error ${error.message}`));
      await page.route('**/*', (route) => {
        const url = route.request().url();
        seen.push(url);
        if (url.includes('BlueMarble') || url.includes('VIIRS_Black_Marble')) {
          marble.push(url);
          return route.fulfill({
            contentType: 'image/png',
            body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg5+L9DwABWAEegV7pegAAAABJRU5ErkJggg==', 'base64'),
          });
        }
        const pathname = new URL(url).pathname.replace(/^\//, '');
        const asset = [...assets.entries()].find(([file]) => file === pathname);
        if (pathname.endsWith('.html')) return route.fulfill({ contentType: 'text/html', body: String(html.source) });
        if (asset) {
          const body = asset[1];
          return route.fulfill({
            contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: typeof body === 'string' ? body : Buffer.from(body),
          });
        }
        const file = pathname.split('/').pop() ?? '';
        if (file === 'maplibre-gl-worker.mjs' || file === 'maplibre-gl-shared.mjs') {
          return route.fulfill({ contentType: 'text/javascript', path: resolve(root, 'node_modules/maplibre-gl/dist', file) });
        }
        return route.fulfill({ status: 404, body: '' });
      });
      await page.goto('http://g1.test/probe/g1.html', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.body.textContent?.includes('nasa') || document.body.textContent?.includes('measuring') === false, undefined, { timeout: 20_000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
    } finally {
      await browser.close();
    }
    expect(marble.some((url) => url.includes('BlueMarble')), seen.join('\n')).toBe(true);
    expect(marble.some((url) => url.includes('VIIRS_Black_Marble'))).toBe(true);
  }, 60_000);
});
