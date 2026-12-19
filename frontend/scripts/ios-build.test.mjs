import { testOfflineIss } from './ios-iss-proof.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'ios-public-'));
const cwd = join(work, 'frontend');
const web = join(cwd, 'dist-ios');
const native = join(cwd, 'dist-ios-native');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const file = (dir, path) => readFileSync(join(dir, path), 'utf8');
const elements = join(work, 'elements.json');
const [line1, line2] = file(root, 'tests/fixtures/iss-2026-11-14.tle').trim().split(/\r?\n/).slice(-2);
writeFileSync(elements, JSON.stringify({ source: 'celestrak', epoch: '2026-11-14T07:16:30.203040Z', line1, line2 }));
const inputs = {
  OPD_IOS_ELEMENTS: elements, OPD_IOS_ELEMENTS_SHA256: sha(file(work, 'elements.json')),
  OPD_IOS_GENERATED_AT: '2026-11-14T08:00:00Z',
};
const run = (overrides = {}) => spawnSync(process.execPath,
  ['node_modules/vite/bin/vite.js', 'build', '--mode', 'ios'],
  { cwd, env: { ...process.env, ...inputs, ...overrides }, encoding: 'utf8' });

let assets;
let index;
before(() => {
  mkdirSync(cwd);
  for (const name of ['VERSION', 'targets.json', 'app/CAPACITOR-LICENSE', 'app/licenses', 'frontend/test/fixtures/fonts/OFL-1.1.txt',
    'app/baseline/__init__.py', 'app/baseline/build.py',
    'generator/__init__.py', 'generator/manifest.py', 'generator/orbit.py', 'frontend/src', 'frontend/index.html',
    'frontend/public/fonts', 'frontend/public/glyphs', 'frontend/public/ne_110m_coastline.geojson',
    'frontend/vite.config.ts', 'frontend/package.json', 'frontend/scripts/ios-build.ts',
    'frontend/scripts/ios-asset-index.ts', 'frontend/scripts/check-public-baseline.ts']) {
    cpSync(join(root, name), join(work, name), { recursive: true });
  }
  symlinkSync(join(root, 'frontend/node_modules'), join(cwd, 'node_modules'), 'dir');
  writeFileSync(join(cwd, 'public/sw.js'), 'throw new Error("web only")');
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  assets = JSON.parse(file(native, 'assets.json')).files;
  index = JSON.parse(file(native, 'baseline/index.json'));
});
after(() => rmSync(work, { recursive: true, force: true }));

test('inventory binds exact shell and public baseline bytes', () => {
  const pins = JSON.parse(file(native, 'inventory.json'));
  assert.equal(pins.assets, sha(file(native, 'assets.json')));
  assert.equal(pins.baseline, sha(file(native, 'baseline/index.json')));
  const names = readdirSync(web, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(web.length + 1)).sort();
  assert.deepEqual(names, assets.map(asset => asset.path));
  for (const { path, bytes, sha256 } of assets) {
    const data = readFileSync(join(web, path));
    assert.equal(data.length, bytes);
    assert.equal(sha(data), sha256);
    if (/\.(html|js|css)$/.test(path)) {
      const forbidden = /serviceWorker|registerSW|webmanifest|profile-menu|crew-roster|satellite-picker|geocod|nominatim|celestrak|\/api\/app|__opdIOSFixture/i;
      assert.equal(forbidden.test(data.toString()), false);
    }
  }
  assert.equal(names.filter(name => name.includes('label-catalog')).length, 2);
  assert.equal(names.filter(name => /^assets\/public-worker-[\w-]+\.js$/.test(name)).length, 1);
  assert.equal(file(web, 'index.html').includes("worker-src 'self'"), true);
  const snapshot = JSON.parse(file(native, 'baseline/snapshot.json'));
  assert.deepEqual([snapshot.top5, snapshot.top_24h], [[], []]);
  for (const key of ['passes', 'top5', 'top_24h']) {
    const match = Object.values(index.routes).find(row => row.path.endsWith('/' + key + '.json'));
    assert.deepEqual(JSON.parse(file(native, 'baseline/' + match.path)), []);
  }
  assert.ok(names.includes('glyphs/Open Sans Regular/0-255.pbf'));
  assert.equal(file(web, 'index.html').includes("connect-src 'none'"), true);
});

