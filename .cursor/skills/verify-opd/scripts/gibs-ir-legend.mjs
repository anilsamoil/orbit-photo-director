#!/usr/bin/env node
import { accessSync, constants, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isolateSnapRequests, serveSnap } from './context-state-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../..');
const require = createRequire(resolve(repo, 'frontend/package.json'));
const { chromium, devices, webkit } = require('playwright');

const FROZEN = '2026-12-03T15:19:00.000Z';
const NEWEST = '2026-12-03T14:50:00Z';
const OLDER = '2026-12-03T14:40:00Z';
const RESOLVED = 'IR · GOES-West · frame 14:50 UTC · ~29m old · misses low cloud';
const OLDER_LINE = 'IR · GOES-West · frame 14:40 UTC · ~39m old · misses low cloud';
const LOADING = 'IR · GOES-West · loading';
const UNAVAILABLE = 'IR · GOES-West · feed unavailable';
const IMAGERY = 'Imagery: 2026-12-02 daily · ~1 day old';
const TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQzlv1HwAELgI7OfS9ngAAAABJRU5ErkJggg==', 'base64');
const NADIR = {
  'GOES-East': { tile: '/6/32/18.png', provider: 'GOES-East_ABI_Band13_Clean_Infrared' },
  'GOES-West': { tile: '/6/32/7.png', provider: 'GOES-West_ABI_Band13_Clean_Infrared' },
  'Himawari': { tile: '/6/32/56.png', provider: 'Himawari_AHI_Band13_Clean_Infrared' },
};
const ROW_ORDER = ['GOES-West', 'GOES-East', 'Meteosat-11', 'Meteosat IODC', 'Himawari'];
const SURFACES = {
  desktop: { engine: 'chromium', width: 1440, height: 900, scale: 1, mobile: false },
  'iphone-17-pro': { engine: 'webkit', width: 402, height: 874, scale: 3, mobile: true, device: 'iPhone 13' },
  'ipad-pro-11': { engine: 'webkit', width: 834, height: 1210, scale: 2, mobile: true, device: 'iPad Pro 11' },
};

const surface = String(process.env.OPD_VERIFY_SURFACE || '').trim();
const probe = String(process.env.OPD_GIBS_IR_PROBE || 'legend').trim();
const artifacts = process.env.OPD_GIBS_IR_ARTIFACTS || '/opt/cursor/artifacts';

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!SURFACES[surface]) fail(`OPD_VERIFY_SURFACE must be one of ${Object.keys(SURFACES).join(', ')}`);
if (!['legend', 'blackhole'].includes(probe)) fail('OPD_GIBS_IR_PROBE must be legend or blackhole');
if (probe === 'blackhole' && SURFACES[surface].engine !== 'webkit') fail('blackhole is a WebKit map-ready check');

const spec = SURFACES[surface];
const control = { policy: 'hang', probes: [] };

function gibsParts(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== 'gibs.earthdata.nasa.gov') return null;
  return parsed;
}

function gibsNadirMatch(url, { provider, tile, frame, requireProbe }) {
  const parsed = gibsParts(url);
  if (!parsed) return false;
  if (!parsed.pathname.includes(`/${provider}/`)) return false;
  if (frame && !parsed.pathname.includes(`/${frame}/`)) return false;
  if (tile && !parsed.pathname.endsWith(tile)) return false;
  if (requireProbe && parsed.searchParams.get('opdProbe') !== '1') return false;
  return true;
}

