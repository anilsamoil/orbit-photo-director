import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, webkit, type Browser, type Page } from 'playwright';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeBrowser, launchTracked, type TrackedBrowser } from './close-browser.mjs';
import { freezeDate } from './freeze-date';
import fixture from './fixtures/iss-sgp4-fixture.json';
import type { PassEntry } from '../src/types';

const root = resolve(process.env.OPD_TIME_SOURCE_ROOT ?? resolve(__dirname, '..'));
const chromePath = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);
const stylesheet = readFileSync(resolve(root, 'src/style.css'), 'utf8')
  .replace(/url\('\/fonts\/([^']+)'\)/g, (_, name: string) => `url('data:font/woff2;base64,${readFileSync(resolve(root, 'public/fonts', name)).toString('base64')}')`);
const vendor = readFileSync(resolve(root, 'node_modules/maplibre-gl/dist/maplibre-gl.css'), 'utf8');
const html = readFileSync(resolve(root, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '');
const manifest = {
  version: 'repin', generated_at: fixture.start, tle_epoch: fixture.start,
  cloud_composite_hour: fixture.start, target_data_version: 'repin', build_version: 'repin',
  freshness: { tle_hours: 0, cloud_hours: 0, ok: true },
  artifacts: Object.fromEntries(['passes', 'track', 'status', 'top5', 'top_24h', 'cupola_windows'].map((key) => [key, { path: `v/fixture/${key}.json`, sha256: '', bytes: 0 }])),
};
const queuePass: PassEntry = {
  target_id: 'time-reef', target_name: 'Time Reef', target_regime: 'day', target_priority: 3,
  target_lat: 6.4, target_lon: 56.8, category: 'coast', water: true,
  closest_approach: new Date(Date.parse(fixture.start) + 20 * 60_000).toISOString(),
  nadir_distance_km: 180, angle_off_nadir_deg: 12, iss_relative_bearing_deg: 90,
  pass_regime: 'day', obstruction_class: 'clear', p_unobstructed: 0.82,
  cloud_fraction: 0.12, cloud_source: 'gibs', sample_time: fixture.start, score: 86,
  score_components: { p_unobstructed: 0.82, regime_fit: 1, nadir_proximity: 0.9, priority_weight: 0.8, tle_freshness: 1 },
  iss_at_closest: { lat: 6.4, lon: 48.8, alt_km: 420 },
};
const raster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg5+L9DwABWAEegV7pegAAAABJRU5ErkJggg==', 'base64');
const origin = 'http://repin.test';
type Insets = { top: number; right: number; bottom: number; left: number };
async function emulateInsets(page: Page, insets: Insets): Promise<void> {
  await page.addInitScript((values) => {
    const replace = (value: string) => value.replace(/env\(safe-area-inset-(top|right|bottom|left)(?:\s*,[^)]*)?\)/g, (_, side: keyof typeof values) => `${values[side]}px`);
    const proto = CSSStyleDeclaration.prototype;
    for (const key of ['cssText', 'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (descriptor?.set) Object.defineProperty(proto, key, { ...descriptor, set(value: string) { descriptor.set!.call(this, replace(value)); } });
    }
    const set = proto.setProperty;
    proto.setProperty = function (name, value, priority) { return set.call(this, name, value === null ? value : replace(value), priority); };
    const append = Node.prototype.appendChild;
    Node.prototype.appendChild = function <T extends Node>(child: T): T {
      if (child instanceof HTMLElement && child.style.cssText.includes('safe-area-inset-')) child.style.cssText = replace(child.style.cssText);
      return append.call(this, child) as T;
    };
  }, insets);
}


const sizes = process.env.OPD_TIME_SIZES ? process.env.OPD_TIME_SIZES.split(',').map((size) => size.split('x').map(Number)) : process.env.OPD_TIME_MATRIX === '1'
  ? [[390, 520], [402, 874], [874, 402], [834, 1210], [1210, 834], [768, 1024], [1024, 768], [568, 320], [719, 521], [720, 500], [800, 600], [1440, 900]]
  : [[390, 520], [568, 320], [800, 600]];
const insetSets: Insets[] = [
  { top: 0, right: 0, bottom: 0, left: 0 },
  { top: 24, right: 0, bottom: 34, left: 47 },
  { top: 24, right: 0, bottom: 20, left: 47 },
];
const states = [
  ...['initial', 'plain', 'actions', 'long'].map((banner) => ({ banner, selectedShot: false, legendOpen: false })),
  ...['actions', 'long'].map((banner) => ({ banner, selectedShot: true, legendOpen: false })),
  ...['actions', 'long'].map((banner) => ({ banner, selectedShot: true, legendOpen: true })),
];
const cases = sizes.flatMap(([width, height]) => insetSets.flatMap((insets) => states.filter((state) => !state.legendOpen || width === 568 && height === 320).map((state) => ({
  width: width!, height: height!, insets, ...state, resize: false,
  name: `${width}x${height} B${insets.bottom} ${state.banner}${state.selectedShot ? ' selected shot' : ''}${state.legendOpen ? ' Legend open' : ''}`,
}))));
for (const [width, height, banner] of [
  [430, 400, 'actions'], [430, 400, 'long'],
  [430, 399, 'long'], [390, 390, 'long'], [430, 451, 'long'], [430, 521, 'long'], [390, 521, 'long'],
  [390, 601, 'long'], [568, 320, 'long'],
] as const) {
  cases.push({
    width, height, insets: { top: 24, right: 0, bottom: 34, left: 47 },
    banner, selectedShot: true, legendOpen: true, resize: true,
    name: `${width}x${height} recovery after resize ${banner === 'long' ? 'long' : 'short'}`,
  });
}
const selectors = ['#time-back-90', '#time-back-45', '#time-now', '#time-fwd-45', '#time-fwd-90'];
const timeCaseTimeoutMs = 90_000;
async function waitForMapReady(page: Page): Promise<void> {
  // isStyleLoaded stays false until every in-view raster tile decodes. The
  // time controls are wired once the map's load event has mounted the track,
  // which is before that decode finishes. Button boxes alone are earlier than
  // the click handlers, so the slider would ignore the tap. The context's 20s
  // default is for a click; this wait shares the case cap.
  await page.waitForFunction((selectors: string[]) => {
    const map = (window as unknown as { __opdMap?: import('maplibre-gl').Map }).__opdMap;
    const canvas = map?.getCanvas();
    const controlsReady = selectors.every((selector) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      return !!box && box.width > 0 && box.height > 0;
    });
    return !!map?.getSource('iss-track') && !!map?.getLayer('iss-track-layer') && !!canvas && canvas.width > 0 && canvas.height > 0 && controlsReady;
  }, selectors, { timeout: timeCaseTimeoutMs });
}