test('Open Sans glyphs ship with the original credit and complete Apache 2.0 license', () => {
  const notice = file(web, 'glyphs/SOURCE.txt').replaceAll('\r\n', '\n');
  const credit = 'Digitized data copyright © 2010-2011, Google Corporation.\n';
  assert.ok(notice.includes(credit));
  // https://www.apache.org/licenses/LICENSE-2.0.txt, identical to OpenMapTiles open-sans/LICENSE.txt with LF endings.
  const license = notice.slice(notice.indexOf(credit) + credit.length);
  assert.equal(sha(license), 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
});

test('a build requires explicit matching local inputs', () => {
  for (const override of [{ OPD_IOS_ELEMENTS: '' }, { OPD_IOS_ELEMENTS_SHA256: '0'.repeat(64) },
    { OPD_IOS_GENERATED_AT: '2026-11-14T07:00:00Z' }]) {
    const build = run(override);
    assert.equal(build.status, 1);
    assert.match(build.stderr, /(?:Missing explicit public baseline inputs|Invalid public baseline)/);
  }
});

async function drive(browser, fault, check) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  const errors = [];
  const release = Promise.withResolvers();
  const workers = [];
  try {
    const page = await context.newPage();
    const reads = {};
    for (const [path, ref] of Object.entries(index.routes)) reads[path] = file(native, 'baseline/' + ref.path);
    for (const { path } of assets.filter(a => a.path.endsWith('.json'))) reads['/' + path] = file(web, path);
    const fixture = { startup: index.startup, snapshot: file(native, 'baseline/snapshot.json'), reads, fault };
    page.on('pageerror', () => errors.push('page error'));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.origin !== 'https://snap.invalid' || !assets.some(entry => entry.path === path) ||
          !/\.(html|css|js|woff2)$/.test(path)) {
        errors.push('unexpected request');
        return route.abort();
      }
      if (path.startsWith('assets/public-worker-')) {
        workers.push(path);
        if (fault === 'worker-file') return route.abort();
        if (!fault) await release.promise;
      }
      return route.fulfill({ path: join(web, path) });
    });
    await page.addInitScript(({ startup, snapshot, reads, fault }) => {
      const calls = window.calls = [];
      window.addEventListener('securitypolicyviolation', () => calls.push('policy violation'));
      for (const key of ['localStorage', 'sessionStorage', 'indexedDB']) {
        Object.defineProperty(window, key, { get() { calls.push('browser store'); throw new Error(); } });
      }
      if (fault === 'worker-race') {
        window.jobs = [];
        window.Worker = class {
          postMessage(input) {
            const row = {
              target_id: input.targets[0].id, closest_approach: new Date(input.startMs + 120_000).toISOString(),
              provenance: 'device', approximate: true, nadir_distance_km: 400, angle_off_nadir_deg: 42,
              pass_regime: 'day',
            };
            window.jobs.push({ start: input.startMs, send: (patch = {}) => this.onmessage({ data: [{ ...row, ...patch }] }) });
          }
          terminate() { this.terminated = true; }
        };
      }
      if (fault === 'worker-input') {
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(message) {
          post.call(this, { ...message, targets: [...message.targets, message.targets[0]] });
        };
      }
      if (fault === 'absent') return;
      if (fault === 'account') startup.kind = 'account';
      if (fault === 'version') startup.snapshotVersion += 'x';
      if (fault === 'extra') startup.profile = 'unexpected';
      if (fault === 'snapshot') snapshot = snapshot.replace('"status":null', '"status":true');
      if (fault === 'manifest') reads['/manifest.json'] += ' ';
      if (fault === 'track') reads[Object.keys(reads).find(key => key.endsWith('/track.json'))] = '{}';
      if (fault === 'labels') reads[Object.keys(reads).find(key => key.includes('label-catalog-towns'))] = '[]';
      window.__opdIOS = {
        async startup() { calls.push('startup'); return startup; },
        async snapshot() { calls.push('snapshot'); return snapshot; },
        async read(path) { calls.push(path); return reads[path]; },
      };
      if (fault.startsWith('offline-map')) {
        function solid(width, height, color, spot) {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = spot ? '#042305' : color;
          ctx.fillRect(0, 0, width, height);
          if (spot) {
            ctx.fillStyle = color;
            ctx.fillRect(spot[0] - 8, spot[1] - 8, 16, 16);
          }
          return canvas.toDataURL('image/png').split(',')[1];
        }
        const day = solid(256, 256, '#1f83c4');
        const night = solid(256, 256, '#371345');
        const atlas = JSON.stringify({
          type: 'FeatureCollection', label_images: { Sample: solid(90, 30, '#ff0088') },
          features: [
            { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[-60, 45], [60, 45]] } },
            { type: 'Feature', properties: { name: 'Sample', min_zoom: 1 },
              geometry: { type: 'Point', coordinates: [40, 26] } },
          ],
        });
        // Independent z5 XYZ pixel coordinates of the two fixture nadirs.
        const daylight = solid(256, 256, '#1f83c4', [218, 208]);
        const darkness = solid(256, 256, '#371345', [143, 70]);
        window.__opdIOS.mapAsset = async path => {
          calls.push('map:' + path);
          if (fault === 'offline-map-stripes') return window.parentTile;
          if (fault === 'offline-map-iss') {
            if (path === 'blue-marble-baseline/5/22/14.png') return daylight;
            if (path === 'black-marble-2016-baseline/5/7/13.png') return darkness;
            return solid(256, 256, '#042305');
          }
          if (fault === 'offline-map-failure' && !window.restoreMap) throw new Error('unavailable');
          if (path === 'natural-earth-lines-labels.geojson') {
            if (fault === 'offline-map-missing') throw new Error('missing');
            return atlas;
          }
          return path.startsWith('blue-marble-baseline/') ? day : night;
        };
      }
    }, fixture);
    await page.clock.setFixedTime(new Date('2026-11-14T15:00:00Z'));
    await page.goto('https://snap.invalid/?u=ignored');
    await page.locator('#status-banner:not(.banner-loading)').waitFor();
    await check(page, Object.keys(reads), release.resolve, workers);
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await context.close();
  }
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' Settings shows the bundled software licenses offline', async () => {
    const browser = await engine.launch();
    try {
      await drive(browser, 'absent', async page => {
        const sources = [
          ['MapLibre GL JS', 'frontend/node_modules/maplibre-gl/LICENSE.txt'],
          ['MapLibre dependencies', 'app/licenses/maplibre-6.11.2.txt'],
          ['satellite.js', 'frontend/node_modules/satellite.js/LICENSE.md'],
          ['Vite', 'frontend/node_modules/vite/LICENSE.md'],
          ['Capacitor', 'app/CAPACITOR-LICENSE'],
          ['Capacitor Swift Package', 'app/licenses/capacitor-spm.txt'],
          ['Apache Cordova', 'app/licenses/cordova.txt'],
          ['D-DIN', 'frontend/public/fonts/COPYING.txt'],
          ['Open Sans', 'frontend/public/glyphs/SOURCE.txt'],
          ['JetBrains Mono', 'frontend/test/fixtures/fonts/OFL-1.1.txt'],
        ];
        const panel = page.locator('#licenses');
        const open = page.getByRole('button', { name: 'Software licenses' });
        const done = panel.getByRole('button', { name: 'Done' });
        await page.getByText('Settings', { exact: true }).click();
        assert.equal(await open.count(), 1);
        for (const [width, height] of [[320, 568], [820, 1180], [844, 390]]) {
          await page.setViewportSize({ width, height });
          await open.click();
          assert.ok(await panel.isVisible());
          assert.equal(await panel.locator('a, iframe, script, img').count(), 0);
          for (const [label, path] of sources) {
            const summary = panel.getByText(label, { exact: true });
            await summary.click();
            const notice = summary.locator('..').locator('pre');
            assert.ok(await notice.isVisible());
            const expected = file(root, path).replaceAll('\r\n', '\n').trim();
            const core = label === 'Vite' ? expected.slice(0, expected.indexOf('\n# Licenses of')).trim() : expected;
            assert.equal(await notice.textContent(), core);
            assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
            await summary.click();
          }
          await done.click();
          assert.ok(await panel.isHidden());
          assert.ok(await page.getByRole('link', { name: 'Privacy Policy' }).isVisible());
        }
      });
    } finally {
      await browser.close();
    }
  });

  test(engine.name() + ' Settings offers the public privacy policy without a session or a plan', async () => {
    const browser = await engine.launch();
    try {
      for (const fault of ['', 'absent', 'account', 'manifest']) {
        await drive(browser, fault, async page => {
          const calls = await page.evaluate(() => window.calls);
          const toggle = page.locator('details > summary').filter({ hasText: /^Settings$/ });
          const link = page.getByRole('link', { name: 'Privacy Policy', exact: true });
          for (const [width, height] of [[320, 568], [820, 1180], [844, 390]]) {
            await page.setViewportSize({ width, height });
            assert.equal(await toggle.count(), 1, 'Settings is always available');
            assert.ok(await toggle.isVisible());
            assert.ok(await link.isHidden());
            await toggle.click();
            assert.ok(await link.isVisible());
            assert.equal(await link.getAttribute('href'), 'https://privacy.expedition75.com/');
            assert.equal(await link.getAttribute('target'), '_blank');
            assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
            assert.equal(await link.evaluate(node => {
              const box = node.getBoundingClientRect();
              return box.height >= 44 && box.left >= 0 && box.right <= innerWidth &&
                box.bottom <= innerHeight && node.contains(document.elementFromPoint(
                  box.left + box.width / 2, box.top + box.height / 2));
            }), true);
            await toggle.click();
            assert.ok(await link.isHidden());
          }
          assert.deepEqual(await page.evaluate(() => window.calls), calls);
        });
      }
    } finally {
      await browser.close();
    }
  });
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' uses the signed-out SNAP shell offline', async () => {
    const browser = await engine.launch();
    try {
      await drive(browser, '', async (page, paths, release, workers) => {
        assert.match(await page.locator('#status-banner').innerText(), /Signed out · 146 public targets .*7\.7 h old/);
        const calls = await page.evaluate(() => window.calls);
        assert.deepEqual(calls.slice(0, 2), ['startup', 'snapshot']);
        assert.deepEqual(calls.slice(2).sort(), paths.sort());
        assert.ok(await page.locator('#queue-pane').isVisible());
        assert.ok(await page.locator('#empty').isVisible());
        await page.locator('#tab-upcoming').click();
        assert.ok(await page.locator('#upcoming-empty').isVisible());
        assert.ok(await page.locator('#queue-pane').isHidden());
        await page.locator('#live-readout-toggle').click();
        assert.match(await page.locator('#iss-now').innerText(), /°[NS].*°[EW]/);
        assert.ok(await page.locator('#live-readout').isVisible());
        assert.equal(await page.locator('#tab-profile, #tab-log, #profile-menu, #tab-map, #tab-iss').count(), 0);
        const blocked = await page.evaluate(async () => {
          const host = window.__opdHostFactory();
          const before = window.calls.length;
          const denied = [];
          for (const [path, init] of [
            ['/api/browser/session'], ['/api/log'], ['/api/geocode'], ['/manifest.json?u=x'], ['//snap.invalid/manifest.json'], ['/snapshot.json'],
            ['/manifest.json', { method: 'POST' }], ['/manifest.json', { headers: {} }], ['/manifest.json', { body: '' }],
          ]) {
            try { await host.request(path, init); } catch { denied.push(1); }
          }
          return [denied.length, window.calls.length - before];
        });
        assert.deepEqual(blocked, [9, 0]);
        assert.equal(await page.locator('#view').getAttribute('data-prediction-state'), 'loading');
        assert.equal(await page.locator('.card').count(), 0);
        release();
        await page.locator('#view[data-prediction-state="ready"]').waitFor();
        assert.equal(workers.length, 1);
        const later = page.locator('#upcoming-cards');
        assert.equal(await later.getAttribute('data-pass-count'), '2212');
        assert.equal(await later.locator('.card').count(), 102);
        assert.ok(await page.locator('#upcoming-empty').isHidden());
        assert.ok(await later.locator('.card').evaluateAll(rows => rows.every(row =>
          row.clientWidth > 0 && row.scrollWidth <= row.clientWidth)));
        assert.equal(await later.locator('.card').first().getAttribute('data-closest-approach'), '2026-11-14T16:40:30.000Z');
        const day = later.locator('details').last();
        await day.locator('summary').click();
        await day.locator('.card').first().waitFor();
        assert.equal(await day.locator('.card').last().getAttribute('data-closest-approach'), '2026-11-21T14:53:00.000Z');
        await page.locator('#tab-queue').click();
        const queue = page.locator('#cards > .card');
        assert.equal(await queue.count(), 5);
        assert.ok(await queue.first().isVisible());
        assert.ok(await page.locator('#empty').isHidden());
        assert.equal(await queue.first().locator('time').textContent(), '15:08 UTC · In 9 min');
        assert.equal(await queue.first().getAttribute('data-closest-approach'), '2026-11-14T15:08:30.000Z');
        assert.equal(await page.locator('#view button, #view a, #view .card-actions, #view .card-score').count(), 0);
        assert.equal(await page.locator('.card').evaluateAll(rows => rows.every(row => {
          const text = row.textContent.toLowerCase();
          return row.dataset.provenance === 'device' && text.includes('geometry only')
            && text.includes('approximate') && text.includes('off nadir')
            && row.querySelector('.card-name').textContent.trim().length > 0
            && !/shoot|cloud|%/.test(text) && row.scrollWidth <= row.clientWidth;
        })), true);
        await page.clock.setFixedTime(new Date('2026-11-14T15:08:30Z'));
        await page.locator('#cards > .card[data-closest-approach="2026-11-14T15:08:30.000Z"]').waitFor({ state: 'detached' });
        assert.equal(await queue.first().getAttribute('data-closest-approach'), '2026-11-14T15:13:00.000Z');
        assert.equal(workers.length, 1);
        await page.clock.setFixedTime(new Date('2026-11-17T15:00:00Z'));
        await page.locator('#status-banner.banner-orange').waitFor();
        assert.match(await page.locator('#status-banner').innerText(), /TLE 80h old/);
        const warning = await page.locator('#status-banner').innerText();
        assert.equal(warning.match(/h old/g)?.length, 1, 'show the orbit age only once');
        assert.match(warning, /live track may drift/);
        await page.locator('#view[data-prediction-state="ready"]').waitFor();
        assert.equal(await queue.first().getAttribute('data-closest-approach'), '2026-11-17T15:30:00.000Z');
        assert.equal(await later.getAttribute('data-pass-count'), '2209');
        assert.equal(workers.length, 2);
        assert.deepEqual(await page.evaluate(() => window.calls), calls);
      });
    } finally {
      await browser.close();
    }
  });
}

