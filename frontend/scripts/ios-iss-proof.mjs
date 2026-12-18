import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';

export function testOfflineIss(drive, mapPixels) {
  for (const engine of [chromium, webkit]) {
    test(engine.name() + ' draws the moving ISS Earth view through the signed-out map gateway', async () => {
      const browser = await engine.launch();
      try {
        await drive(browser, 'offline-map-iss', async page => {
          const pane = page.locator('#offline-iss');
          const button = name => pane.getByRole('button', { name, exact: true });
          const idle = () => page.locator('#offline-iss[data-state="ready"][aria-busy="false"]').waitFor();
          const calls = () => page.evaluate(() => window.calls.filter(c => c.startsWith('map:')));
          assert.deepEqual(await calls(), []);
          await page.clock.setFixedTime(new Date('2026-11-14T10:26:38Z'));
          await page.locator('#tab-iss').click();
          await idle();
          assert.ok(await page.locator('#queue-pane').isHidden());
          assert.ok(await page.locator('#offline-map').isHidden());
          assert.ok(await pane.locator('canvas').isVisible());
          const credit = await pane.locator('.atlas-credit').innerText();
          assert.match(credit, /NASA/);
          assert.match(credit, /Blue Marble/);
          assert.match(credit, /Black Marble/);
          await button('Narrow ISS view').click();
          await idle();
          assert.equal(await pane.locator('output').innerText(), '40° FOV');
          await pane.getByText('Bengaluru', { exact: true }).waitFor();
          assert.equal(await pane.locator('.iss-place-town').count(), 0);
          await button('Narrow ISS view').click();
          await idle();
          assert.equal(await pane.locator('output').innerText(), '18° FOV');
          const town = pane.getByText('Tumakuru', { exact: true });
          await town.waitFor();
          if (engine === chromium) {
            const pixels = await mapPixels(page, '.earth-camera');
            assert.ok(pixels.day > 10_000 && pixels.night === 0, JSON.stringify(pixels));
          }
          const tiles = await calls();
          const footprints = layer => [...new Set(tiles.filter(x => x.startsWith('map:' + layer + '/'))
            .map(x => x.slice(x.indexOf('/') + 1)))].sort();
          const day = footprints('blue-marble-baseline');
          assert.ok(day.some(path => path.startsWith('5/')), 'zoom uses the bundled parent');
          assert.deepEqual(footprints('black-marble-2016-baseline'), day);
          const before = await town.boundingBox();
          await page.clock.setFixedTime(new Date('2026-11-14T10:26:39Z'));
          await page.waitForFunction(y => {
            const node = [...document.querySelectorAll('.iss-place-town')].find(el => el.textContent === 'Tumakuru');
            return node && Math.abs(node.getBoundingClientRect().y - y) > 1;
          }, before.y);
          await button('ISS labels').click();
          assert.equal(await pane.locator('.iss-place').count(), 0);
          await button('ISS labels').click();
          await page.clock.setFixedTime(new Date('2026-11-15T07:06:06Z'));
          await pane.getByText('Galveston', { exact: true }).waitFor();
          await idle();
          if (engine === chromium) {
            const pixels = await mapPixels(page, '.earth-camera');
            assert.ok(pixels.night > 10_000 && pixels.day === 0, JSON.stringify(pixels));
          }
          await button('Widen ISS view').click();
          await idle();
          assert.equal(await pane.locator('output').innerText(), '40° FOV');
          await page.locator('#tab-queue').click();
          assert.ok(await pane.isHidden());
          assert.equal(await pane.locator('canvas').count(), 0);
          assert.deepEqual(await page.evaluate(() => window.calls.filter(c =>
            c === 'browser store' || c === 'policy violation')), []);
        });
      } finally {
        await browser.close();
      }
    });
  }

  test('reselecting ISS discards a failed renderer and opens a fresh scene', async () => {
    const browser = await chromium.launch();
    try {
      await drive(browser, 'offline-map-failure', async page => {
        const tab = page.locator('#tab-iss');
        await tab.click();
        await page.locator('#offline-iss[data-state="error"]').waitFor();
        assert.equal(await page.locator('#offline-iss').getAttribute('aria-busy'), 'false');
        assert.equal(await page.locator('#offline-iss button:disabled').count(), 3);
        const failed = await page.locator('#offline-iss canvas').elementHandle();
        await page.evaluate(() => { window.restoreMap = true; });
        await tab.click();
        await page.locator('#offline-iss[data-state="ready"]').waitFor();
        assert.equal(await failed.evaluate(node => node.isConnected), false);
        assert.ok(await page.getByRole('button', { name: 'Narrow ISS view' }).isEnabled());
        assert.ok(await page.getByRole('button', { name: 'ISS labels' }).isEnabled());
        assert.equal(await page.locator('#offline-iss canvas').count(), 1);
        assert.ok((await mapPixels(page, '.earth-camera')).day > 10_000);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
        assert.equal(await page.locator('#offline-iss canvas').count(), 0);
      });
    } finally {
      await browser.close();
    }
  });
}