function installGibsRoute(browser, origin) {
  if (probe !== 'blackhole') isolateSnapRequests(browser, origin);
  const wrapped = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await wrapped(...args);
    if (probe === 'blackhole') {
      const local = origin;
      await context.route(/https?:\/\//, async (route) => {
        const url = route.request().url();
        if (url.startsWith(local)) return route.continue();
        if (/gibs\.earthdata\.nasa\.gov/.test(url)) return route.fallback();
        if (route.request().resourceType() === 'image' || /\/tile\/|\/wmts\//.test(url)) {
          return route.fulfill({ status: 200, contentType: 'image/png', body: TILE });
        }
        return route.abort('connectionrefused');
      });
    }
    await context.route(/https:\/\/gibs\.earthdata\.nasa\.gov\//, async (route) => {
      const url = route.request().url();
      if (control.policy === 'blackhole') {
        control.probes.push(url);
        const next = url.replace('https://gibs.earthdata.nasa.gov', 'https://127.0.0.1:1');
        return route.continue({ url: next });
      }
      const parsed = gibsParts(url);
      const isProbe = parsed?.searchParams.get('opdProbe') === '1';
      if (!isProbe) return route.fulfill({ status: 200, contentType: 'image/png', body: TILE });
      control.probes.push(url);
      if (control.policy === 'hang') return new Promise(() => {});
      const frame = control.policy === 'newest' ? NEWEST : control.policy === 'older' ? OLDER : '';
      const ok = Boolean(frame) && Object.values(NADIR).some((entry) => gibsNadirMatch(url, {
        provider: entry.provider,
        tile: entry.tile,
        frame,
        requireProbe: true,
      }));
      return route.fulfill({ status: ok ? 200 : 404, contentType: ok ? 'image/png' : 'text/plain', body: ok ? TILE : 'miss' });
    });
    return context;
  };
}

function contextOptions() {
  const base = spec.device ? devices[spec.device] : {};
  return {
    ...base,
    viewport: { width: spec.width, height: spec.height },
    screen: { width: spec.width, height: spec.height },
    deviceScaleFactor: spec.scale,
    isMobile: spec.mobile,
    hasTouch: spec.mobile,
    serviceWorkers: 'block',
  };
}

async function shot(page, name) {
  mkdirSync(artifacts, { recursive: true });
  const file = resolve(artifacts, `${name}.png`);
  const panel = page.locator('#map-legend-panel');
  const box = await panel.boundingBox().catch(() => null);
  if (box && box.width > 8 && box.height > 8) await page.screenshot({ path: file, clip: box });
  else await page.screenshot({ path: file });
  const full = resolve(artifacts, `${name}-full.png`);
  await page.screenshot({ path: full });
  return file;
}

async function imagery(page) {
  return page.evaluate(() => {
    const badge = document.querySelector('.map-imagery-date');
    if (!badge) return { text: '', rows: [] };
    const rows = [...badge.querySelectorAll('.map-imagery-date-row')].map((row) => row.textContent || '');
    return { text: (badge.textContent || '').trim(), rows };
  });
}

function rowLabel(text) {
  return ROW_ORDER.find((label) => text.startsWith(`IR · ${label} ·`)) || '';
}

function orderedRowLabels(rows) {
  const labels = rows.map((text) => rowLabel(text));
  if (labels.some((label) => !label)) return null;
  if (new Set(labels).size !== labels.length) return null;
  let previous = -1;
  for (const label of labels) {
    const at = ROW_ORDER.indexOf(label);
    if (at <= previous) return null;
    previous = at;
  }
  return labels;
}

async function openLegend(page) {
  const expanded = await page.locator('#map-legend-toggle').getAttribute('aria-expanded');
  if (expanded !== 'true') await page.locator('#map-legend-toggle').click();
  await page.waitForFunction(() => document.getElementById('map-legend-toggle')?.getAttribute('aria-expanded') === 'true');
}

async function showChrome(page) {
  const label = (await page.locator('#map-chrome-toggle').textContent()) || '';
  if (!/Hide/.test(label)) await page.locator('#map-chrome-toggle').click();
  await page.waitForFunction(() => /Hide/.test(document.getElementById('map-chrome-toggle')?.textContent || ''));
}

async function centerOn(page, lng) {
  await page.evaluate((longitude) => window.__opdMap.jumpTo({ center: [longitude, 0], zoom: 3 }), lng);
  await page.waitForFunction((longitude) => {
    const center = window.__opdMap?.getCenter?.();
    return center && Math.abs(center.lng - longitude) < 1 && Math.abs(center.lat) < 1;
  }, lng);
}