test('invalid public startup never renders a plan', async () => {
  const browser = await chromium.launch();
  try {
    for (const fault of ['absent', 'account', 'version', 'extra', 'snapshot', 'manifest', 'track', 'labels']) {
      await drive(browser, fault, async (page, _paths, _release, workers) => {
        assert.deepEqual(workers, []);
        assert.equal(await page.locator('#status-banner').getAttribute('class'), 'banner banner-red', fault);
        assert.ok(await page.locator('#view').isHidden(), fault);
        assert.equal(await page.locator('#iss-now').textContent(), '', fault);
        assert.equal(await page.locator('.topbar button:enabled').count(), 0, fault);
        const calls = await page.evaluate(() => window.calls);
        if (fault === 'absent') assert.deepEqual(calls, []);
        if (['account', 'extra', 'version'].includes(fault)) assert.deepEqual(calls, ['startup']);
        if (fault === 'snapshot') assert.deepEqual(calls, ['startup', 'snapshot']);
      });
    }
  } finally {
    await browser.close();
  }
});

test('worker failure leaves a verified snapshot with no prediction cards', async () => {
  const browser = await chromium.launch();
  try {
    for (const fault of ['worker-file', 'worker-input']) {
      await drive(browser, fault, async page => {
        await page.locator('#view[data-prediction-state]').waitFor();
        await page.locator('#view:not([data-prediction-state="loading"])').waitFor();
        assert.equal(await page.locator('#view').getAttribute('data-prediction-state'), 'unavailable');
        assert.equal(await page.locator('.card').count(), 0);
        assert.match(await page.locator('#empty').innerText(), /predictions unavailable/);
        assert.match(await page.locator('#status-banner').innerText(), /Signed out/);
        await page.locator('#tab-upcoming').click();
        assert.match(await page.locator('#upcoming-empty').innerText(), /predictions unavailable/);
      });
    }
  } finally {
    await browser.close();
  }
});

