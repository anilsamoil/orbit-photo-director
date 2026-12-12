import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { transformWithEsbuild } from 'vite';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { bindLegendDisclosure } from '../src/map-legend';
import { chromiumExecutablePath } from './chromium-executable';
import { closeBrowser, launchTracked, type TrackedBrowser } from './close-browser.mjs';

const css = readFileSync(resolve('src/style.css'), 'utf8');

function mount(expanded = false): HTMLButtonElement {
  document.head.innerHTML = `<style>${css}</style>`;
  document.body.className = '';
  document.body.innerHTML = `
    <main id="view" class="view-map">
      <section id="map-pane" class="pane">
        <div id="map-legend" class="map-legend">
          <button id="map-legend-toggle" class="map-legend-toggle" type="button" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="map-legend-panel">Legend</button>
          <div id="map-legend-panel" class="map-legend-panel">
            <div class="map-legend-rows">
              <span class="map-legend-item">launch</span>
              <span class="map-legend-item">day</span>
              <span class="map-legend-item">twilight</span>
              <span class="map-legend-item">eclipse</span>
            </div>
            <div class="map-imagery-date">Imagery: 2026-05-04 · ~1h old</div>
          </div>
        </div>
      </section>
    </main>
  `;
  return document.getElementById('map-legend-toggle') as HTMLButtonElement;
}

function panelDisplay(): string {
  return getComputedStyle(document.getElementById('map-legend-panel')!).display;
}

