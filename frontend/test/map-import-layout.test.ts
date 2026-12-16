import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, webkit, type Browser } from 'playwright';
import { transformWithEsbuild } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromiumExecutablePath } from './chromium-executable';

const stylesheet = readFileSync(resolve('src/style.css'), 'utf8');
const html = readFileSync(resolve('index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '');
const source = `${readFileSync(resolve('src/chrome-slots.ts'), 'utf8')}\n${readFileSync(resolve('src/map-chrome.ts'), 'utf8').replace(/^import[^\n]+\n/, '')}`.replace(/\bexport /g, '');

for (const engine of [{ name: 'Chromium', type: chromium }, { name: 'WebKit', type: webkit }]) describe(`map recovery footer ${engine.name}`, () => {
  let browser: Browser;
  let owner: string;
  beforeAll(async () => {
    owner = (await transformWithEsbuild(source, 'chrome-owner.ts', { loader: 'ts', target: 'es2022' })).code;
    browser = await engine.type.launch({ headless: true, ...(engine.name === 'Chromium' ? { executablePath: chromiumExecutablePath() } : {}) });
  });
  afterAll(async () => { await browser?.close(); });

  it.each([
    { width: 402, height: 874, bottom: 34 },
    { width: 874, height: 402, bottom: 21 },
    { width: 834, height: 1210, bottom: 20 },
  ])('keeps Retry and saved-shot actions reachable at $width×$height', async ({ width, height, bottom }) => {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.route('**/*', (route) => route.abort());
      const css = stylesheet.replace(/env\(safe-area-inset-(top|right|bottom|left)(?:\s*,[^)]*)?\)/g, (_, side: string) => `${side === 'bottom' ? bottom : 0}px`);
      await page.setContent(html.replace('</head>', `<style>${css}</style></head>`));
      await page.evaluate(() => {
        document.querySelector('#view')!.className = 'view-map';
        document.querySelector('#map-pane')!.classList.add('active');
        document.querySelector('#status-banner')!.innerHTML = '<p class="banner-copy">Map couldn\'t load</p><div class="banner-actions"><button class="banner-action" id="retry-map">Retry</button></div>';
        document.body.insertAdjacentHTML('beforeend', '<div id="shotlist-bar"><span class="shotlist-count">1 saved shot</span><button class="btn shotlist-add">Add to calendar</button><button class="btn shotlist-clear">Clear</button></div>');
        document.body.classList.add('shotlist-bar-visible');
        const bar = document.querySelector('#shotlist-bar')!;
        document.body.style.setProperty('--recovery-shotlist-height', `${bar.getBoundingClientRect().height}px`);
      });
      await page.addScriptTag({ content: `${owner}\nbindMapChrome();` });
      await page.waitForTimeout(100);
      for (const shots of [true, false]) {
        if (!shots) await page.evaluate(() => {
          document.querySelector<HTMLElement>('#shotlist-bar')!.hidden = true;
          document.body.classList.remove('shotlist-bar-visible');
          document.body.style.setProperty('--recovery-shotlist-height', '0px');
        });
        await page.waitForTimeout(100);
        const boxes = await page.evaluate((shots) => {
          const footer = document.querySelector('#status-banner')!.getBoundingClientRect();
          const bar = document.querySelector('#shotlist-bar')!.getBoundingClientRect();
          const buttons = ['#retry-map', '#map-chrome-toggle', ...(shots ? ['.shotlist-add', '.shotlist-clear'] : [])].map((selector) => {
            const element = document.querySelector(selector)!;
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return { selector, rect: rect.toJSON(), hit: hit === element || !!hit && element.contains(hit) };
          });
          return { footer: footer.toJSON(), bar: bar.toJSON(), buttons };
        }, shots);
        if (shots) expect(boxes.footer.bottom).toBeLessThanOrEqual(boxes.bar.top + 1);
        for (const { selector, rect, hit } of boxes.buttons) {
          expect(rect.width, selector).toBeGreaterThanOrEqual(44);
          expect(rect.height, selector).toBeGreaterThanOrEqual(44);
          expect(rect.top, selector).toBeGreaterThanOrEqual(0);
          expect(rect.bottom, selector).toBeLessThanOrEqual(height - bottom + 1);
          expect(hit, selector).toBe(true);
        }
      }
    } finally { await page.close(); }
  }, 30_000);

  it.each([{ width: 430, height: 400 }, { width: 390, height: 390 }])(
    'tracks the shot bar during resize as actions change at $width×$height',
    async ({ width, height }) => {
      const page = await browser.newPage({ viewport: { width, height } });
      try {
        await page.route('**/*', (route) => route.abort());
        const css = stylesheet.replace(/env\(safe-area-inset-(top|right|bottom|left)(?:\s*,[^)]*)?\)/g, (_, side: string) => side === 'bottom' ? '34px' : '0px');
        await page.setContent(html.replace('</head>', `<style>${css}</style></head>`));
        await page.evaluate(() => {
          document.querySelector('#view')!.className = 'view-map';
          document.querySelector('#map-pane')!.classList.add('active');
          document.querySelector('#status-banner')!.textContent = 'Ready';
          document.body.insertAdjacentHTML('beforeend', '<div id="shotlist-bar"><button class="btn">Clear</button></div>');
          document.body.classList.add('shotlist-bar-visible');
        });
        await page.addScriptTag({ content: `${owner}\nbindMapChrome();` });
        const { initial, compact, restored } = await page.evaluate(async () => {
          const banner = document.getElementById('status-banner')!;
          const bar = document.getElementById('shotlist-bar')!;
          const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const measure = () => ({
            height: bar.getBoundingClientRect().height,
            top: bar.getBoundingClientRect().top,
            bottom: banner.getBoundingClientRect().bottom,
            recorded: parseFloat(document.body.style.getPropertyValue('--recovery-shotlist-height')),
          });
          await frame();
          await frame();
          const initial = measure();
          banner.innerHTML = '<div class="banner-actions"><button class="banner-action">Retry</button></div>';
          window.dispatchEvent(new Event('resize'));
          const compact = measure();
          await frame();
          banner.textContent = 'Ready';
          window.dispatchEvent(new Event('resize'));
          return { initial, compact, restored: measure() };
        });
        expect(initial.recorded).toBe(initial.height);
        expect(compact.height).toBe(78);
        expect(compact.height).toBeLessThan(initial.height);
        expect(compact.bottom).toBe(compact.top);
        expect(compact.recorded).toBe(compact.height);
        expect(restored.height).toBe(initial.height);
        expect(restored.top).toBe(initial.top);
        expect(restored.bottom).toBe(initial.bottom);
        expect(restored.recorded).toBe(restored.height);
      } finally { await page.close(); }
    },
  );
});