test('superseded worker replies stay detached and a malformed refresh clears old rows', async () => {
  const browser = await chromium.launch();
  try {
    await drive(browser, 'worker-race', async page => {
      const clock = iso => page.clock.setFixedTime(new Date(iso));
      const state = () => page.locator('#view').getAttribute('data-prediction-state');
      const card = page.locator('#cards > .card');
      const start = '2026-11-14T15:00:00Z';
      assert.equal(await page.evaluate(() => window.jobs[0].start), Date.parse(start));
      await clock('2026-11-14T16:00:00Z');
      await page.waitForFunction(() => window.jobs.length === 2);
      await page.evaluate(() => window.jobs[1].send());
      assert.equal(await state(), 'ready');
      assert.equal(await card.getAttribute('data-closest-approach'), '2026-11-14T16:02:00.000Z');
      await page.evaluate(() => window.jobs[0].send());
      assert.equal(await card.count(), 1);
      assert.equal(await card.getAttribute('data-closest-approach'), '2026-11-14T16:02:00.000Z');
      await clock(start);
      await page.waitForFunction(() => window.jobs.length === 3);
      assert.equal(await card.count(), 0);
      assert.equal(await state(), 'loading');
      await page.evaluate(() => window.jobs[2].send({ nadir_distance_km: NaN }));
      assert.equal(await state(), 'unavailable');
      assert.equal(await page.locator('#view .card').count(), 0);
      assert.match(await page.locator('#empty').innerText(), /predictions unavailable/);
    });
  } finally {
    await browser.close();
  }
});