async function waitImagery(page, expected, label, timeoutMs = 20000) {
  const satellite = typeof expected === 'string' && expected.startsWith('IR · ') ? expected.slice('IR · '.length).split(' · ')[0] : '';
  const started = Date.now();
  let last = { text: '', rows: [] };
  while (Date.now() - started < timeoutMs) {
    last = await imagery(page);
    if (!satellite) {
      const subject = last.text;
      const matched = typeof expected === 'string' ? subject === expected : expected.test(subject);
      if (matched) return subject;
    } else {
      const labels = orderedRowLabels(last.rows);
      const index = last.rows.indexOf(expected);
      if (labels && index >= 0 && labels[index] === satellite) return last.rows[index];
    }
    const pause = Math.min(100, timeoutMs - (Date.now() - started));
    if (pause <= 0) break;
    await page.waitForTimeout(pause);
  }
  fail(`${label} timed out. Last imagery: ${JSON.stringify(last)}`);
}

async function readyMap(page, origin) {
  await page.addInitScript(() => {
    localStorage.setItem('opd-map-chrome', 'shown');
  });
  await page.clock.install({ time: new Date(FROZEN) });
  await page.goto(`${origin}/?e2e`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__opdMap?.getLayer?.('iss-track-layer'), null, { timeout: 45000 });
  const now = await page.evaluate(() => Date.now());
  if (now >= Date.parse('2026-12-03T15:20:00.000Z')) fail(`clock left the 14:50 window before the scan: ${new Date(now).toISOString()}`);
  await page.clock.pauseAt(now + 250);
  await showChrome(page);
  await openLegend(page);
}

async function runLegend(page) {
  const daily = await waitImagery(page, IMAGERY, 'daily imagery badge');
  if (!daily.startsWith('Imagery: ') || !daily.includes(' daily')) fail(`imagery badge drifted: ${daily}`);
  const imageryShot = await shot(page, `gibs-ir-${surface}-imagery`);
  console.log(`imagery ${daily}`);
  console.log(`shot ${imageryShot}`);

  control.policy = 'hang';
  await centerOn(page, -137);
  await page.locator('#toggle-ir').click();
  const loading = await waitImagery(page, LOADING, 'IR loading');
  const loadingShot = await shot(page, `gibs-ir-${surface}-loading`);
  console.log(`loading ${loading}`);
  console.log(`shot ${loadingShot}`);
  await page.clock.fastForward(45_000);
  const timedOut = await waitImagery(page, UNAVAILABLE, '45s scan timeout');
  const timeoutShot = await shot(page, `gibs-ir-${surface}-timeout`);
  console.log(`timeout ${timedOut}`);
  console.log(`shot ${timeoutShot}`);

  control.policy = 'newest';
  control.probes.length = 0;
  await page.locator('#toggle-ir').click();
  await page.locator('#toggle-ir').click();
  const resolved = await waitImagery(page, RESOLVED, 'resolved GOES-West frame');
  const westProbe = control.probes.some((url) => gibsNadirMatch(url, {
    provider: NADIR['GOES-West'].provider,
    tile: NADIR['GOES-West'].tile,
    frame: NEWEST,
    requireProbe: true,
  }));
  if (!westProbe) fail(`GOES-West nadir probe missing: ${control.probes.join(' ')}`);
  const resolvedShot = await shot(page, `gibs-ir-${surface}-resolved`);
  console.log(`resolved ${resolved}`);
  console.log(`shot ${resolvedShot}`);

  for (const [label, lng, nadir] of [['GOES-East', -75, NADIR['GOES-East']], ['Himawari', 140, NADIR.Himawari]]) {
    const line = `IR · ${label} · frame 14:50 UTC · ~29m old · misses low cloud`;
    await centerOn(page, lng);
    await page.locator('#toggle-ir').click();
    await page.waitForFunction(() => document.getElementById('toggle-ir')?.getAttribute('aria-pressed') !== 'true');
    const budget = 30000;
    const started = Date.now();
    const watched = page.waitForResponse((response) => response.status() === 200 && gibsNadirMatch(response.url(), {
      provider: nadir.provider,
      tile: nadir.tile,
      frame: NEWEST,
      requireProbe: true,
    }), { timeout: budget });
    await Promise.all([page.locator('#toggle-ir').click(), watched]);
    const shown = await waitImagery(page, line, `${label} row after the fresh probe`, Math.max(0, budget - (Date.now() - started)));
    if (shown !== line) fail(`${label} row ${JSON.stringify(shown)}`);
    console.log(`nadir ${label} ${nadir.tile}`);
  }
  await centerOn(page, -137);
  await waitImagery(page, RESOLVED, 'return to GOES-West');

  control.policy = 'older';
  control.probes.length = 0;
  await page.locator('#toggle-ir').click();
  await page.locator('#toggle-ir').click();
  const older = await waitImagery(page, OLDER_LINE, 'older 200 after newest miss');
  const olderProbe = control.probes.some((url) => url.includes(OLDER) && url.includes('opdProbe=1'));
  const newestMiss = control.probes.some((url) => url.includes(NEWEST) && url.includes('opdProbe=1'));
  if (!olderProbe || !newestMiss) fail(`newest-wins ladder missing probes: ${control.probes.join(' ')}`);
  console.log(`older ${older}`);

  control.policy = 'newest';
  await page.locator('#toggle-ir').click();
  await page.locator('#toggle-ir').click();
  const held = await waitImagery(page, RESOLVED, 'held frame before expiry');
  console.log(`held ${held}`);
  control.policy = 'none';
  await page.clock.fastForward(3 * 60 * 60 * 1000 + 2000);
  const expired = await waitImagery(page, UNAVAILABLE, '3h last-good expiry');
  const expiredShot = await shot(page, `gibs-ir-${surface}-expired`);
  console.log(`expired ${expired}`);
  console.log(`shot ${expiredShot}`);
  console.log(`gibs ir legend ${surface} ${spec.width}x${spec.height} imagery daily resolved timeout unavailable expiry unavailable`);
}

