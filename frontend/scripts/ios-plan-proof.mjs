import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';

// A fixture coastline crosses the Plan at both XYZ 4 and 7. At the test
// nadir the center is x=109 on z4 and x=218 on the z5 parent tile.
async function installCoast(page) {
  await page.evaluate(() => {
    const image = document.createElement('canvas');
    image.width = image.height = 256;
    const ctx = image.getContext('2d');
    ctx.fillStyle = '#1f83c4';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = '#17a367';
    ctx.fillRect(0, 0, 110, 256);
    ctx.fillRect(190, 0, 30, 256);
    window.parentTile = image.toDataURL().split(',')[1];
    // Keep only the test canvas readable after presentation. A WebKit
    // screenshot injects a stylesheet that the offline shell's CSP rejects.
    const create = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, options) {
      if (type === 'webgl2' && this.closest('.plan-map')) {
        return create.call(this, type, { ...options, preserveDrawingBuffer: true });
      }
      return create.call(this, type, options);
    };
  });
}

async function probeCoast(plan) {
  const colors = await plan.locator('canvas').evaluate(canvas => {
    const gl = canvas.getContext('webgl2');
    return [-64, 64].map(offset => {
      const pixel = new Uint8Array(4);
      const x = canvas.width * (0.5 + offset / canvas.clientWidth);
      gl.readPixels(x, canvas.height / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [...pixel];
    });
  });
  assert.deepEqual(colors, [[23, 163, 103, 255], [31, 131, 196, 255]]);
}

async function trackGeometry(plan) {
  const result = await plan.evaluate(panel => {
    const box = panel.querySelector('.plan-map').getBoundingClientRect();
    const marker = panel.querySelector('.atlas-iss').getBoundingClientRect();
    const tracks = [...panel.querySelectorAll('polyline')].map(node =>
      [...node.points].map(({ x, y }) => [x, y]));
    return { x: marker.x + marker.width / 2 - box.x, y: marker.y + marker.height / 2 - box.y,
      w: box.width, h: box.height, tracks };
  });
  const { x, y, w, h, tracks } = result;
  assert.ok(Math.hypot(x - w / 2, y - h / 2) < 1);
  assert.equal(tracks.length, 2);
  for (const segment of tracks) {
    assert.ok(segment.length > 10);
    assert.ok(Math.hypot(segment[0][0] - x, segment[0][1] - y) < 1);
    assert.ok(Math.hypot(segment.at(-1)[0] - x, segment.at(-1)[1] - y) > 60);
  }
  return tracks;
}

export function testPlan(drive) {
  for (const engine of [chromium, webkit]) {
    test(engine.name() + ' follows the ISS in the offline iPad Plan and overzooms its local raster', async () => {
      const browser = await engine.launch();
      try {
        await drive(browser, 'offline-map-stripes', async page => {
          await installCoast(page);
          const plan = page.getByRole('region', { name: 'ISS Plan' });
          const zoomIn = plan.getByRole('button', { name: 'Zoom in Plan' });
          const zoomOut = plan.getByRole('button', { name: 'Zoom out Plan' });
          const idle = () => page.locator('.earth-plan[data-state="ready"][aria-busy="false"]').waitFor();
          const level = async n => {
            await idle();
            assert.equal(await plan.locator('.atlas-level').innerText(), 'Zoom ' + n + (n > 5 ? ' · enlarged' : ''));
          };
          const at = async time => {
            await page.clock.setFixedTime(new Date('2026-11-14T' + time + 'Z'));
            await plan.getByText(time + ' UTC', { exact: true }).waitFor();
            await idle();
          };
          await page.setViewportSize({ width: 1024, height: 768 });
          await page.clock.setFixedTime(new Date('2026-11-14T10:26:38Z'));
          await page.locator('#tab-iss').click();
          await level(4);
          await page.locator('#offline-iss[data-state="ready"]').waitFor();
          await plan.getByRole('heading', { name: 'Plan' }).waitFor();
          assert.equal(await plan.locator('time').innerText(), '10:26:38 UTC');
          const left = await plan.boundingBox();
          const right = await page.locator('.earth-camera').boundingBox();
          assert.ok(left.x + left.width <= right.x && left.width >= 250 && left.width < right.width);
          const credit = plan.locator('.atlas-credit');
          assert.match(await credit.innerText(), /Blue Marble Next Generation courtesy of NASA/);
          assert.ok((await credit.boundingBox()).y + (await credit.boundingBox()).height <= 768);
          const calls = () => page.evaluate(() => window.calls.filter(c => c.startsWith('map:')));
          const initial = await calls();
          assert.ok(initial.includes('map:blue-marble-baseline/4/11/7.png'));
          await probeCoast(plan);
          await trackGeometry(plan);
          for (const n of [5, 6, 7]) {
            await zoomIn.click();
            await level(n);
          }
          assert.ok(await zoomIn.isDisabled());
          const reads = (await calls()).slice(initial.length);
          assert.ok(reads.includes('map:blue-marble-baseline/5/22/14.png'));
          assert.ok(reads.every(key => key.startsWith('map:blue-marble-baseline/5/')));
          await probeCoast(plan);
          await page.setViewportSize({ width: 1024, height: 1366 });
          for (const n of [6, 5, 4, 3]) {
            await zoomOut.click();
            await level(n);
          }
          assert.ok(await zoomOut.isDisabled());
          await at('10:45:26'); // Northern latitude limit at the tallest iPad fit.
          await trackGeometry(plan);
          await at('10:50:26');
          const before = await trackGeometry(plan);
          await at('10:50:27');
          const after = await trackGeometry(plan);
          assert.notDeepEqual(before, after);
          for (const half of [...before, ...after]) {
            for (let i = 1; i < half.length; i++) assert.ok(Math.abs(half[i][0] - half[i - 1][0]) < 12);
          }
          const camera = await page.locator('.earth-camera canvas').elementHandle();
          for (const [width, height] of [[844, 390], [390, 844]]) {
            await page.setViewportSize({ width, height });
            await plan.waitFor({ state: 'detached' });
            assert.equal(await camera.evaluate(node => node.isConnected), true);
            assert.equal(await page.locator('#offline-iss canvas').count(), 1);
          }
          await page.setViewportSize({ width: 820, height: 1180 });
          await level(4);
          await page.locator('#tab-upcoming').click();
          assert.equal(await page.locator('#offline-iss canvas, .earth-plan').count(), 0);
          assert.deepEqual(await page.evaluate(() => window.calls.filter(c =>
            c === 'browser store' || c === 'policy violation')), []);
        });
      } finally {
        await browser.close();
      }
    });
  }

  test('a slow iPad Plan publishes its completed zoom while catching up with the ISS', async () => {
    const browser = await chromium.launch();
    try {
      await drive(browser, 'offline-map-stripes', async page => {
        await installCoast(page);
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.clock.setFixedTime(new Date('2026-11-14T10:26:38Z'));
        await page.locator('#tab-iss').click();
        const plan = page.locator('.earth-plan');
        const plus = plan.getByRole('button', { name: 'Zoom in Plan' });
        await plan.getByText('Zoom 4', { exact: true }).waitFor();
        await page.locator('#offline-iss[data-state="ready"]').waitFor();
        await page.evaluate(() => {
          const tile = window.parentTile;
          const initial = new Promise(resolve => { window.finishFirst = () => resolve(tile); });
          const latest = new Promise(resolve => { window.finishLast = () => resolve(tile); });
          Object.defineProperty(window, 'parentTile', {
            get() {
              const path = window.calls.at(-1);
              if (path === 'map:blue-marble-baseline/5/22/14.png') {
                window.firstPending = true;
                return initial;
              }
              if (path === 'map:blue-marble-baseline/5/0/11.png') {
                window.lastPending = true;
                return latest;
              }
              return tile;
            },
          });
        });
        await plus.click();
        await page.waitForFunction(() => window.firstPending);
        assert.ok(await plus.isDisabled());
        const position = await page.locator('#iss-now').textContent();
        await page.clock.setFixedTime(new Date('2026-11-14T10:50:27Z'));
        await page.waitForFunction(old => document.querySelector('#iss-now').textContent !== old, position);
        assert.equal(await plan.locator('time').innerText(), '10:26:38 UTC');
        await page.evaluate(() => window.finishFirst());
        await page.waitForFunction(() => window.lastPending);
        await plan.getByText('10:50:27 UTC', { exact: true }).waitFor();
        assert.equal(await plan.locator('.atlas-level').innerText(), 'Zoom 5');
        assert.ok(await plus.isEnabled());
        await page.evaluate(() => window.finishLast());
        await plus.click();
        await plan.getByText('Zoom 6 · enlarged', { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.calls.filter(c =>
          c === 'browser store' || c === 'policy violation')), []);
      });
    } finally {
      await browser.close();
    }
  });

  test('a failed iPad Plan retries independently and preserves the warm Map gateway', async () => {
    const browser = await chromium.launch();
    try {
      await drive(browser, 'offline-map', async page => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.locator('#tab-map').click();
        const atlas = page.locator('#offline-map[data-state="ready"][aria-busy="false"]');
        await atlas.waitFor();
        await page.locator('#tab-iss').click();
        const pane = page.locator('.earth-plan');
        const ready = page.locator('.earth-plan[data-state="ready"] canvas');
        await ready.waitFor();
        const camera = await page.locator('.earth-camera canvas').elementHandle();
        const old = await ready.elementHandle();
        await old.evaluate(node => node.dispatchEvent(new Event('webglcontextlost', { cancelable: true })));
        await pane.getByText('Plan unavailable', { exact: true }).waitFor();
        assert.equal(await pane.getAttribute('aria-busy'), 'false');
        assert.equal(await pane.locator('button:disabled').count(), 2);
        await pane.getByRole('button', { name: 'Retry Plan' }).click();
        await ready.waitFor();
        assert.equal(await old.evaluate(node => node.isConnected), false);
        assert.equal(await camera.evaluate(node => node.isConnected), true);
        await page.locator('#tab-map').click();
        assert.equal(await pane.count(), 0);
        const count = () => page.evaluate(() => window.calls.filter(c => c.startsWith('map:black-marble')).length);
        const before = await count();
        await atlas.getByRole('button', { name: 'Night' }).click();
        await atlas.waitFor();
        assert.ok(await count() > before);
        assert.deepEqual(await page.evaluate(() => window.calls.filter(c =>
          c === 'browser store' || c === 'policy violation')), []);
      });
    } finally {
      await browser.close();
    }
  });
}