test('Upcoming keeps expanded and collapsed days through refresh and clock rewind', async () => {
  const browser = await chromium.launch();
  try {
    await drive(browser, '', async (page, _paths, release, workers) => {
      release();
      const upcoming = page.locator('#upcoming-cards');
      const sections = upcoming.locator('details');
      const openDays = () => upcoming.locator('details[open]').evaluateAll(rows => rows.map(row => row.id));
      const restart = async (time, count) => {
        await Promise.all([page.waitForEvent('worker'), page.clock.setFixedTime(new Date(time))]);
        await page.locator('#view[data-prediction-state="ready"]').waitFor();
        assert.equal(workers.length, count);
      };
      await page.locator('#tab-upcoming').click();
      await page.locator('#view[data-prediction-state="ready"]').waitFor();
      await sections.first().locator('summary').click();
      await sections.nth(1).locator('summary').click();
      const selected = await openDays();
      assert.equal(selected.length, 1);
      await restart('2026-11-14T16:00:00Z', 2);
      assert.deepEqual(await openDays(), selected);
      await sections.nth(1).locator('.card').first().waitFor();
      await sections.nth(1).locator('summary').click();
      await restart('2026-11-14T15:00:00Z', 3);
      assert.deepEqual(await openDays(), []);
      const hide = persisted => page.evaluate(persisted => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted }));
      }, persisted);
      await hide(true);
      assert.ok(await sections.count() > 0);
      await hide(false);
      assert.equal(await sections.count(), 0);
      assert.equal(await page.locator('#cards > .card').count(), 0);
    });
  } finally {
    await browser.close();
  }
});

