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
  for (const name of ['VERSION', 'targets.json', 'app/baseline/__init__.py', 'app/baseline/build.py',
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
  assert.ok(names.includes('glyphs/Open Sans Regular/0-255.pbf'));
  assert.equal(file(web, 'index.html').includes("connect-src 'none'"), true);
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
  try {
    const page = await context.newPage();
    const reads = {};
    for (const [path, ref] of Object.entries(index.routes)) reads[path] = file(native, 'baseline/' + ref.path);
    for (const { path } of assets.filter(a => a.path.endsWith('.json'))) reads['/' + path] = file(web, path);
    const fixture = { startup: index.startup, snapshot: file(native, 'baseline/snapshot.json'), reads, fault };
    page.on('pageerror', () => errors.push('page error'));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (url.origin !== 'https://snap.invalid' || !assets.some(entry => entry.path === path) ||
          !/\.(html|css|js|woff2)$/.test(path)) {
        errors.push('unexpected request');
        return route.abort();
      }
      return route.fulfill({ path: join(web, path) });
    });
    await page.addInitScript(({ startup, snapshot, reads, fault }) => {
      const calls = window.calls = [];
      window.addEventListener('securitypolicyviolation', () => calls.push('policy violation'));
      for (const key of ['localStorage', 'sessionStorage', 'indexedDB']) {
        Object.defineProperty(window, key, { get() { calls.push('browser store'); throw new Error(); } });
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
    }, fixture);
    await page.clock.setFixedTime(new Date('2026-11-14T15:00:00Z'));
    await page.goto('https://snap.invalid/?u=ignored');
    await page.locator('#status-banner:not(.banner-loading)').waitFor();
    await check(page, Object.keys(reads));
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' uses the signed-out SNAP shell offline', async () => {
    const browser = await engine.launch();
    try {
      await drive(browser, '', async (page, paths) => {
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
        await page.clock.setFixedTime(new Date('2026-11-17T15:00:00Z'));
        await page.locator('#status-banner.banner-orange').waitFor();
        assert.match(await page.locator('#status-banner').innerText(), /TLE 80h old/);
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
      await drive(browser, fault, async page => {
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