async function geometry(page: Page, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const r = element.getBoundingClientRect();
    const clipped = { left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) };
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
      if (/hidden|auto|scroll|clip/.test(style.overflowX)) { clipped.left = Math.max(clipped.left, box.left); clipped.right = Math.min(clipped.right, box.right); }
      if (/hidden|auto|scroll|clip/.test(style.overflowY)) { clipped.top = Math.max(clipped.top, box.top); clipped.bottom = Math.min(clipped.bottom, box.bottom); }
    }
    const points = [[r.x + r.width / 2, r.y + r.height / 2], [r.left + 2, r.y + r.height / 2], [r.right - 2, r.y + r.height / 2], [r.x + r.width / 2, r.top + 2], [r.x + r.width / 2, r.bottom - 2]].map(([x, y]) => {
      const hit = document.elementFromPoint(x!, y!);
      return { x: x!, y: y!, owns: hit === element || !!hit && element.contains(hit), hit: hit?.id || hit?.className || hit?.tagName };
    });
    return { rect: r.toJSON(), clipped, fullyVisible: clipped.left <= r.left && clipped.top <= r.top && clipped.right >= r.right && clipped.bottom >= r.bottom, points };
  });
}
let assets: Map<string, string | Uint8Array>;
let script: string;
beforeAll(async () => {
  const output = await build({
    configFile: false, root, logLevel: 'silent', define: { __APP_VERSION__: JSON.stringify('repin-test') },
    build: { write: false, minify: false, lib: { entry: resolve(root, 'src/main.ts'), name: 'repin', formats: ['iife'] } },
  });
  const bundle = Array.isArray(output) ? output[0]! : output;
  if (!('output' in bundle)) throw new Error('Expected one in-memory browser bundle');
  assets = new Map(bundle.output.map((item) => [`/${item.fileName}`, item.type === 'chunk' ? item.code : item.source]));
  script = bundle.output.find((item) => item.type === 'chunk' && item.isEntry)!.fileName;
}, 60_000);