// WebKit's screenshot helper tries to inject a stylesheet. Keep the strict
// policy on both engines and sample the synthetic raster and label in Chromium.
async function mapPixels(page, selector = '.atlas-surface') {
  const clip = await page.locator(selector).boundingBox();
  const png = await page.screenshot({ clip, caret: 'initial' });
  return page.evaluate(async body => {
    const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let day = 0, night = 0, label = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r === 31 && g === 131 && b === 196) day++;
      if (r === 55 && g === 19 && b === 69) night++;
      if (r === 255 && g === 0 && b === 136) label++;
    }
    return { day, night, label };
  }, png.toString('base64'));
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' draws a bundled Map only on demand, with no external imagery or storage', async () => {
    const browser = await engine.launch();
    try {
      await drive(browser, 'offline-map', async page => {
        const pane = page.locator('#offline-map');
        const button = name => pane.getByRole('button', { name, exact: true });
        const calls = () => page.evaluate(() => window.calls.filter(c => c.startsWith('map:')));
        const closed = await page.evaluate(async () => {
          const host = window.__opdHostFactory();
          const raster = 'snap-map://blue-marble-baseline/';
          const blocked = [];
          for (const path of ['../bad', '00/0/0.png', '0/0/1.png', '5/32/1.png', '6/0/0.png',
            '5/01/0.png', '0/0/0.png?test', '0/0/0.png#hash', '0/-1/0.png']) {
            try { await host.request(raster + path); } catch { blocked.push(path); }
          }
          for (const init of [{ method: 'POST' }, { body: '' }, { headers: {} }]) {
            try { await host.request(raster + '0/0/0.png', init); } catch { blocked.push('options'); }
          }
          for (const id of ['esri-dark', 'gibs-blue-marble', 'natural-earth-coastline']) {
            try { host.tileUrl(id, 'https://snap.invalid/{z}/{x}/{y}.png'); } catch { blocked.push(id); }
          }
          return blocked.length;
        });
        assert.equal(closed, 15);
        assert.deepEqual(await calls(), []);
        await page.locator('#tab-map').click();
        await page.locator('#offline-map[data-state="ready"]').waitFor();
        const idle = () => page.locator('#offline-map[aria-busy="false"]').waitFor();
        await idle();
        if (engine === chromium) {
          const pixels = await mapPixels(page);
          assert.ok(pixels.day > 10_000 && pixels.night === 0 && pixels.label > 50, JSON.stringify(pixels));
        }
        const credits = await pane.locator('.atlas-credit').innerText();
        for (const row of JSON.parse(file(root, 'app/tiles/pack.lock.json')).assets) {
          assert.ok(credits.includes(row.attribution.replace(/<[^>]+>/g, '')), row.id);
        }
        assert.ok(await pane.locator('.atlas-iss').isVisible());
        assert.ok((await calls()).includes('map:natural-earth-lines-labels.geojson'));
        assert.ok((await calls()).some(url => url.startsWith('map:blue-marble-baseline/')));
        assert.ok(!(await calls()).some(url => url.startsWith('map:black-marble-2016-baseline/')));
        await button('Night').click();
        await page.waitForFunction(() => window.calls.some(url => url.startsWith('map:black-marble-2016-baseline/')));
        assert.equal(await button('Night').getAttribute('aria-pressed'), 'true');
        assert.equal(await button('Day').getAttribute('aria-pressed'), 'false');
        await button('Labels').click();
        assert.equal(await button('Labels').getAttribute('aria-pressed'), 'false');
        await idle();
        if (engine === chromium) {
          const pixels = await mapPixels(page);
          assert.ok(pixels.night > 10_000 && pixels.day === 0 && pixels.label === 0, JSON.stringify(pixels));
        }
        await button('Center on ISS').click();
        const level = pane.locator('.atlas-level');
        assert.equal(await level.innerText(), 'Zoom 3');
        await idle();
        const before = await pane.locator('.atlas-iss').boundingBox();
        await page.mouse.move(before.x + 40, before.y + 40);
        await page.mouse.down();
        await page.mouse.move(before.x + 100, before.y + 40, { steps: 8 });
        await page.mouse.up();
        await idle();
        const after = await pane.locator('.atlas-iss').boundingBox();
        assert.ok(after.x > before.x + 35);
        for (const zoom of [4, 5, 6, 7]) {
          await button('Zoom in').click();
          await page.waitForFunction(z => document.querySelector('.atlas-level').textContent === z,
            'Zoom ' + zoom + (zoom > 5 ? ' · enlarged' : ''));
        }
        assert.ok(await button('Zoom in').isDisabled());
        await idle();
        if (engine === chromium) assert.ok((await mapPixels(page)).night > 10_000);
        await page.waitForFunction(() => window.calls.some(url => url.startsWith('map:black-marble-2016-baseline/5/')));
        for (const key of await calls()) {
          if (key === 'map:natural-earth-lines-labels.geojson') continue;
          const tile = /^map:(?:blue-marble-baseline|black-marble-2016-baseline)\/([0-5])\/(0|[1-9]\d?)\/(0|[1-9]\d?)\.png$/.exec(key);
          assert.ok(tile && +tile[2] < 2 ** tile[1] && +tile[3] < 2 ** tile[1], key);
        }
        await page.locator('#tab-queue').click();
        assert.ok(await pane.isHidden());
        await page.locator('#cards .card').first().waitFor();
        await page.locator('#tab-map').click();
        assert.equal(await button('Labels').getAttribute('aria-pressed'), 'false');
        assert.equal(await button('Night').getAttribute('aria-pressed'), 'true');
        assert.equal(await level.innerText(), 'Zoom 7 · enlarged');
        await button('Zoom out').click();
        await page.waitForFunction(() => document.querySelector('.atlas-level').textContent === 'Zoom 6 · enlarged');
        await button('Day').click();
        await button('Labels').click();
        assert.equal(await button('Labels').getAttribute('aria-pressed'), 'true');
        assert.equal(await button('Day').getAttribute('aria-pressed'), 'true');
        assert.deepEqual(await page.evaluate(() => window.calls.filter(c => ['browser store', 'policy violation'].includes(c))), []);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
        assert.equal(await pane.locator('canvas').count(), 0);
      });
    } finally {
      await browser.close();
    }
  });
}

