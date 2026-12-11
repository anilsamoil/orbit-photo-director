#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { driveMapBearingCommit } from './bearing-commit.mjs';
import { driveMapBearing } from './bearing-retarget.mjs';
import { driveMapPagehide } from './corner-pagehide.mjs';
import { BROWSER_FEATURES, driveFeatures, driveMapCorner, stopBrowsers } from './drive.mjs';
import { driveLaunchShotForecast } from './launch-shot-forecast.mjs';
import { driveMapHold } from './map-hold.mjs';
import { driveMapImport } from './map-import-failure.mjs';
import { drivePinFit } from './pin-fit.mjs';
import { drivePinTitle } from './pin-title.mjs';
import { driveMapLightning } from './map-lightning.mjs';
import { driveQueueLightning } from './queue-lightning.mjs';
import { drivePlanOpen } from './plan-open.mjs';
import { checkRasterOcr } from './raster-ocr.mjs';
import { driveMapSafeArea } from './safe-area-chrome.mjs';
import { driveSessionLock } from './session-lock.mjs';
import { closeFixtureBrowsers } from './fixture-session.mjs';
import { bostonTrackText, bodyForRequestPath, buildFixtures, discardDriveFixtures, driveStartMs, effectiveNowMs, FIXTURE_COOKIE, liveFixtureRoot, publishDriveFixtures, publishForecastEdgeCatalog, publishVerifyCatalog, readDriveClock, refreshLaunchClock, stampEventTimes } from './fixtures.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const frontendDir = resolve(repoRoot, 'frontend');
const featureDir = resolve(here, '../features');
const FEATURE_FILES = ['banner', 'topbar', 'queue', 'upcoming', 'map', 'hazards', 'launch-planner', 'iss', 'help', 'profile', 'log', 'phone', 'tracked', 'service-worker', 'ios', 'device-access'];

function homeDir() {
  return process.env.OPD_VERIFY_HOME || '/tmp/opd-verify/default';
}

function statePath(home = homeDir()) {
  return resolve(home, 'state.json');
}

function readState(home = homeDir()) {
  const file = statePath(home);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeState(state) {
  mkdirSync(state.home, { recursive: true });
  const file = statePath(state.home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file);
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
  }
  }
}

function bunBin() {
  if (process.env.OPD_VERIFY_BUN && existsSync(process.env.OPD_VERIFY_BUN)) return process.env.OPD_VERIFY_BUN;
  const homeBun = resolve(process.env.HOME || '', '.bun/bin/bun');
  if (existsSync(homeBun)) return homeBun;
  return 'bun';
}

function spawnDetached(command, args, cwd, logFile) {
  mkdirSync(dirname(logFile), { recursive: true });
  const log = openSync(logFile, 'a');
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return child.pid;
}

async function waitForHttp(url, timeoutMs = 30000) {
  const started = Date.now();
  let last = 'no response';
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 300));
  }
  throw new Error(`${url} not ready: ${last}`);
}

function isFixturePath(path) {
  return path === '/manifest.json'
    || path.startsWith('/v/verify/')
    || path === '/launch/latest.json'
    || path.startsWith('/launch/v/')
    || path.startsWith('/launch/catalog/')
    || path === '/api/log'
    || /^\/api\/browser\/profiles\/[^/]+\/targets(?:\/[^/]+)?$/.test(path);
}