for (const engine of [
  { name: 'Chrome', type: chromium, executablePath: chromePath ?? chromium.executablePath() },
  { name: 'WebKit', type: webkit, executablePath: webkit.executablePath() },
].filter((engine) => !process.env.OPD_TIME_ENGINE || engine.name === process.env.OPD_TIME_ENGINE)) describe.skipIf(!existsSync(engine.executablePath))(`trusted time controls ${engine.name}`, () => {
  let browser: Browser;
  let session: TrackedBrowser | undefined;
  beforeAll(async () => {
    session = await launchTracked(engine.type, { headless: true, executablePath: engine.executablePath });
    browser = session.browser;
  }, 60_000);
  afterAll(async () => { await closeBrowser(session, `time-skip-${engine.name}`); }, 60_000);


  it.each(cases)('keeps every time step onscreen and out of the banner at $name [legend=$legendOpen]', async ({ name, width, height, insets, banner, selectedShot, legendOpen, resize }) => {
    const started = Date.now();
    const phases: { name: string; elapsedMs: number }[] = [];
    const phase = (name: string) => phases.push({ name, elapsedMs: Date.now() - started });
    const viewport = resize ? { width: 1440, height: 900 } : { width, height };
    const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 3, serviceWorkers: 'block' });
    try {
      context.setDefaultTimeout(20_000);
      const page = await context.newPage();
      phase('context');
      const cdp = engine.name === 'Chrome' ? await context.newCDPSession(page) : null;
      if (cdp) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
      else await emulateInsets(page, insets);
      await freezeDate(page, fixture.start);
      const css = cdp ? stylesheet : stylesheet.replace(/env\(safe-area-inset-(top|right|bottom|left)(?:\s*,[^)]*)?\)/g, (_, side: keyof Insets) => `${insets[side]}px`);
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin && url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html.replace('</head>', `<style>${vendor}\n${css}</style></head>`).replace('</body>', `<script src="/${script}"></script></body>`) });
        const asset = assets.get(url.pathname);
        if (url.origin === origin && asset !== undefined) return route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: typeof asset === 'string' ? asset : Buffer.from(asset) });
        if (url.pathname === '/manifest.json') return route.fulfill({ json: manifest });
        if (['/v/fixture/passes.json', '/v/fixture/top5.json', '/v/fixture/top_24h.json'].includes(url.pathname)) return route.fulfill({ json: selectedShot ? [queuePass] : [] });
        if (url.pathname === '/v/fixture/cupola_windows.json') return route.fulfill({ json: [] });
        if (url.pathname === '/v/fixture/status.json') return route.fulfill({ json: { last_run: fixture.start, tick_minutes: 30, tle_age_hours: 0, tle_freshness_factor: 1, cloud_source: 'gibs', cloud_composite_hour: fixture.start, target_count: 0, pass_count: 0, version: 'repin', build_version: 'repin' } });
        if (url.pathname === '/api/browser/session') return route.fulfill({ json: { ok: true, profile: { name: 'repin', displayName: 'Local fixture' } } });
        if (url.pathname.startsWith('/api/browser/profiles/')) return route.fulfill({ json: { ok: true, count: 0, targets: [] } });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
        if (url.pathname === '/v/fixture/track.json') return route.fulfill({ json: { ...fixture, tle_epoch: fixture.start, tle_age_hours: 0, tle_freshness_factor: 1 } });
        if (/\.(png|jpe?g)$/.test(url.pathname) || url.pathname.includes('/MapServer/tile/')) return route.fulfill({ contentType: 'image/png', body: raster });
        return route.abort();
      });
      await page.addInitScript(() => {
        localStorage.setItem('opd-map-chrome', 'shown');
        Object.defineProperty(navigator, 'standalone', { get: () => true });
        const events: { target: string; trusted: boolean }[] = [];
        (window as unknown as { __timeSetupEvents: typeof events }).__timeSetupEvents = events;
        document.addEventListener('click', (event) => {
          const target = (event.target as Element).closest('#tab-queue, #tab-map, .btn-remind, #map-legend-toggle');
          if (target) events.push({ target: target.id || 'reminder', trusted: event.isTrusted });
        }, true);
      });
      await page.goto(`${origin}/?e2e&u=repin`, { waitUntil: 'domcontentloaded' });
      await waitForMapReady(page);
      phase('initial map ready');
      if (selectedShot) {
        await page.locator('#tab-queue').click();
        expect(await page.locator('#view').getAttribute('class')).toBe('view-queue');
        await page.locator('.btn-remind').first().click();
        await page.waitForFunction(() => document.body.classList.contains('shotlist-bar-visible'));
      }
      await page.locator('#tab-map').click();
      await waitForMapReady(page);
      await page.evaluate(() => document.fonts.ready);
      phase('map ready');
      const appliedInsets = await page.evaluate(() => {
        const probe = document.createElement('div');
        for (const side of ['Top', 'Right', 'Bottom', 'Left']) probe.style.setProperty(`padding-${side.toLowerCase()}`, `env(safe-area-inset-${side.toLowerCase()}, 0px)`);
        document.body.appendChild(probe);
        const css = getComputedStyle(probe);
        const values = { top: parseFloat(css.paddingTop), right: parseFloat(css.paddingRight), bottom: parseFloat(css.paddingBottom), left: parseFloat(css.paddingLeft) };
        probe.remove(); return values;
      });
      expect(appliedInsets).toEqual(insets);

      const showLegend = legendOpen || process.env.OPD_TIME_LEGEND === '1';
      if (showLegend) {
        await page.locator('#map-legend-toggle').click();
        expect(await page.locator('#map-legend-toggle').getAttribute('aria-expanded')).toBe('true');
        expect(await page.locator('#map-legend-panel').isVisible()).toBe(true);
      }
      if (resize) await page.setViewportSize({ width, height });
      await page.waitForTimeout(250);
      if (banner !== 'initial') await page.evaluate(({ variant, selectedShot, resize }) => {
        const state = window as unknown as { __timeBannerObserver?: MutationObserver };
        state.__timeBannerObserver?.disconnect();
        const element = document.querySelector('#status-banner')!;
        const content = variant === 'plain' ? 'Orbit data ready' : `<p class="banner-copy">${variant === 'long' ? 'SIGN IN AGAIN. The session ended while disconnected. Reconnect to restore the latest orbit predictions, then sign in again to synchronize your selected photography targets and shot list.' : selectedShot ? 'Orbit data ready · verify fixture' : 'Sign in to refresh'}</p><div class="banner-actions"><button class="banner-action">Sign in</button><button class="banner-action">Reload</button></div>`;
        const apply = () => {
          if (element.className !== 'banner banner-red') element.className = 'banner banner-red';
          if (element.innerHTML !== content) element.innerHTML = content;
        };
        if (resize) {
          // A later map event can otherwise mask a collapsed dock on the first paint.
          const probe = new ResizeObserver(() => {
            probe.disconnect();
            const dock = document.querySelector('.map-control-dock')!;
            dock.setAttribute('data-first-height', String(dock.getBoundingClientRect().height));
          });
          probe.observe(document.querySelector('#shotlist-bar')!, { box: 'border-box' });
        }
        apply();
        state.__timeBannerObserver = new MutationObserver(apply);
        state.__timeBannerObserver.observe(element, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
      }, { variant: banner, selectedShot, resize });
      if (resize && banner === 'long') await page.locator('.map-imagery-date').evaluate((date) => {
        date.textContent = Array.from({ length: 40 }, () => 'LIVE now (not the scrubbed time)').join(' ');
      });
      await page.waitForTimeout(150);
      phase('banner settled');
      if (showLegend && selectedShot && width === 568 && height === 320) {
        const readable = await page.locator('#map-legend-panel').evaluate((panel) => {
          const top = panel.getBoundingClientRect().top + panel.clientTop;
          const initial = panel.scrollTop;
          const rows = [...panel.querySelectorAll('.map-legend-item')].map((item) => {
            const before = item.getBoundingClientRect();
            panel.scrollTop += before.top - top + (before.height - panel.clientHeight) / 2;
            const box = item.getBoundingClientRect();
            return box.height > 0 && box.top >= top && box.bottom <= top + panel.clientHeight;
          });
          panel.scrollTop = initial;
          return rows;
        });
        expect(readable).toEqual([true, true, true, true]);
        for (const id of ['bearing-north', 'bearing-iss', 'toggle-follow-iss']) {
          expect(await page.locator(`.map-control-dock #${id}`).isVisible(), id).toBe(true);
        }
        const covered = await page.locator('.map-control-dock').evaluate((dock) => {
          const bounds = dock.getBoundingClientRect();
          const initial = [dock.scrollLeft, dock.scrollTop] as const;
          const misses = [...dock.querySelectorAll('button')].filter((button) => {
            if (!button.getClientRects().length) return false;
            const before = button.getBoundingClientRect();
            dock.scrollLeft += before.left - bounds.left + (before.width - bounds.width) / 2;
            dock.scrollTop += before.top - bounds.top + (before.height - bounds.height) / 2;
            const box = button.getBoundingClientRect();
            return !button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          });
          dock.scrollTo(...initial);
          return misses.map((button) => button.id);
        });
        expect(covered).toEqual([]);
      }
      if (resize) {
        const measurements = await page.evaluate(() => {
          const box = (query: string) => document.querySelector(query)!.getBoundingClientRect().toJSON();
          return {
            footer: box('#status-banner'), shots: box('#shotlist-bar'),
            time: box('.map-controls-time'), dock: box('.map-control-dock'),
            panel: box('#map-legend-panel'), toolbar: box('.map-toolbar'),
            legend: box('#map-legend-toggle'), toggle: box('#map-chrome-toggle'),
            zoom: box('.maplibregl-ctrl-top-left .maplibregl-ctrl-group'),
          };
        });
        expect(measurements.footer.bottom).toBe(measurements.shots.top);
        // The observer can publish after the layout snapshot. Its first sample is
        // immutable, and even a zero-height sample must match this selector.
        const firstHeight = await page.locator('.map-control-dock[data-first-height]').getAttribute('data-first-height');
        expect(firstHeight).not.toBeNull();
        expect(Number(firstHeight)).toBeGreaterThanOrEqual(44);
        expect(measurements.dock.height).toBeGreaterThanOrEqual(44);
        expect(measurements.time.top).toBeGreaterThanOrEqual(insets.top);
        expect(measurements.panel.height).toBeGreaterThanOrEqual(37);
        if (banner === 'long') {
          const dateHeight = await page.locator('.map-imagery-date').evaluate((date) => date.getBoundingClientRect().height);
          expect(dateHeight).toBeGreaterThan(measurements.panel.height);
        }
        const boxes = Object.entries(measurements);
        for (const [i, [id, box]] of boxes.entries()) {
          for (const [otherId, other] of boxes.slice(i + 1)) {
            const overlap = box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
            expect(overlap, `${id} overlaps ${otherId}`).toBe(false);
          }
        }
      }
      const buttons = await Promise.all(selectors.map(async (selector) => ({ selector, ...await geometry(page, selector) })));
      const boxes = await page.evaluate(() => {
        const time = document.querySelector('.map-controls-time')!.getBoundingClientRect();
        const strip = document.querySelector('.map-command')!.getBoundingClientRect();
        const banner = document.querySelector('#status-banner')!.getBoundingClientRect();
        return {
          time: time.toJSON(), strip: strip.toJSON(), banner: banner.toJSON(), bannerText: document.querySelector('#status-banner')!.textContent,
          stripOverlap: Math.max(0, Math.min(strip.right, banner.right) - Math.max(strip.left, banner.left)) * Math.max(0, Math.min(strip.bottom, banner.bottom) - Math.max(strip.top, banner.top)),
          overlap: Math.max(0, Math.min(time.right, banner.right) - Math.max(time.left, banner.left)) * Math.max(0, Math.min(time.bottom, banner.bottom) - Math.max(time.top, banner.top)),
          scrollLeft: document.querySelector('.map-command')!.scrollLeft,
          classes: document.body.className,
          style: document.body.style.cssText,
          chrome: Object.fromEntries(['#map', '.map-toolbar', '.maplibregl-ctrl-top-left', '.map-control-dock', '#map-chrome-toggle', '#map-legend-toggle', '#map-legend-panel', '.time-slider-row', '#time-slider'].map((selector) => [selector, document.querySelector(selector)!.getBoundingClientRect().toJSON()])),
        };
      });
      phase('geometry');
      await page.evaluate(() => {
        const events: { target: string; trusted: boolean }[] = [];
        (window as unknown as { __timeEvents: typeof events }).__timeEvents = events;
        document.addEventListener('click', (event) => {
          const target = (event.target as Element).closest('.time-step-btn');
          if (target) events.push({ target: target.id, trusted: event.isTrusted });
        }, true);
      });
      const actions = [];
      for (const [selector, expected] of [['#time-fwd-90', 90], ['#time-fwd-45', 135], ['#time-back-45', 90], ['#time-back-90', 0], ['#time-fwd-90', 90], ['#time-now', 0]] as const) {
        const target = await geometry(page, selector);
        await page.mouse.click(target.points[0]!.x, target.points[0]!.y);
        await page.waitForTimeout(40);
        const actual = Number(await page.locator('#time-slider').inputValue());
        actions.push({ selector, expected, actual, target });
        expect.soft(actual, `${name} ${banner} native ${selector}`).toBe(expected);
      }
      phase('native actions');
      const events = await page.evaluate(() => (window as unknown as { __timeEvents: { target: string; trusted: boolean }[] }).__timeEvents);
      let idle = null;
      if (width === 568 && height === 320 && insets.bottom === 34 && banner === 'initial') {
        await page.waitForTimeout(300);
        idle = await page.evaluate(async () => {
          const records: { attribute: string | null; value: string | null }[] = [];
          const observer = new MutationObserver((batch) => records.push(...batch.map((record) => ({ attribute: record.attributeName, value: document.body.getAttribute(record.attributeName!) }))));
          observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
          const compact = document.body.classList.contains('map-slot-time-compact');
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          observer.disconnect();
          return { compact, records };
        });
        expect.soft(idle.compact).toBe(true);
        expect.soft(idle.records).toEqual([]);
      }
      const setupEvents = await page.evaluate(() => (window as unknown as { __timeSetupEvents: { target: string; trusted: boolean }[] }).__timeSetupEvents);
      if (selectedShot) expect.soft(setupEvents).toEqual([
        { target: 'tab-queue', trusted: true }, { target: 'reminder', trusted: true }, { target: 'tab-map', trusted: true },
        ...(showLegend ? [{ target: 'map-legend-toggle', trusted: true }] : []),
      ]);
      const sample = { banner, selectedShot, legendOpen: showLegend, boxes, buttons, actions, events, setupEvents, idle, phases };
      expect.soft(boxes.overlap, `${name} ${banner}: ${JSON.stringify(boxes)}`).toBe(0);
      expect.soft(boxes.stripOverlap, `${name} ${banner}: ${JSON.stringify(boxes)}`).toBe(0);
      expect.soft(boxes.scrollLeft).toBe(0);
      // The map driver's 100px contract is its initial 390x520 scene, before
      // opening the shot list or injecting a banner. Compact variants still
      // need a usable slider and every fully visible 44px native skip target.
      const initialNarrowScene = width === 390 && height === 520 && banner === 'initial' && !selectedShot
        && Object.values(insets).every((value) => value === 0);
      const sliderMinimum = initialNarrowScene ? 100 : 44;
      expect.soft(boxes.chrome['#time-slider']!.width, `${name} ${banner} usable slider width`).toBeGreaterThanOrEqual(sliderMinimum);
      for (const button of buttons) {
        expect.soft(button.rect.width, `${name} ${banner} ${button.selector} width`).toBeGreaterThanOrEqual(44);
        expect.soft(button.rect.height, `${name} ${banner} ${button.selector} height`).toBeGreaterThanOrEqual(44);
        expect.soft(button.rect.left, `${name} ${banner} ${button.selector} safe left`).toBeGreaterThanOrEqual(insets.left);
        expect.soft(button.rect.right, `${name} ${banner} ${button.selector} safe right`).toBeLessThanOrEqual(width - insets.right);
        expect.soft(button.rect.top, `${name} ${banner} ${button.selector} safe top`).toBeGreaterThanOrEqual(insets.top);
        expect.soft(button.rect.bottom, `${name} ${banner} ${button.selector} safe bottom`).toBeLessThanOrEqual(height - insets.bottom);
        expect.soft(button.fullyVisible, `${name} ${banner} ${button.selector}: ${JSON.stringify(button)}`).toBe(true);
        expect.soft(button.points.map((point) => point.owns), `${name} ${banner} ${button.selector}: ${JSON.stringify(button)}`).toEqual([true, true, true, true, true]);
      }
      expect.soft(events).toHaveLength(6);
      expect.soft(events.every((event) => event.trusted)).toBe(true);
      if (process.env.OPD_TIME_EVIDENCE_DIR) {
        mkdirSync(process.env.OPD_TIME_EVIDENCE_DIR, { recursive: true });
        const path = resolve(process.env.OPD_TIME_EVIDENCE_DIR, `${engine.name.toLowerCase()}-${name.replaceAll(' ', '-')}-${banner}`);
        writeFileSync(`${path}.json`, JSON.stringify({ engine: engine.name, name, width, height, insets, sample }, null, 2));
        if (banner === 'initial' || boxes.overlap > 0 || boxes.stripOverlap > 0 || buttons.some((button) => !button.fullyVisible)) await page.screenshot({ path: `${path}.png` });
      }
    } catch (error) {
      console.error('Time control phase failure', { engine: engine.name, name, phases });
      throw error;
    } finally { await context.close(); }
  }, timeCaseTimeoutMs);
});
