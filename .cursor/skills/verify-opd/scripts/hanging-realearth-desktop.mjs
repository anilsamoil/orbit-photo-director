import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { serveSnap } from './context-state-fixture.mjs';
import { assignedChromePort, connectCdp, startChrome } from './drive.mjs';

const evidencePath = process.env.OPD_VERIFY_HANG_EVIDENCE;
if (!evidencePath) throw new Error('OPD_VERIFY_HANG_EVIDENCE is required');

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reapChrome(pid) {
  if (!pid) return;
  const signal = (name) => {
    try { process.kill(-pid, name); } catch { /* the group is already gone */ }
  };
  if (!groupAlive(pid)) return;
  signal('SIGTERM');
  const termDeadline = performance.now() + 2_000;
  while (performance.now() < termDeadline) {
    if (!groupAlive(pid)) return;
    await sleep(50);
  }
  signal('SIGKILL');
  const killDeadline = performance.now() + 1_000;
  while (performance.now() < killDeadline) {
    if (!groupAlive(pid)) return;
    await sleep(50);
  }
  if (groupAlive(pid)) throw new Error(`chrome process group ${pid} is still alive`);
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}

async function waitFor(cdp, expression) {
  const deadline = performance.now() + 45_000;
  while (performance.now() < deadline) {
    const value = await evaluate(cdp, expression);
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${expression}`);
}

const home = mkdtempSync(resolve(tmpdir(), 'opd-realearth-desktop-'));
let served;
let pid;
let cdp;
const failures = [];
try {
  served = await serveSnap();
  pid = startChrome(home, 0);
  const port = await assignedChromePort(resolve(home, 'chrome-profile'));
  cdp = await connectCdp(port);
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
  const deadline = performance.now() + 40_000;
  let matched = null;
  let pinned = null;
  while (performance.now() < deadline) {
    let evidence;
    try {
      evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await sleep(Math.min(200, Math.max(0, deadline - performance.now())));
      continue;
    }
    pinned = evidence.pinnedProduct;
    matched = (evidence.requests || []).map((url) => {
      try { return new URL(url).searchParams.get('products'); }
      catch { return null; }
    }).find((product) => product === pinned) ?? null;
    if (matched) break;
    await sleep(Math.min(200, Math.max(0, deadline - performance.now())));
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
} catch (error) {
  failures.push(error);
} finally {
  try { cdp?.close(); } catch (error) { failures.push(error); }
  try { await reapChrome(pid); } catch (error) { failures.push(error); }
  try { if (served) await served.close(); } catch (error) { failures.push(error); }
  try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (error) { failures.push(error); }
}
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, failures.map((error) => error.message).join('; '));