describe('map legend disclosure', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('starts collapsed, toggles from the tab, and closes on Escape', () => {
    const button = mount(true);
    bindLegendDisclosure();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBe('map-legend-panel');
    expect(panelDisplay()).toBe('none');
    expect(document.getElementById('map-legend')!.textContent).toContain('launch');
    expect(document.getElementById('map-legend')!.textContent).toContain('eclipse');
    expect(document.querySelector('.map-imagery-date')!.textContent).toBe('Imagery: 2026-05-04 · ~1h old');
    expect(getComputedStyle(button).minHeight).toBe('44px');
    expect(getComputedStyle(button).minWidth).toBe('44px');

    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(panelDisplay()).not.toBe('none');
    expect(document.activeElement).toBe(button);

    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panelDisplay()).toBe('none');

    button.click();
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(button.getAttribute('aria-expanded')).toBe('true');
    button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, repeat: true }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, repeat: true }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.length).toBe(0);
  });

  it('marks the Legend button while an IR warning is the imagery line', async () => {
    const button = mount(false);
    bindLegendDisclosure();
    const badge = document.querySelector('.map-imagery-date') as HTMLElement;
    const dot = () => button.querySelector('.map-legend-warning-dot') as HTMLElement;
    const note = () => document.getElementById('map-legend-warning');
    expect(dot().hidden).toBe(true);
    expect(button.hasAttribute('aria-describedby')).toBe(false);

    const until = async (ready: () => boolean) => {
      const start = Date.now();
      while (!ready() && Date.now() - start < 1000) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    badge.textContent = 'IR · GOES-East · feed unavailable';
    await until(() => dot().hidden === false && note()?.textContent === 'IR · GOES-East · feed unavailable');
    expect(dot().hidden).toBe(false);
    expect(button.getAttribute('aria-describedby')).toBe('map-legend-warning');
    expect(note()?.textContent).toBe('IR · GOES-East · feed unavailable');
    expect(panelDisplay()).toBe('none');
    expect(getComputedStyle(badge).display === 'none' || badge.getBoundingClientRect().width === 0).toBe(true);

    badge.textContent = 'IR · Meteosat-11 · LIVE now (not the scrubbed time) · misses low cloud';
    await until(() => (note()?.textContent ?? '').includes('LIVE now (not the scrubbed time)'));
    expect(dot().hidden).toBe(false);
    expect(note()?.textContent).toContain('LIVE now (not the scrubbed time)');

    badge.textContent = 'Imagery: 2026-05-04 · ~1h old';
    await until(() => dot().hidden === true && note()?.textContent === '');
    expect(dot().hidden).toBe(true);
    expect(button.hasAttribute('aria-describedby')).toBe(false);
    expect(note()?.textContent).toBe('');
  });

  it('keeps the zoom stack inset on a short screen and leaves the legend off that left edge', () => {
    expect(css).toContain('.view-map #map .maplibregl-ctrl-top-left {\n    top: 62px;\n    left: calc(8px + env(safe-area-inset-left, 0px));');
    expect(css).not.toContain('left: calc(8px + env(safe-area-inset-left, 0px) + 52px + 8px)');
    expect(css).toContain('--map-legend-right: calc(var(--map-hide-right) + var(--map-hide-width) + var(--map-corner-gap))');
  });

  it('keeps an opened legend across initial load and collapses on a cached return', () => {
    const button = mount(false);
    bindLegendDisclosure();
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
    expect(button.getAttribute('aria-expanded')).toBe('true');
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panelDisplay()).toBe('none');
  });

  describe('Chromium', () => {
    let session: TrackedBrowser | undefined;
    let page: Page;

    beforeAll(async () => {
      const start = performance.now();
      session = await launchTracked(chromium, { headless: true, executablePath: chromiumExecutablePath() });
      page = await session.browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.setContent(`<!doctype html><body>
        <div id="map-legend" class="map-legend">
          <button id="map-legend-toggle" class="map-legend-toggle" type="button">Legend</button>
          <div class="map-imagery-date">Imagery: 2026-05-04 · ~1h old</div>
        </div>
      </body>`);
      const source = readFileSync(resolve('src/map-legend.ts'), 'utf8').replace('export function bindLegendDisclosure', 'function bindLegendDisclosure');
      const js = (await transformWithEsbuild(source, 'map-legend.ts', { loader: 'ts', target: 'es2022' })).code;
      await page.addScriptTag({ content: `${js}\nbindLegendDisclosure();` });
      console.info('Legend setup ms', Math.round(performance.now() - start));
    }, 5000);

    afterAll(async () => {
      const start = performance.now();
      await closeBrowser(session, 'Legend');
      if (session) {
        const child = session.server.process();
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      }
      console.info('Legend teardown ms', Math.round(performance.now() - start));
    }, 5000);

    it('updates the legend warning from text changes in Chromium', async () => {
      const start = performance.now();
      const warning = (text: string) => page.waitForFunction((expected) => {
        const dot = document.querySelector('.map-legend-warning-dot') as HTMLElement | null;
        const note = document.getElementById('map-legend-warning');
        return !!dot && !dot.hidden && note?.textContent === expected;
      }, text, { timeout: 2000 }).then(() => true, () => false);
      await page.evaluate(() => {
        const badge = document.querySelector('.map-imagery-date');
        const node = badge?.firstChild;
        if (node) node.nodeValue = 'IR · GOES-East · feed unavailable';
      });
      expect(await warning('IR · GOES-East · feed unavailable')).toBe(true);
      await page.evaluate(() => {
        const badge = document.querySelector('.map-imagery-date');
        if (badge) badge.innerHTML = 'IR · Meteosat-11 · LIVE now (not the scrubbed time) · misses low cloud';
      });
      expect(await warning('IR · Meteosat-11 · LIVE now (not the scrubbed time) · misses low cloud')).toBe(true);
      expect(await page.locator('#map-legend-warning').textContent()).toBe('IR · Meteosat-11 · LIVE now (not the scrubbed time) · misses low cloud');
      await page.evaluate(() => {
        (document.querySelector('.map-imagery-date') as HTMLElement).textContent = 'Imagery: 2026-05-04 · ~1h old';
      });
      await page.waitForFunction(() => {
        const dot = document.querySelector('.map-legend-warning-dot') as HTMLElement | null;
        const note = document.getElementById('map-legend-warning');
        return !!dot && dot.hidden && note?.textContent === '';
      });
      console.info('Legend body ms', Math.round(performance.now() - start));
    });
  });
});