test('a missing label pack leaves Queue and the signed-out status intact', async () => {
  const browser = await chromium.launch();
  try {
    await drive(browser, 'offline-map-missing', async page => {
      await page.locator('#tab-map').click();
      await page.locator('#offline-map[data-state="error"]').waitFor();
      assert.match(await page.locator('.atlas-message').innerText(), /unavailable/);
      assert.ok(await page.getByRole('button', { name: 'Labels', exact: true }).isDisabled());
      assert.equal(await page.getByRole('button', { name: 'Labels', exact: true }).getAttribute('aria-pressed'), 'false');
      await page.locator('#tab-queue').click();
      await page.locator('#cards .card').first().waitFor();
      assert.match(await page.locator('#status-banner').innerText(), /Signed out/);
    });
  } finally {
    await browser.close();
  }
});

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' opens a predicted pass on the local map and returns to the same card', async () => {
    const browser = await engine.launch();
    try {
      await drive(browser, 'offline-map', async page => {
        const view = page.locator('#view');
        await page.locator('#view[data-prediction-state="ready"]').waitFor();
        assert.equal(await page.locator('#cards .show-target').count(), 5);
        assert.equal(await page.evaluate(() => window.calls.some(c => c.startsWith('map:'))), false);
        for (const [source, width, height, index] of [['Queue', 320, 568, 0], ['Upcoming', 820, 1180, 16]]) {
          await page.setViewportSize({ width, height });
          await page.locator('#tab-' + source.toLowerCase()).click();
          const row = page.locator(source === 'Queue' ? '#cards .card' : '#upcoming-cards .card').nth(index);
          const name = await row.locator('.card-name').textContent();
          const utc = await row.locator('time').getAttribute('datetime');
          const locate = row.getByRole('button', { name: 'Show on map', exact: true });
          await locate.scrollIntoViewIfNeeded();
          const before = await row.evaluate(node => node.getBoundingClientRect().top);
          await locate.click();
          await page.locator('#offline-map[data-state="ready"][aria-busy="false"]').waitFor();
          const selection = page.locator('.atlas-preview');
          assert.equal(await selection.locator('strong').textContent(), name);
          assert.equal(await selection.locator('time').getAttribute('datetime'), utc);
          assert.match(await selection.innerText(), /UTC/);
          assert.ok(await selection.evaluate(node => node.scrollWidth <= node.clientWidth));
          const pin = page.locator('.atlas-target');
          assert.equal(await pin.count(), 1);
          assert.equal(await pin.getAttribute('aria-label'), name);
          assert.ok(await pin.evaluate(node => {
            const { x, y, width, height } = node.getBoundingClientRect();
            const map = node.closest('.atlas-surface').getBoundingClientRect();
            return x + width / 2 >= map.left && x + width / 2 <= map.right &&
              y + height / 2 >= map.top && y + height / 2 <= map.bottom;
          }));
          assert.equal(await page.locator('.atlas-iss').textContent(), 'ISS');
          await selection.getByRole('button', { name: 'Back to ' + source }).click();
          assert.ok(await locate.evaluate(node => document.activeElement === node));
          assert.ok(Math.abs(await row.evaluate(node => node.getBoundingClientRect().top) - before) <= 1);
          assert.ok(await view.evaluate(node => !node.classList.contains('view-basemap')));
          assert.equal(await pin.count(), 0);
        }
        await page.locator('#tab-queue').click();
        const next = page.locator('#cards [data-closest-approach="2026-11-14T15:13:00.000Z"]').filter({ hasText: 'Athens' }).locator('.show-target');
        await next.click();
        await page.clock.setFixedTime(new Date('2026-11-14T15:08:30Z'));
        await page.locator('#cards [data-closest-approach="2026-11-14T15:08:30.000Z"]').waitFor({ state: 'detached' });
        await page.getByRole('button', { name: 'Back to Queue' }).click();
        assert.ok(await next.evaluate(node => document.activeElement === node), 'focus the replacement card');
        const strip = await page.locator('.tabs').boundingBox();
        await page.mouse.move(strip.x + 100, strip.y + 10);
        await page.mouse.down();
        await page.mouse.move(strip.x + 60, strip.y + 10);
        await page.locator('.tabs').evaluate(tabs =>
          tabs.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })));
        await page.mouse.up();
        await next.click();
        assert.ok(await page.locator('#offline-map').isVisible(), 'a cancelled drag cannot suppress pass selection');
        await page.getByRole('button', { name: 'Back to Queue' }).click();
        assert.ok(await next.isVisible());
        await page.locator('#tab-map').click();
        assert.ok(await page.locator('.atlas-preview').isHidden());
        assert.deepEqual(await page.evaluate(() => window.calls.filter(c =>
          c === 'browser store' || c === 'policy violation')), []);
      });
    } finally {
      await browser.close();
    }
  });
}