async function runBlackhole(page, origin) {
  await page.addInitScript(() => {
    localStorage.setItem('opd-map-chrome', 'shown');
  });
  const started = Date.now();
  await page.goto(`${origin}/?e2e`, { waitUntil: 'domcontentloaded' });
  let readyAt = null;
  const deadline = started + 70_000;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const map = window.__opdMap;
      const marker = document.querySelector('.iss-marker');
      const legend = document.querySelector('.map-legend');
      const badge = document.querySelector('.map-imagery-date');
      return !!(map && marker && legend && badge && String(badge.textContent || '').trim() && map.getLayer?.('iss-track-layer') && map.getSource?.('carto-dark')?.maxzoom === 16);
    }).catch(() => false);
    if (ready) {
      readyAt = Date.now() - started;
      break;
    }
    await page.waitForTimeout(500);
  }
  const file = await shot(page, `gibs-ir-${surface}-blackhole`);
  const elapsed = Date.now() - started;
  console.log(`shot ${file}`);
  console.log(`blackhole ${surface} readyAt ${readyAt === null ? 'none' : readyAt} elapsed ${elapsed} gibs ${control.probes.length}`);
  if (control.probes.length === 0) fail('blackhole saw no GIBS requests');
  if (readyAt !== null && readyAt <= 45_000) {
    console.log(`gibs ir blackhole ${surface} reached map-ready in ${readyAt}ms with GIBS rewritten to https://127.0.0.1:1`);
    return;
  }
  console.log(`gibs ir blackhole ${surface} missed map-ready for 45s`);
}

function chromiumLaunchOptions() {
  const override = process.env.OPD_VERIFY_CHROME;
  if (typeof override !== 'string' || override.length === 0) return {};
  try {
    if (!statSync(override).isFile()) return {};
    accessSync(override, constants.X_OK);
  } catch {
    return {};
  }
  return { executablePath: override };
}

const served = await serveSnap();
let browser;
try {
  browser = spec.engine === 'webkit' ? await webkit.launch() : await chromium.launch(chromiumLaunchOptions());
  installGibsRoute(browser, served.url);
  if (probe === 'blackhole') control.policy = 'blackhole';
  const context = await browser.newContext(contextOptions());
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`pageerror ${error.message}`));
  if (probe === 'legend') {
    await readyMap(page, served.url);
    await runLegend(page);
  } else {
    await runBlackhole(page, served.url);
  }
  await context.close();
} finally {
  if (browser) await browser.close();
  await served.close();
}
