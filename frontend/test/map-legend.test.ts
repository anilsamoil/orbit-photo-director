import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { transformWithEsbuild } from 'vite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

    beforeEach(async () => {
      const start = performance.now();
      session = await launchTracked(chromium, { headless: true, executablePath: chromiumExecutablePath() });
      page = await session.browser.newPage();
      page.setDefaultTimeout(10_000);
      mount();
      await page.setContent(`<!doctype html>${document.documentElement.outerHTML}`);
      const source = readFileSync(resolve('src/map-legend.ts'), 'utf8').replace('export function bindLegendDisclosure', 'function bindLegendDisclosure');
      const js = (await transformWithEsbuild(source, 'map-legend.ts', { loader: 'ts', target: 'es2022' })).code;
      await page.addScriptTag({ content: `${js}\nbindLegendDisclosure();` });
      console.info('Legend setup ms', Math.round(performance.now() - start));
    }, 5000);

    afterEach(async () => {
      const start = performance.now();
      await closeBrowser(session, 'Legend');
      if (session) {
        const child = session.server.process();
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      }
      session = undefined;
      console.info('Legend teardown ms', Math.round(performance.now() - start));
    }, 5000);

    const warning = (text: string, timeout = 2000) => page.waitForFunction((expected) => {
      const dot = document.querySelector<HTMLElement>('.map-legend-warning-dot');
      const note = document.getElementById('map-legend-warning');
      return dot?.hidden === (expected === '') && note?.textContent === expected;
    }, text, { timeout }).then(() => true, () => false);

    // Happy DOM retains its mutation listener through a WeakRef only. Run
    // consecutive warning updates against the browser's own MutationObserver.
    it('marks the Legend button while an IR warning is the imagery line', async () => {
      const start = performance.now();
      const state = () => page.evaluate(() => {
        const button = document.getElementById('map-legend-toggle')!;
        const badge = document.querySelector('.map-imagery-date')!;
        return {
          hidden: button.querySelector<HTMLElement>('.map-legend-warning-dot')!.hidden,
          describedBy: button.getAttribute('aria-describedby'),
          text: document.getElementById('map-legend-warning')!.textContent,
          panel: getComputedStyle(document.getElementById('map-legend-panel')!).display,
          badgeHidden: getComputedStyle(badge).display === 'none' || badge.getBoundingClientRect().width === 0,
        };
      });
      const change = async (text: string, active: boolean) => {
        await page.evaluate((next) => { document.querySelector('.map-imagery-date')!.textContent = next; }, text);
        const updated = await warning(active ? text : '', 1000);
        const current = await state();
        expect(updated, JSON.stringify(current)).toBe(true);
        return current;
      };

      const clear = { hidden: true, describedBy: null, text: '', panel: 'none', badgeHidden: true };
      const shown = { ...clear, hidden: false, describedBy: 'map-legend-warning' };
      expect(await state()).toEqual(clear);

      const unavailable = 'IR · GOES-East · feed unavailable';
      expect(await change(unavailable, true)).toEqual({ ...shown, text: unavailable });
      const live = 'IR · Meteosat-11 · LIVE now (not the scrubbed time) · misses low cloud';
      expect(await change(live, true)).toEqual({ ...shown, text: live });
      expect(await change('Imagery: 2026-05-04 · ~1h old', false)).toEqual(clear);
      console.info('Legend disclosure body ms', Math.round(performance.now() - start));
    });

    it('updates the legend warning from text changes in Chromium', async () => {
      const start = performance.now();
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
