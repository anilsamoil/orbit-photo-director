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
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', () => errors.push('page error'));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const reply = files.get(url.pathname + url.search);
      if (url.origin !== 'https://snap.invalid' || !reply || route.request().method() !== 'GET') {
        errors.push('unexpected request');
        return route.abort();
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
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
