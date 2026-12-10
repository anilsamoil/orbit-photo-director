import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { serveSnap } from './context-state-fixture.mjs';
import { connectCdp, startChrome } from './drive.mjs';

const evidencePath = process.env.OPD_VERIFY_HANG_EVIDENCE;
if (!evidencePath) throw new Error('OPD_VERIFY_HANG_EVIDENCE is required');

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}

async function waitFor(cdp, expression) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const value = await evaluate(cdp, expression);
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${expression}`);
}

const home = mkdtempSync(resolve(tmpdir(), 'opd-realearth-desktop-'));
const served = await serveSnap();
const debugPort = 9400 + Math.floor(Math.random() * 400);
const pid = startChrome(home, debugPort);
try {
  const cdp = await connectCdp(debugPort);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: `${served.url}/?e2e` });
    await waitFor(cdp, `document.getElementById('tab-map') ? true : null`);
    await evaluate(cdp, `document.getElementById('tab-map').click()`);
    await waitFor(cdp, `window.__opdMap && window.__opdMap.getLayer && window.__opdMap.getLayer('iss-track-layer') ? true : null`);
    await evaluate(cdp, `(() => {
      const follow = document.getElementById('toggle-follow-iss');
      if (follow && follow.getAttribute('aria-pressed') === 'true') follow.click();
      window.__opdMap.jumpTo({ center: [0, 0], zoom: 3 });
      const ir = document.getElementById('toggle-ir');
      if (ir && ir.getAttribute('aria-pressed') !== 'true') ir.click();
      return true;
    })()`);
    const deadline = Date.now() + 40_000;
    let matched = null;
    let pinned = null;
    while (Date.now() < deadline) {
      let evidence;
      try {
        evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await sleep(200);
        continue;
      }
      pinned = evidence.pinnedProduct;
      matched = (evidence.requests || []).map((url) => {
        try { return new URL(url).searchParams.get('products'); }
        catch { return null; }
      }).find((product) => product === pinned) ?? null;
      if (matched) break;
      await sleep(200);
    }
    if (!matched) throw new Error(`desktop chrome did not request /api/image products=${pinned}`);
    const active = await evaluate(cdp, `(() => {
      const map = window.__opdMap;
      const sources = map.getStyle().sources || {};
      const products = [];
      for (const id of Object.keys(sources)) {
        if (!id.startsWith('geo-ir-')) continue;
        if (map.getLayoutProperty(id + '-layer', 'visibility') === 'none') continue;
        for (const tile of sources[id].tiles || []) {
          const upstream = new URLSearchParams(String(tile).split('?')[1] || '').get('u');
          if (!upstream) continue;
          try {
            const value = new URL(upstream).searchParams.get('products');
            if (value) products.push(value);
          } catch { /* not a pinned RealEarth template */ }
        }
      }
      return products;
    })()`);
    if (!Array.isArray(active) || !active.includes(matched)) {
      throw new Error(`pinned request ${matched} is not an active source product ${JSON.stringify(active)}`);
    }
  } finally {
    cdp.close();
  }
} finally {
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  await sleep(300);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await served.close();
}
