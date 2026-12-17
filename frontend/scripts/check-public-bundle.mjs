import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';

const load = name => JSON.parse(readFileSync(join(process.argv[2], name), 'utf8'));
const { startup, snapshot, reads, answers } = load('response.json');
const files = new Map();
for (const [index, probe] of load('probes.json').entries()) {
  if (probe.surface !== 'request') files.set(probe.path, answers[index]);
}
const workerPaths = [...files.keys()].filter(path => /^\/assets\/public-worker-[A-Za-z0-9_-]+\.m?js$/.test(path));
assert.equal(workerPaths.length, 1);
const [workerPath] = workerPaths;
assert.equal(files.get(workerPath).mime, 'text/javascript');
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', () => errors.push('page error'));
    let workerRequests = 0;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const reply = files.get(url.pathname + url.search);
      if (url.origin !== 'https://snap.invalid' || !reply || route.request().method() !== 'GET') {
        errors.push('unexpected request');
        return route.abort();
      }
      if (url.pathname === workerPath) {
        workerRequests++;
        await pending;
      }
      return route.fulfill({ body: Buffer.from(reply.data, 'base64'), contentType: reply.mime });
    });
    await page.addInitScript(({ startup, snapshot, reads }) => {
      window.__opdIOS = {
        startup: async () => startup,
        snapshot: async () => snapshot,
        read: async path => reads[path],
      };
    }, { startup, snapshot, reads });
    await page.clock.setFixedTime(new Date('2026-11-14T15:00:00Z'));
    await page.goto('https://snap.invalid/');
    await page.locator('#status-banner:not(.banner-loading)').waitFor();
    assert.match(await page.locator('#status-banner').innerText(), /Signed out · 146 public targets .*7\.7 h old/);
    assert.ok(await page.locator('#empty').isVisible());
    assert.match(await page.locator('#iss-now').innerText(), /°[NS].*°[EW]/);
    assert.equal(await page.locator('#view').getAttribute('data-prediction-state'), 'loading');
    release();
    await page.locator('#view[data-prediction-state="ready"]').waitFor();
    assert.equal(workerRequests, 1);
    const queue = page.locator('#cards > .card[data-provenance="device"]');
    assert.equal(await queue.count(), 5);
    assert.equal(await queue.first().getAttribute('data-closest-approach'), '2026-11-14T15:08:30.000Z');
    assert.ok(await page.locator('#empty').isHidden());
    await page.locator('#tab-upcoming').click();
    const upcoming = page.locator('#upcoming-cards');
    assert.equal(await upcoming.getAttribute('data-pass-count'), '2212');
    const first = upcoming.locator('.card').first();
    assert.ok(await first.isVisible());
    assert.equal(await first.getAttribute('data-closest-approach'), '2026-11-14T16:40:30.000Z');
    assert.match(await first.innerText(), /geometry only/);
    assert.match(await first.innerText(), /approximate/);
    const day = upcoming.locator('details').last();
    await day.locator('summary').click();
    const last = day.locator('.card').last();
    await last.waitFor();
    assert.equal(await last.getAttribute('data-closest-approach'), '2026-11-21T14:53:00.000Z');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