function cookieValue(req, name) {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function staleTrackText(fixtureDir) {
  const track = JSON.parse(readFileSync(resolve(fixtureDir, 'track.json'), 'utf8'));
  track.tle_age_hours = 72;
  return JSON.stringify(track);
}

function missingTrackText(fixtureDir) {
  const track = JSON.parse(readFileSync(resolve(fixtureDir, 'track.json'), 'utf8'));
  delete track.tle;
  return JSON.stringify(track);
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function proxyRequest(state, req, res) {
  return new Promise((resolveProxy) => {
    const outbound = httpRequest({
      hostname: '127.0.0.1',
      port: state.vitePort,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${state.vitePort}` },
    }, (incoming) => {
      res.writeHead(incoming.statusCode || 502, incoming.headers);
      incoming.pipe(res);
      resolveProxy();
    });
    outbound.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end('vite unavailable');
      }
      resolveProxy();
    });
    req.pipe(outbound);
  });
}

function launchRung(fixtureDir, rung) {
  const launch = JSON.parse(readFileSync(resolve(fixtureDir, 'launch.json'), 'utf8'));
  const base = JSON.parse(readFileSync(resolve(fixtureDir, 'launch-latest.json'), 'utf8'));
  if (rung !== 'gone' && rung !== 'back' && rung !== 'hold') return null;
  const offset = rung === 'hold' ? 500 : rung === 'gone' ? 1000 : 2000;
  const revision = rung === 'hold' ? 'verifyrev-hold' : rung === 'gone' ? 'verifyrev-gone' : 'verifyrev-back';
  const generated = new Date(Date.parse(launch.generated_at) + offset).toISOString();
  const until = new Date(Date.parse(launch.valid_until) + offset).toISOString();
  const empty = rung === 'gone' || rung === 'hold';
  const items = empty ? [] : launch.items.map((item) => (
    item.assessment ? { ...item, assessment: { ...item.assessment, checked_at: generated } } : item
  ));
  const bodyObj = {
    ...launch,
    revision,
    generated_at: generated,
    valid_until: until,
    items,
    coverage: {
      ...launch.coverage,
      received: empty ? 0 : launch.coverage.received,
      parsed: empty ? 0 : launch.coverage.parsed,
      evaluated: empty ? 0 : launch.coverage.evaluated,
      visible: empty ? 0 : launch.coverage.visible,
    },
  };
  const body = JSON.stringify(bodyObj);
  const pointer = {
    ...base,
    revision,
    generated_at: generated,
    valid_until: until,
    path: `launch/v/${revision}.json`,
    sha256: createHash('sha256').update(body).digest('hex'),
  };
  return { pointer, body };
}

function sendJson(res, text) {
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function startProxy(home) {
  const state = readState(home);
  if (!state.registrySecret) {
    state.registrySecret = randomBytes(16).toString('hex');
    if (state.home) writeState(state);
  }
  const homeFixtures = resolve(home, 'fixtures');
  const meta = JSON.parse(readFileSync(resolve(homeFixtures, 'meta.json'), 'utf8'));
  const driveFixtures = new Map();
  function pruneRegistration(token) {
    const entry = driveFixtures.get(token);
    if (!entry) return null;
    if (!entry.dir || !existsSync(entry.dir) || !alive(entry.pid)) {
      forgetRegistration(token);
      return null;
    }
    return entry.dir;
  }
  const profileSessions = new Map();
  function profileFor(fixtureDir) {
    if (!profileSessions.has(fixtureDir)) {
      profileSessions.set(fixtureDir, { logEntries: [], personalTargets: [], removedCuratedIds: null, removedCuratedUpdatedAt: null });
    }
    return profileSessions.get(fixtureDir);
  }
  const launchHoldWaiters = [];
  function parkLaunchBody(res, body) {
    return new Promise((resolvePark) => {
      let settled = false;
      const waiter = {
        finish(send) {
          if (settled) return;
          settled = true;
          const index = launchHoldWaiters.indexOf(waiter);
          if (index >= 0) launchHoldWaiters.splice(index, 1);
          if (send && !res.writableEnded) {
            try { sendJson(res, body); } catch { /* the browser already left */ }
          }
          resolvePark();
        },
      };
      launchHoldWaiters.push(waiter);
      res.on('close', () => waiter.finish(false));
    });
  }
  function releaseLaunchHold() {
    for (const waiter of [...launchHoldWaiters]) waiter.finish(true);
  }
  const catalogSessions = new Map();
  function catalogFor(fixtureDir) {
    if (catalogSessions.has(fixtureDir)) return catalogSessions.get(fixtureDir);
    const catalogHoldWaiters = [];
    const catalogBodies = new Map();
    let catalogLive = null;
    let catalogGate = null;
    function currentCatalog() {
      const root = liveFixtureRoot(fixtureDir);
      const clock = readDriveClock(root);
      const clockKey = JSON.stringify(clock);
      const now = Date.now() + (clock?.startOffset ?? 0);
      const until = catalogLive ? Date.parse(catalogLive.pointer.valid_until) : Number.NaN;
      const cached = catalogLive
        && catalogLive.clockKey === clockKey
        && now < catalogLive.anchor + 8 * 60_000
        && Number.isFinite(until)
        && now < until
        && catalogBodies.has(catalogLive.pointer.path);
      if (cached) return catalogLive;
      catalogLive = publishVerifyCatalog(root, now, clock?.start ?? now);
      catalogLive.clockKey = clockKey;
      catalogLive.siteAnchor = catalogLive.anchor;
      catalogBodies.set(catalogLive.pointer.path, catalogLive.body);
      return catalogLive;
    }
    function parkCatalogBody(res, body) {
      return new Promise((resolvePark) => {
        let settled = false;
        const waiter = {
          finish(send) {
            if (settled) return;
            settled = true;
            const index = catalogHoldWaiters.indexOf(waiter);
            if (index >= 0) catalogHoldWaiters.splice(index, 1);
            if (send && !res.writableEnded) {
              try { sendJson(res, body); } catch { /* the browser already left */ }
            }
            resolvePark();
          },
        };
        catalogHoldWaiters.push(waiter);
        res.on('close', () => waiter.finish(false));
      });
    }
    function bumpHeldCatalog() {
      const live = currentCatalog();
      const siteAnchor = catalogGate && !catalogGate.released
        ? catalogGate.siteAnchor
        : (live.siteAnchor ?? live.anchor);
      const base = catalogGate && !catalogGate.released ? catalogGate.body : live.body;
      const bodyObj = JSON.parse(base);
      let generatedMs = Date.parse(bodyObj.generated_at) + 1000;
      let geometryMs = Date.parse(bodyObj.geometry_valid_until) + 1000;
      let scheduleMs = Date.parse(bodyObj.schedule_valid_until) + 1000;
      let revision = `c${siteAnchor}-${generatedMs}`;
      const taken = (candidate) => catalogBodies.has(`launch/catalog/v/${candidate}.json`)
        || (catalogGate && catalogGate.pointer.revision === candidate);
      for (let step = 0; taken(revision) && step < 8; step += 1) {
        generatedMs += 1000;
        geometryMs += 1000;
        scheduleMs += 1000;
        revision = `c${generatedMs}`;
      }
      const generated = new Date(generatedMs).toISOString();
      const geometry = new Date(geometryMs).toISOString();
      const schedule = new Date(scheduleMs).toISOString();
      bodyObj.generated_at = generated;
      bodyObj.geometry_valid_until = geometry;
      bodyObj.schedule_valid_until = schedule;
      bodyObj.revision = revision;
      if (bodyObj.tle && typeof bodyObj.tle === 'object') bodyObj.tle.epoch = generated;
      const body = JSON.stringify(bodyObj);
      const pointer = {
        schema_version: 2,
        revision,
        generated_at: generated,
        valid_until: geometry,
        path: `launch/catalog/v/${revision}.json`,
        sha256: createHash('sha256').update(body).digest('hex'),
      };
      return { pointer, body, siteAnchor };
    }
    function armCatalogGate() {
      const next = bumpHeldCatalog();
      catalogBodies.set(next.pointer.path, next.body);
      catalogGate = {
        pointer: next.pointer,
        body: next.body,
        siteAnchor: next.siteAnchor,
        released: false,
      };
      return next.pointer;
    }
    function releaseCatalogGate() {
      if (catalogGate && !catalogGate.released) {
        catalogGate.released = true;
        catalogLive = {
          pointer: catalogGate.pointer,
          body: catalogGate.body,
          anchor: effectiveNowMs(fixtureDir),
          clockKey: JSON.stringify(readDriveClock(fixtureDir)),
          siteAnchor: catalogGate.siteAnchor,
        };
        catalogBodies.set(catalogGate.pointer.path, catalogGate.body);
      }
      for (const waiter of [...catalogHoldWaiters]) waiter.finish(true);
    }
    let forecastEdge = null;
    function armForecastEdge(boundaryMs) {
      const published = publishForecastEdgeCatalog(fixtureDir, boundaryMs);
      catalogBodies.set(published.pointer.path, published.body);
      forecastEdge = published;
      return published;
    }
    const session = {
      get gate() { return catalogGate; },
      bodies: catalogBodies,
      waiters: catalogHoldWaiters,
      current: currentCatalog,
      park: parkCatalogBody,
      arm: armCatalogGate,
      release: releaseCatalogGate,
      forecast() { return forecastEdge; },
      armForecast: armForecastEdge,
      dispose() { for (const waiter of [...catalogHoldWaiters]) waiter.finish(false); },
    };
    catalogSessions.set(fixtureDir, session);
    return session;
  }
  function forgetRegistration(token) {
    const entry = driveFixtures.get(token);
    if (entry) {
      catalogSessions.get(entry.dir)?.dispose();
      catalogSessions.delete(entry.dir);
      profileSessions.delete(entry.dir);
    }
    driveFixtures.delete(token);
  }
  const server = createServer(async (req, res) => {
    try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${state.port}`);
    const path = url.pathname;
    function registryAuthorized(req) {
      const header = req.headers['x-opd-verify-registry'];
      const presented = Array.isArray(header) ? header[0] : (header || '');
      return presented.length > 0 && presented === state.registrySecret;
    }
    if (path === '/api/verify/fixtures' && (req.method === 'GET' || req.method === 'POST') && !registryAuthorized(req)) {
      json(res, 401, { ok: false });
      return;
    }
    if (path === '/api/verify/fixtures' && req.method === 'GET') {
      const entries = [...driveFixtures.entries()].map(([token, entry]) => ({
        token,
        dir: entry.dir,
        pid: entry.pid,
      }));
      json(res, 200, { count: entries.length, entries });
      return;
    }
    if (path === '/api/verify/fixtures' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const token = typeof body.token === 'string' ? body.token : '';
      if (!/^[a-f0-9]{16}$/.test(token)) {
        json(res, 400, { ok: false });
        return;
      }
      const existing = driveFixtures.get(token);
      if (body.forget === true) {
        if (existing && body.secret !== existing.secret) {
          json(res, 403, { ok: false });
          return;
        }
        forgetRegistration(token);
        json(res, 200, { ok: true, count: driveFixtures.size });
        return;
      }
      if (existing && body.secret !== existing.secret) {
        json(res, 409, { ok: false });
        return;
      }
      const dir = typeof body.dir === 'string' ? resolve(body.dir) : '';
      const pid = Number(body.pid);
      const tempRoot = resolve(tmpdir());
      const allowed = Number.isInteger(pid)
        && pid > 0
        && dir.startsWith(`${tempRoot}${sep}`)
        && existsSync(resolve(dir, 'manifest.json'));
      if (!allowed) {
        json(res, 400, { ok: false });
        return;
      }
      const secret = existing ? existing.secret : randomBytes(16).toString('hex');
      driveFixtures.set(token, { dir, pid, secret });
      json(res, 200, { ok: true, secret });
      return;
    }
    const token = cookieValue(req, FIXTURE_COOKIE);
    const owned = token ? pruneRegistration(token) : homeFixtures;
    if (token && !owned && isFixturePath(path)) {
      json(res, 404, { error: `unknown ${FIXTURE_COOKIE}` });
      return;
    }
    const fixtureDir = owned || homeFixtures;
    const catalog = catalogFor(fixtureDir);
    const profile = profileFor(fixtureDir);
    const sendFile = (name) => {
      const file = resolve(fixtureDir, name);
      if (!existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('missing');
        return;
      }
      const body = readFileSync(file);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    if (path === '/manifest.json') {
      const expired = cookieValue(req, 'opd-verify-session') === 'expired';
      const staleTle = cookieValue(req, 'opd-verify-tle') === 'stale';
      const missingTle = cookieValue(req, 'opd-verify-tle') === 'missing';
      const bostonNadir = cookieValue(req, 'opd-verify-nadir') === 'boston';
      if (!expired && !staleTle && !missingTle && !bostonNadir) return sendFile('manifest.json');
      const manifest = JSON.parse(readFileSync(resolve(fixtureDir, 'manifest.json'), 'utf8'));
      if (expired) {
        manifest.generated_at = new Date(Date.now() - 200 * 60_000).toISOString();
        if (manifest.freshness && typeof manifest.freshness === 'object') manifest.freshness.ok = true;
      }
      if (staleTle) {
        const trackBody = staleTrackText(fixtureDir);
        manifest.artifacts.track = {
          path: 'v/verify/track-stale.json',
          sha256: createHash('sha256').update(trackBody).digest('hex'),
          bytes: Buffer.byteLength(trackBody),
        };
      }
      if (missingTle) {
        const trackBody = missingTrackText(fixtureDir);
        manifest.artifacts.track = {
          path: 'v/verify/track-missing.json',
          sha256: createHash('sha256').update(trackBody).digest('hex'),
          bytes: Buffer.byteLength(trackBody),
        };
      }
      if (bostonNadir) {
        const trackBody = bostonTrackText(fixtureDir);
        manifest.artifacts.track = {
          path: 'v/verify/track-boston.json',
          sha256: createHash('sha256').update(trackBody).digest('hex'),
          bytes: Buffer.byteLength(trackBody),
        };
      }
      const body = JSON.stringify(manifest);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    if (path === '/v/verify/track-stale.json') {
      const body = staleTrackText(fixtureDir);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    if (path === '/v/verify/track-boston.json') {
      const body = bostonTrackText(fixtureDir);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    if (path === '/v/verify/track-missing.json') {
      const body = missingTrackText(fixtureDir);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    const hashed = bodyForRequestPath(fixtureDir, path);
    if (hashed) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': hashed.length,
      });
      res.end(hashed);
      return;
    }
    if (/^\/v\/verify\/[a-f0-9]{64}\/[^/]+$/.test(path)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('missing');
      return;
    }
    if (path === '/launch/latest.json') {
      const rung = cookieValue(req, 'opd-verify-launch');
      const published = launchRung(fixtureDir, rung);
      if (!published) return sendFile('launch-latest.json');
      sendJson(res, JSON.stringify(published.pointer));
      return;
    }
    if (path === '/api/verify/launch-hold' && req.method === 'GET') {
      json(res, 200, { pending: launchHoldWaiters.length > 0 });
      return;
    }
    if (path === '/api/verify/launch-release' && req.method === 'POST') {
      await readBody(req);
      releaseLaunchHold();
      json(res, 200, { ok: true, pending: launchHoldWaiters.length });
      return;
    }
    if (path === '/api/verify/catalog-hold' && req.method === 'GET') {
      json(res, 200, { pending: catalog.waiters.length > 0 });
      return;
    }
    if (path === '/api/verify/catalog-hold' && req.method === 'POST') {
      await readBody(req);
      const pointer = catalog.arm();
      json(res, 200, { ok: true, revision: pointer.revision });
      return;
    }
    if (path === '/api/verify/catalog-release' && req.method === 'POST') {
      await readBody(req);
      catalog.release();
      json(res, 200, { ok: true, pending: catalog.waiters.length });
      return;
    }
    if (path === '/api/verify/forecast-edge' && req.method === 'POST') {
      const payload = JSON.parse(await readBody(req) || '{}');
      const published = catalog.armForecast(payload.boundary ?? Date.now());
      json(res, 200, { ok: true, revision: published.pointer.revision, ...published.clock });
      return;
    }
    if (path === '/launch/v/verifyrev-hold.json') {
      await parkLaunchBody(res, launchRung(fixtureDir, 'hold').body);
      return;
    }
    if (path === '/launch/v/verifyrev-gone.json') {
      sendJson(res, launchRung(fixtureDir, 'gone').body);
      return;
    }
    if (path === '/launch/v/verifyrev-back.json') {
      sendJson(res, launchRung(fixtureDir, 'back').body);
      return;
    }
    if (path === '/launch/v/verifyrev.json') return sendFile('launch.json');
    if (cookieValue(req, 'opd-verify-catalog') === 'forecast-edge' && (path === '/launch/catalog/latest.json' || path.startsWith('/launch/catalog/v/'))) {
      const edge = catalog.forecast();
      if (!edge) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('missing');
        return;
      }
      if (path === '/launch/catalog/latest.json') {
        sendJson(res, JSON.stringify(edge.pointer));
        return;
      }
      if (path === `/${edge.pointer.path}`) {
        sendJson(res, edge.body);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('missing');
      return;
    }
    if (path === '/launch/catalog/latest.json') {
      const pointer = catalog.gate && !catalog.gate.released ? catalog.gate.pointer : catalog.current().pointer;
      sendJson(res, JSON.stringify(pointer));
      return;
    }
    if (path.startsWith('/launch/catalog/v/') && path.endsWith('.json')) {
      if (catalog.gate && !catalog.gate.released && path.slice(1) === catalog.gate.pointer.path) {
        await catalog.park(res, catalog.gate.body);
        return;
      }
      const body = catalog.bodies.get(path.slice(1));
      if (!body) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('missing');
        return;
      }
      sendJson(res, body);
      return;
    }
    if (/^\/launch\/v\/[a-f0-9]{64}\.json$/.test(path)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('missing');
      return;
    }
    if (path === '/api/browser/session') {
      const denied = (req.headers.cookie ?? '').split(';').some((part) => part.trim() === 'opd-verify-session=deny');
      if (denied) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      const local = (req.headers.cookie ?? '').split(';').some((part) => part.trim() === 'opd-verify-session=local');
      if (local) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('missing');
        return;
      }
      json(res, 200, { ok: true, profile: { name: 'anil', displayName: 'Anil' } });
      return;
    }
    if (path === '/api/kp') {
      json(res, 200, { kp: 3, timestamp: new Date(meta.now).toISOString(), age_min: 5 });
      return;
    }
    if (path === '/api/log' && req.method === 'GET') {
      json(res, 200, { entries: profile.logEntries });
      return;
    }
    if (path === '/api/log' && req.method === 'POST') {
      const payload = JSON.parse(await readBody(req) || '{}');
      if (payload.action !== 'shoot' && payload.action !== 'skip' && payload.action !== 'rate') {
        json(res, 400, { ok: false, error: 'invalid_action' });
        return;
      }
      const entry = {
        target_id: payload.target_id,
        pass_time: payload.pass_time,
        action: payload.action,
        score_at_time: payload.score_at_time,
        rating: payload.rating,
        received_at: new Date().toISOString(),
      };
      if (typeof payload.target_name === 'string' && payload.target_name.length > 0 && payload.target_name.length <= 200) {
        entry.target_name = payload.target_name;
      }
      profile.logEntries.push(entry);
      json(res, 200, { ok: true });
      return;
    }
    const targetRoute = path.match(/^\/api\/browser\/profiles\/([^/]+)\/targets(?:\/([^/]+))?$/);
    if (targetRoute && req.method === 'GET') {
      json(res, 200, {
        ok: true,
        targets: profile.personalTargets,
        removedCuratedIds: profile.removedCuratedIds,
        removedCuratedUpdatedAt: profile.removedCuratedUpdatedAt,
      });
      return;
    }
    if (targetRoute && req.method === 'POST') {
      profile.personalTargets.push(JSON.parse(await readBody(req) || '{}'));
      json(res, 200, { ok: true, count: profile.personalTargets.length });
      return;
    }
    if (targetRoute && req.method === 'PUT') {
      const body = JSON.parse(await readBody(req) || '{}');
      const hasTargets = Array.isArray(body.targets);
      const hasRemoved = Array.isArray(body.removedCuratedIds);
      if (!hasTargets && !hasRemoved) {
        json(res, 400, { error: 'targets_must_be_array' });
        return;
      }
      if (hasTargets) profile.personalTargets.splice(0, profile.personalTargets.length, ...body.targets);
      if (hasRemoved) {
        profile.removedCuratedIds = body.removedCuratedIds.filter((id) => typeof id === 'string');
        profile.removedCuratedUpdatedAt = typeof body.removedCuratedUpdatedAt === 'string'
          ? body.removedCuratedUpdatedAt
          : new Date().toISOString();
      }
      json(res, 200, { ok: true, count: hasRemoved && !hasTargets ? profile.removedCuratedIds.length : profile.personalTargets.length });
      return;
    }
    if (targetRoute && req.method === 'DELETE') {
      const id = decodeURIComponent(targetRoute[2] || '');
      const index = profile.personalTargets.findIndex((target) => target.id === id);
      if (index >= 0) profile.personalTargets.splice(index, 1);
      json(res, 200, { ok: true });
      return;
    }
    if (path === '/api/app' && cookieValue(req, 'opd-verify-session') === 'expired') {
      if (url.searchParams.get('reauth') === '1') {
        const page = '<!doctype html><title>reauth</title><p>reauth</p>';
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(page),
        });
        res.end(page);
        return;
      }
      const next = new URL('/api/app', 'http://127.0.0.1');
      next.searchParams.set('reauth', '1');
      const profile = url.searchParams.get('u');
      if (profile) next.searchParams.set('u', profile);
      res.writeHead(302, { location: `${next.pathname}${next.search}`, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (path.includes('label-catalog-towns') && cookieValue(req, 'opd-verify-towns') === 'block') {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('towns blocked');
      return;
    }
    await proxyRequest(state, req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(error instanceof Error ? error.message : String(error));
      }
    }
  });
  const sweep = setInterval(() => {
    for (const [token, entry] of driveFixtures) {
      if (!entry.dir || !existsSync(entry.dir) || !alive(entry.pid)) forgetRegistration(token);
    }
  }, 200);
  sweep.unref();
  server.listen(state.port, '127.0.0.1');
  console.log(`proxy listening ${state.port}`);
}

function listenerPids(port) {
  const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return (result.stdout || '').trim().split(/\s+/).filter(Boolean).map((value) => Number(value));
}

function ownedBy(rootPid, pid) {
  let current = pid;
  for (let hop = 0; hop < 6 && current; hop += 1) {
    if (current === rootPid) return true;
    const result = spawnSync('ps', ['-o', 'ppid=', '-p', String(current)], { encoding: 'utf8' });
    const parent = Number((result.stdout || '').trim());
    if (!parent || parent === current) return false;
    current = parent;
  }
  return false;
}

async function doctor(home = homeDir()) {
  const state = readState(home);
  const problems = [];
  let ocr;
  try { ocr = checkRasterOcr(); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  if (!state) problems.push('no state file');
  else {
    if (!alive(state.proxyPid)) problems.push(`proxy pid ${state.proxyPid} is not running`);
    if (!alive(state.vitePid)) problems.push(`vite pid ${state.vitePid} is not running`);
    const proxyListeners = listenerPids(state.port);
    const viteListeners = listenerPids(state.vitePort);
    if (!proxyListeners.some((pid) => ownedBy(state.proxyPid, pid))) problems.push(`port ${state.port} is not owned by proxy pid ${state.proxyPid}`);
    if (!viteListeners.some((pid) => ownedBy(state.vitePid, pid))) problems.push(`port ${state.vitePort} is not owned by vite pid ${state.vitePid}`);
    if (problems.length === 0) {
      try {
        const page = await fetch(`http://127.0.0.1:${state.port}/`);
        const html = await page.text();
        if (!page.ok || !html.includes('SNAP')) problems.push('index html is not SNAP');
        const manifestResponse = await fetch(`http://127.0.0.1:${state.port}/manifest.json`);
        const manifest = await manifestResponse.json();
        if (!manifest.version || !manifest.generated_at) problems.push('manifest missing version');
        const fixtureNow = effectiveNowMs(resolve(home, 'fixtures'));
        if (Date.parse(state.launchValidUntil) <= fixtureNow) problems.push('launch fixture expired. Run down, then up.');
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (problems.length) throw new Error(problems.join('\n'));
  console.log(`ok ${state.url}`);
  console.log(`OCR ${ocr.python}: ${ocr.probe}`);
  console.log(`proxy ${state.proxyPid} vite ${state.vitePid}`);
  console.log(`manifest ${state.manifestVersion}`);
  console.log(`launch valid until ${state.launchValidUntil}`);
  console.log(`evidence ${state.evidence}`);
}

async function up() {
  const home = homeDir();
  const existing = readState(home);
  if (existing && alive(existing.proxyPid) && alive(existing.vitePid)) {
    try {
      await doctor(home);
      return;
    } catch {
    }
  }
  if (existing) {
    killGroup(existing.proxyPid);
    killGroup(existing.vitePid);
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(resolve(home, 'evidence'), { recursive: true });
  const port = Number(process.env.OPD_VERIFY_PORT || 41731);
  const vitePort = port + 1;
  const portOwners = listenerPids(port).concat(listenerPids(vitePort));
  if (portOwners.length) {
    console.error(`ports ${port} and ${vitePort} must be free. Listening pids: ${portOwners.join(', ')}`);
    process.exit(1);
  }
  const built = await buildFixtures(resolve(home, 'fixtures'));
  const schemaCheck = spawnSync(bunBin(), ['-e', `
    import { readFileSync } from 'node:fs';
    import { parseLaunchArtifact, parseLaunchPointer } from ${JSON.stringify(resolve(frontendDir, 'src/launch-schema.ts'))};
    const dir = ${JSON.stringify(resolve(home, 'fixtures'))};
    parseLaunchPointer(JSON.parse(readFileSync(dir + '/launch-latest.json', 'utf8')));
    parseLaunchArtifact(JSON.parse(readFileSync(dir + '/launch.json', 'utf8')));
  `], { cwd: frontendDir, encoding: 'utf8' });
  if (schemaCheck.status !== 0) {
    console.error(schemaCheck.stderr || schemaCheck.stdout);
    process.exit(1);
  }
  const state = {
    home,
    port,
    vitePort,
    url: `http://127.0.0.1:${port}`,
    evidence: resolve(home, 'evidence'),
    proxyPid: 0,
    vitePid: 0,
    manifestVersion: built.manifest.version,
    launchValidUntil: built.meta.launchValidUntil,
    tleSource: built.meta.tleSource,
    registrySecret: randomBytes(16).toString('hex'),
  };
  writeState(state);
  state.proxyPid = spawnDetached(process.execPath, [fileURLToPath(import.meta.url), 'serve'], repoRoot, resolve(home, 'proxy.log'));
  state.vitePid = spawnDetached(bunBin(), ['run', 'dev', '--', '--port', String(vitePort), '--strictPort', '--host', '127.0.0.1'], frontendDir, resolve(home, 'vite.log'));
  writeState(state);
  try {
    await waitForHttp(`http://127.0.0.1:${vitePort}/`);
    await waitForHttp(`http://127.0.0.1:${port}/manifest.json`);
    await doctor(home);
  } catch (error) {
    killGroup(state.proxyPid);
    killGroup(state.vitePid);
    console.error(readFileSync(resolve(home, 'vite.log'), 'utf8').slice(-2000));
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function down() {
  const home = homeDir();
  const state = readState(home);
  const chromePidFile = resolve(home, 'chrome.pid');
  if (existsSync(chromePidFile)) {
    const chromePid = Number(readFileSync(chromePidFile, 'utf8'));
    if (alive(chromePid)) killGroup(chromePid);
  }
  if (state) {
    killGroup(state.proxyPid);
    killGroup(state.vitePid);
    const previewPid = state.previewPid;
    if (previewPid) killGroup(previewPid);
  }
  const evidence = state?.evidence || resolve(home, 'evidence');
  rmSync(resolve(home, 'chrome-profile'), { recursive: true, force: true });
  if (existsSync(statePath(home))) rmSync(statePath(home));
  console.log(`stopped. evidence remains at ${evidence}`);
}

async function drive(feature) {
  const wall = Date.now();
  const eventStart = driveStartMs(process.env.OPD_VERIFY_DRIVE_START, wall);
  const home = homeDir();
  const published = publishDriveFixtures(resolve(home, 'fixtures'), eventStart, wall);
  const fixtureDir = published.dir;
  stampEventTimes(fixtureDir, eventStart, wall);
  const startOffset = readDriveClock(fixtureDir).startOffset;
  refreshLaunchClock(fixtureDir, effectiveNowMs(fixtureDir));
  const token = randomBytes(8).toString('hex');
  let releasePromise = null;
  const release = () => {
    if (!releasePromise) {
      releasePromise = (async () => {
        stopBrowsers();
        await closeFixtureBrowsers();
        discardDriveFixtures(fixtureDir);
        const current = readState(home);
        if (current?.url && current.registrySecret) {
          try {
            await fetch(`${current.url}/api/verify/fixtures`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-opd-verify-registry': current.registrySecret,
              },
              body: JSON.stringify({ token, secret: leaseSecret, forget: true }),
              signal: AbortSignal.timeout(2000),
            });
          } catch {
            /* the proxy is already gone */
          }
        }
      })();
    }
    return releasePromise;
  };
  let leaseSecret = '';
  const stop = (code) => {
    process.exitCode = code;
    stopBrowsers();
    release().finally(() => process.exit(code));
  };
  process.once('SIGINT', () => stop(130));
  process.once('SIGTERM', () => stop(143));
  process.once('SIGHUP', () => stop(129));
  try {
    await doctor(home);
    const state = readState(home);
    const registered = await fetch(`${state.url}/api/verify/fixtures`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-opd-verify-registry': state.registrySecret,
      },
      body: JSON.stringify({ token, dir: fixtureDir, pid: process.pid }),
    });
    if (!registered.ok) throw new Error(`fixture register ${registered.status}`);
    leaseSecret = (await registered.json()).secret;
    if (feature === 'map-corner') {
      try {
        const note = await driveMapCorner({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          home,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
        console.log(`evidence ${state.evidence}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      return;
    }
    if (feature === 'map-bearing-commit') {
      try {
        const note = await driveMapBearingCommit({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'map-bearing') {
      try {
        const note = await driveMapBearing({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'map-pagehide') {
      try {
        const note = await driveMapPagehide({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'map-safe-area') {
      try {
        const note = await driveMapSafeArea({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'session-lock') {
      try {
        const note = await driveSessionLock({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'map-hold') {
      try {
        const note = await driveMapHold({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'launch-shot-forecast') {
      try {
        const note = await driveLaunchShotForecast({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'plan-open') {
      try {
        const note = await drivePlanOpen({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'pin-fit') {
      try {
        const note = await drivePinFit({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'pin-title') {
      try {
        const note = await drivePinTitle({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    if (feature === 'queue-lightning' || feature === 'map-lightning') {
      try {
        const probe = feature === 'map-lightning' ? driveMapLightning : driveQueueLightning;
        const note = await probe({
          baseUrl: state.url,
          evidenceDir: state.evidence,
          fixtureDir,
          fixtureToken: token,
          startOffset,
        });
        console.log(note);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      console.log(`evidence ${state.evidence}`);
      return;
    }
    const meta = JSON.parse(readFileSync(resolve(fixtureDir, 'meta.json'), 'utf8'));
    const features = feature === 'all' ? ['all'] : [feature];
    if (feature !== 'all' && !BROWSER_FEATURES.includes(feature)) {
      console.error(`unknown feature ${feature}. Choose ${BROWSER_FEATURES.join(', ')}, all, map-bearing, map-bearing-commit, map-corner, map-pagehide, map-safe-area, map-hold, pin-fit, pin-title, map-lightning, queue-lightning, launch-shot-forecast, plan-open, or session-lock. map-import is \`drive map-import\` and does not use up.`);
      process.exitCode = 2;
      return;
    }
    const notes = await driveFeatures({
      baseUrl: state.url,
      evidenceDir: state.evidence,
      meta,
      features,
      fixtureDir,
      fixtureToken: token,
      startOffset,
    });
    for (const note of notes) console.log(note);
    console.log(`evidence ${state.evidence}`);
  } finally {
    await release();
  }
}

function staticType(file) {
  if (file.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.json') || file.endsWith('.map')) return 'application/json';
  if (file.endsWith('.webmanifest')) return 'application/manifest+json';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function startStatic(outDir, port) {
  const root = resolve(outDir);
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = decodeURIComponent(url.pathname);
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = resolve(root, relative);
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = readFileSync(file);
    res.writeHead(200, { 'content-type': staticType(file), 'content-length': body.length });
    res.end(body);
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen(server));
  });
}

async function sw() {
  const home = homeDir();
  mkdirSync(home, { recursive: true });
  const evidence = resolve(home, 'evidence');
  mkdirSync(evidence, { recursive: true });
  const proof = resolve(evidence, 'service-worker.txt');
  if (existsSync(proof)) rmSync(proof);
  const outDir = resolve(home, 'preview-dist');
  const previewPort = Number(process.env.OPD_VERIFY_PREVIEW_PORT || 41733);
  const build = spawnSync(bunBin(), ['run', 'build', '--', '--outDir', outDir, '--emptyOutDir'], {
    cwd: frontendDir,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (build.status !== 0) process.exit(build.status || 1);
  const server = await startStatic(outDir, previewPort);
  let status = 0;
  try {
    await waitForHttp(`http://127.0.0.1:${previewPort}/sw.js`, 60000);
    status = await new Promise((resolveStatus) => {
      const child = spawn(resolve(repoRoot, 'scripts/verify-sw-upgrade.sh'), [`http://127.0.0.1:${previewPort}`], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
      child.on('error', () => resolveStatus(1));
      child.on('exit', (code) => resolveStatus(code ?? 1));
    });
    if (status === 0) {
      writeFileSync(proof, `verify-sw-upgrade.sh passed against http://127.0.0.1:${previewPort}\n${new Date().toISOString()}\n`);
      console.log(`service worker checks passed. log ${proof}`);
    }
  } finally {
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
  if (status !== 0) process.exit(status);
}

function checkMap() {
  const readme = readFileSync(resolve(featureDir, 'README.md'), 'utf8');
  const skill = readFileSync(resolve(here, '../SKILL.md'), 'utf8');
  const problems = [];
  for (const id of FEATURE_FILES) {
    const file = resolve(featureDir, `${id}.md`);
    if (!existsSync(file)) problems.push(`missing features/${id}.md`);
    if (!readme.includes(`./${id}.md`)) problems.push(`README missing ./${id}.md`);
    const body = existsSync(file) ? readFileSync(file, 'utf8') : '';
    for (const heading of ['## Sub-features', '## How to get to it (user POV)', '## Driving it with opd-verify', '## Gotchas']) {
      if (!body.includes(heading)) problems.push(`${id}.md missing ${heading}`);
    }
    if (!body.includes('iPhone') || !body.includes('iPad')) problems.push(`${id}.md has no iPhone/iPad coverage`);
  }
  if (!skill.includes('name: verify-opd')) problems.push('SKILL.md missing name');
  if (!skill.includes('opd-verify.mjs up')) problems.push('SKILL.md missing up');
  if (!skill.includes('opd-verify.mjs doctor')) problems.push('SKILL.md missing doctor');
  if (!skill.includes('opd-verify.mjs drive all')) problems.push('SKILL.md missing drive all');
  if (!skill.includes('opd-verify.mjs sw')) problems.push('SKILL.md missing sw');
  if (!skill.includes('opd-verify.mjs down')) problems.push('SKILL.md missing down');
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`feature map ok (${FEATURE_FILES.length} features)`);
}

const command = process.argv[2];
if (command === 'serve') startProxy(homeDir());
else if (command === 'up') await up();
else if (command === 'doctor') {
  try {
    await doctor();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
else if (command === 'down') down();
else if (command === 'drive' && process.argv[3] === 'map-import') {
  try {
    console.log(await driveMapImport());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
else if (command === 'drive') await drive(process.argv[3] || 'all');
else if (command === 'sw') await sw();
else if (command === 'check') checkMap();
else {
  console.error('usage: opd-verify.mjs up|doctor|drive <feature|all|map-bearing|map-bearing-commit|map-corner|map-pagehide|map-safe-area|map-hold|pin-fit|pin-title|map-lightning|queue-lightning|launch-shot-forecast|plan-open|session-lock>|drive map-import|sw|down|check|serve');
  process.exit(2);
}