testOfflineIss(drive, mapPixels);

test('leaving ISS retires the camera and its ready state before reopening', async () => {
  const browser = await chromium.launch();
  try {
    await drive(browser, 'offline-map-iss', async page => {
      const pane = page.locator('#offline-iss');
      const ready = page.locator('#offline-iss[data-state="ready"][aria-busy="false"] canvas');
      await page.locator('#tab-iss').click();
      await ready.waitFor();
      await page.locator('#tab-upcoming').click();
      assert.ok(await pane.isHidden());
      assert.equal(await pane.locator('canvas').count(), 0);
      assert.equal(await pane.getAttribute('data-state'), null);
      assert.equal(await pane.getAttribute('aria-busy'), null);
      await page.locator('#tab-iss').click();
      await ready.waitFor();
      assert.equal(await pane.locator('canvas').count(), 1);
    });
  } finally {
    await browser.close();
  }
});

test('WebKit preserves interpolation across adjacent enlarged ISS tiles', async () => {
  const browser = await webkit.launch();
  try {
    await drive(browser, 'offline-map-stripes', async page => {
      await page.evaluate(() => {
        // Green encodes the parent column. Alternating red exposes any clamped edge.
        const image = document.createElement('canvas');
        image.width = image.height = 256;
        const context = image.getContext('2d');
        for (let x = 0; x < 256; x++) {
          context.fillStyle = 'rgb(' + (x % 2 ? 255 : 0) + ',' + x + ',0)';
          context.fillRect(x, 0, 1, 256);
        }
        window.parentTile = image.toDataURL().split(',')[1];
        window.edges = [];
        const encode = OffscreenCanvas.prototype.convertToBlob;
        OffscreenCanvas.prototype.convertToBlob = function (...args) {
          if (this.width === 256 && this.height === 256) {
            const row = this.getContext('2d')?.getImageData(0, 128, 256, 1).data;
            if (row) {
              const last = 255 * 4;
              const span = row[last + 1] - row[1] + 1;
              if ([32, 64, 128].includes(span)) {
                if (row[1] > 0) window.edges.push(row[0]);
                if (row[last + 1] < 255) window.edges.push(255 - row[last]);
              }
            }
          }
          return encode.apply(this, args);
        };
      });
      await page.locator('#tab-iss').click();
      await page.locator('#offline-iss[data-state="ready"][aria-busy="false"]').waitFor();
      const edges = await page.evaluate(() => window.edges);
      assert.ok(edges.length > 0);
      // Each interior sample must contain color from the neighboring stripe.
      assert.ok(edges.every(value => value > 0 && value < 255), JSON.stringify(edges));
    });
  } finally {
    await browser.close();
  }
});

import { testPlan } from './ios-plan-proof.mjs';
testPlan(drive);

// Keep these destructive build checks after all tests using the built assets.
test('an undeclared dependency cannot join the public build', () => {
  const entry = join(cwd, 'src/ios.ts');
  const original = readFileSync(entry, 'utf8');
  writeFileSync(join(cwd, 'src/extra.ts'), 'console.log("unexpected")');
  writeFileSync(entry, "import './extra';\n" + original);
  try {
    const build = run();
    assert.equal(build.status, 1);
    assert.match(build.stderr, /Unexpected public shell dependency/);
  } finally {
    writeFileSync(entry, original);
  }
});

test('an undeclared worker dependency fails the build', () => {
  const entry = join(cwd, 'src/plan-extend/public-worker.ts');
  const original = readFileSync(entry, 'utf8');
  writeFileSync(join(cwd, 'src/worker-extra.ts'), 'console.log("unexpected")');
  writeFileSync(entry, "import '../worker-extra';\n" + original);
  try {
    const build = run();
    assert.equal(build.status, 1);
    assert.match(build.stderr, /Unexpected public worker dependency/);
  } finally {
    writeFileSync(entry, original);
  }
});
