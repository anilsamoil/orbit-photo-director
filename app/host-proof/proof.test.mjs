import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import { inflateSync } from 'node:zlib';
import test from 'node:test';
import { Window } from '../../frontend/node_modules/happy-dom/lib/index.js';
import { build } from '../../frontend/node_modules/vite/dist/node/index.js';
import { issCameraHold, makeFixture, tilePNG } from './build.mjs';
import { accountEvidence, accountResponse, BODY, BRIDGE_REQUESTS, CHECKS, TAB_STORAGE_KEY, TILE_COLORS, createProof, measureTiles, verifyEcho, verifyMove, verifyPixels, verifyRecovery, verifyRelaunch, verifyStress, withDeadline } from './probes.mjs';

test('fixture artifacts carry matching lengths and SHA-256 digests', () => {
  const { files } = makeFixture(['synthetic line 1', 'synthetic line 2']);
  const manifest = JSON.parse(files['/manifest.json']);
  const profiles = manifest.artifacts.profiles;
  const fileArtifacts = Object.fromEntries(Object.entries(manifest.artifacts).filter(([name]) => name !== 'profiles'));
  assert.equal(Object.keys(fileArtifacts).length, 7);
  assert.ok(fileArtifacts.ios_passes);
  const accountPlan = profiles['g1-fixture'].ios_passes;
  assert.notEqual(accountPlan.path, fileArtifacts.ios_passes.path);
  assert.equal(accountPlan.path, 'v/g1/private/g1-fixture/ios_passes.json');
  const passes = JSON.parse(files[`/${accountPlan.path}`]);
  const now = Date.parse('2026-11-10T00:30:00Z');
  assert.deepEqual(passes.map((row) => row.target_id), ['g1-account', 'g1-account-later']);
  assert.ok(passes.every((row) => Date.parse(row.closest_approach) > now));
  assert.deepEqual(passes.map((row) => Date.parse(row.closest_approach) - now <= 90 * 60_000), [true, false]);
  const ranked = ['/v/g1/ios_passes.json', '/v/g1/top5.json', '/v/g1/top_24h.json', '/v/g1/passes.json']
    .flatMap((path) => JSON.parse(files[path]).map((row) => row.target_id));
  assert.equal(ranked.includes('g1-account'), false);
  assert.equal(ranked.includes('g1-account-later'), false);
  for (const { path, bytes, sha256 } of [...Object.values(fileArtifacts), accountPlan]) {
    assert.equal(Buffer.byteLength(files[`/${path}`]), bytes);
    assert.equal(createHash('sha256').update(files[`/${path}`]).digest('hex'), sha256);
  }
  assert.equal(JSON.parse(files['/v/g1/top5.json']).length, 1);
});

test('synthetic tile has PNG dimensions and green RGBA bytes', () => {
  const png = tilePNG();
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  const length = png.readUInt32BE(33);
  const rgba = inflateSync(png.subarray(41, 41 + length));
  assert.deepEqual([...rgba.subarray(1, 5)], [0, 255, 0, 255]);
});

test('native echoes require exact method, path and headers, absent GET and DELETE bodies and exact write bytes', () => {
  for (const request of BRIDGE_REQUESTS) {
    const { body } = request;
    assert.equal(verifyEcho(request, request).bytes, body?.length ?? 0);
    assert.throws(() => verifyEcho({ ...request, body: body ? body.slice(1) : [] }, request), /body changed/);
    assert.throws(() => verifyEcho({ ...request, body: null }, request), /body changed/);
    if (body) {
      const corrupt = body.slice();
      corrupt[Math.floor(corrupt.length / 2)] ^= 1;
      assert.throws(() => verifyEcho({ ...request, body: corrupt }, request), /body changed/);
    }
    assert.throws(() => verifyEcho({ ...request, method: 'PATCH' }, request), /method or path changed/);
    assert.throws(() => verifyEcho({ ...request, path: '/wrong' }, request), /method or path changed/);
    assert.throws(() => verifyEcho({ ...request, headers: { ...request.headers, unexpected: 'value' } }, request), /headers changed/);
  }
});

test('pixels distinguish the two fixture rasters and reject background-only frames', () => {
  const green = Uint8Array.from(Array(64).fill([...TILE_COLORS.map, 255]).flat());
  const orange = Uint8Array.from(Array(64).fill([...TILE_COLORS.iss, 255]).flat());
  const black = new Uint8Array(green.length);
  assert.equal(verifyPixels(green, black).positive, 64);
  assert.equal(verifyPixels(orange, black, 'iss').positive, 64);
  assert.throws(() => verifyPixels(black, black), /tile pixels/);
  assert.throws(() => verifyPixels(green, green), /tile pixels/);
  assert.throws(() => verifyPixels(green, black, 'iss'), /tile pixels/);
  assert.throws(() => verifyPixels(orange, black), /tile pixels/);
});

test('ISS geometry captures both presets after their raster tiles load', async (t) => {
  // The proof harness stubs geometry.mjs at its original module URL.
  const geometryURL = new URL('./geometry.mjs?raster-readiness', import.meta.url).href;
  const browserModules = {
    '/src/map/adapters/maplibre/iss-g1-page.ts': 'export const checksFor = () => [], decodePair = () => ({});',
    '/src/iss-g1/model.ts': `export const angularSeparationDeg = () => 0, reconstructCamera = () => ({}),
      verticalAngleDeg = () => 0;`,
    '/src/iss-view/model.ts': `export const EARTH_VIEW_ROLL_DEG = 180;
      export const sceneFrame = () => ({ ok: true, pose: {
        targetLatDeg: 0, targetLonDeg: 0, bearingDeg: 0, camera: {},
      } });`,
    '/src/terminator.ts': 'export const subsolarPoint = () => ({});',
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const stub = context.parentURL === geometryURL && browserModules[specifier];
      return nextResolve(stub ? 'data:text/javascript,' + encodeURIComponent(stub) : specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { measureGeometry } = await import(geometryURL);

  const camera = { lat: 0, lng: 0, bearing: 0, roll: 180, zoom: 5 };
  const tile = Uint8Array.of(...TILE_COLORS.iss, 255);
  const blank = new Uint8Array(tile.length);
  let requestedRaster;
  let renderedRaster = { loaded: true };
  const map = {
    addLayer() {}, addSource() {}, removeLayer() {}, removeSource() {},
    getLayer: () => undefined, getSource: () => undefined,
    getCanvas: () => ({}), getMaxPitch: () => 90,
    calculateCameraOptionsFromTo: () => ({ zoom: camera.zoom }),
    project: (center) => center, queryRenderedFeatures: () => [], jumpTo() {},
    isSourceLoaded: (source) => source !== 'iss-lit' || renderedRaster.loaded,
  };
  const evidence = await measureGeometry({
    map, when: 0,
    preset() { requestedRaster = { loaded: false }; },
    async pixels(_map, wholeFrame) {
      if (wholeFrame) {
        const bytes = renderedRaster === requestedRaster && renderedRaster.loaded ? tile : blank;
        return { bytes, width: 1, height: 1, camera };
      }
      const raster = requestedRaster;
      await new Promise((resolve) => setImmediate(resolve));
      renderedRaster = raster;
      setImmediate(() => { raster.loaded = true; });
    },
    tileFrame: () => ({ camera: { zoom: 12 } }),
    holdCamera() {},
  });
  assert.equal(evidence.horizon.earthFraction, 1, 'horizon captured a frame without ISS raster tiles');
  assert.equal(evidence.nadir.earthFraction, 1, 'nadir captured a frame without ISS raster tiles');
});

test('tile throughput consumes bytes and rejects corruption, cache aliases, and slow routes', async () => {
  const tileURL = (index) => `capacitor://localhost/__g1/tiles/${index}.png`;
  const delivered = [];
  const options = { expected: BODY, tileURL, tileRequests: async () => [...delivered], localURL: 'capacitor://localhost/', fetchTile: async (url) => { delivered.push(new URL(url).pathname); return new Response(BODY); }, now: (() => { let call = 0; return () => call++ * 1000; })() };
  const measured = await measureTiles(options);
  assert.equal(measured.tilesPerSecond, 100);
  assert.deepEqual(measured.observedPaths, delivered);
  await assert.rejects(measureTiles({ ...options, fetchTile: async () => new Response(null, { status: 404 }) }), /route failed/);
  await assert.rejects(measureTiles({ ...options, fetchTile: async () => new Response([1]) }), /bytes changed/);
  await assert.rejects(measureTiles({ ...options, tileURL: (index) => `capacitor://localhost/__g1/tiles/0.png?request=${index}` }), /unique/);
  await assert.rejects(measureTiles({ ...options, tileURL: (index) => `data:image/png;base64,${index}` }), /local native/);
  await assert.rejects(measureTiles({ ...options, tileRequests: async () => [] }), /witness every/);
  await assert.rejects(measureTiles({ ...options, tileRequests: async () => Array.from({ length: 100 }, (_, index) => new URL(tileURL(index)).pathname) }), /witness every/);
  await assert.rejects(measureTiles({ ...options, now: (() => { let call = 0; return () => call++ * 3000; })() }), /delivered/);
});

test('a stalled native operation produces a timeout instead of hanging the proof', async () => {
  await assert.rejects(withDeadline(() => new Promise(() => {}), 5, 'Proof frontend startup'), /Proof frontend startup timed out/);
});

function createProofHarness(t, origin = 'capacitor://localhost') {
  const fixture = makeFixture(['synthetic line 1', 'synthetic line 2']);
  const tile = Buffer.from(fixture.tile, 'base64');
  const location = new URL(origin);
  const storage = new Map();
  let activeTab = 'map';
  let now = 0;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 50 || delay === 200) {
      now += delay === 50 ? 50 : 10_000;
      queueMicrotask(callback);
      return;
    }
    return realSetTimeout(callback, delay, ...args);
  });
  function makeDocument() {
    const document = new EventTarget();
    document.querySelector = (selector) => selector.startsWith('[data-iss-preset=')
      ? { click() {}, getAttribute: () => 'true' } : { id: 'tab-' + activeTab };
    document.getElementById = (id) => ({
      id, classList: { contains: () => id === 'tab-' + activeTab }, click: () => { activeTab = id.slice(4); },
    });
    return document;
  }
  const contextEvent = (canvas, type, statusMessage = '') => {
    const event = Object.assign(new Event(type), { statusMessage });
    Object.defineProperty(event, 'target', { value: canvas });
    document.dispatchEvent(event);
  };

  class FakeWebGL2 {
    drawingBufferWidth = 8;
    drawingBufferHeight = 8;
    VERSION = 1;
    NO_ERROR = 0;
    isContextLost() { return false; }
    getError() { return this.NO_ERROR; }
    getParameter() { return 'Fake WebGL2'; }
  }
  function renderer(tab, layer, source) {
    let visible = true;
    let center = [0, 0];
    let zoom = 1;
    let blankNextFrame = false;
    let loseOnRepaint = false;
    const gl = new FakeWebGL2();
    const paint = new EventTarget();
    const sources = new Map([[source, { tiles: ['/__g1/' + tab + '.png'] }]]);
    const layers = new Set([layer]);
    gl.readPixels = (_x, _y, _w, _h, _format, _type, bytes) => {
      const pixel = visible && !blankNextFrame ? [...TILE_COLORS[tab], 255] : [0, 0, 0, 255];
      blankNextFrame = false;
      for (let offset = 0; offset < bytes.length; offset += 4) bytes.set(pixel, offset);
    };
    const canvas = {
      closest: (selectors) => selectors.includes(tab === 'map' ? '#map' : '#iss-host')
        ? { id: tab === 'map' ? 'map' : 'iss-host' } : null,
      getContext: () => gl,
      getBoundingClientRect: () => ({ width: 8, height: 8, right: 8, bottom: 8, left: 0, top: 0 }),
    };
    return {
      getCanvas: () => canvas,
      loaded: () => true, isSourceLoaded: () => true, getLayer: (id) => layers.has(id) ? { id } : undefined,
      getSource: (id) => sources.get(id), getStyle: () => ({ layers: [{ id: layer }] }),
      getLayoutProperty: () => visible ? 'visible' : 'none',
      setLayoutProperty: (_layer, _property, value) => { visible = value === 'visible'; },
      on: paint.addEventListener.bind(paint), off: paint.removeEventListener.bind(paint),
      blankNextFrame: () => { blankNextFrame = true; },
      loseOnRepaint: () => { loseOnRepaint = true; },
      triggerRepaint: () => {
        if (loseOnRepaint) {
          contextEvent(canvas, 'webglcontextlost', 'GPU disconnected');
          paint.dispatchEvent(new Event('webglcontextlost'));
        } else paint.dispatchEvent(new Event('render'));
      },
      jumpTo: (next) => { center = next.center; zoom = next.zoom; },
      getCenter: () => ({ lng: center[0], lat: center[1] }), getZoom: () => zoom,
      getBearing: () => 0, getPitch: () => 0, getRoll: () => 0, getVerticalFieldOfView: () => 36,
      addSource: (id, value) => sources.set(id, value), addLayer: ({ id }) => layers.add(id),
      removeLayer: (id) => layers.delete(id), removeSource: (id) => sources.delete(id),
      querySourceFeatures: (id) => [sources.get(id).data],
    };
  }
  const block = (blockedURI) => document.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), {
    blockedURI, effectiveDirective: 'connect-src', disposition: 'enforce',
  }));
  const denied = async () => { throw Object.assign(new Error('Native ingress denied'), { code: 'G1_BRIDGE_DENIED' }); };
  const paths = [];
  const globals = {
    document: makeDocument(), location, innerWidth: 8, innerHeight: 8, isSecureContext: true, WebGL2RenderingContext: FakeWebGL2,
    window: { __opdMap: renderer('map', 'carto-dark-layer', 'carto-dark'), __opdIss: renderer('iss', 'iss-lit', 'iss-lit') },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    Capacitor: {
      nativePromise: denied,
      Plugins: {
        CapacitorHttp: { get: denied },
        HostProof: {
          digest: async ({ bytes }) => ({ digest: createHash('sha256').update(Buffer.from(bytes)).digest('hex') }),
          request: async (request) => {
            if (['GET', 'DELETE'].includes(request.method) && Object.hasOwn(request, 'body')) {
              throw new Error('Bodyless fixture route received a body');
            }
            return request;
          },
          tileRequests: async () => ({ paths: [...paths] }),
        },
      },
    },
    XMLHttpRequest: class {
      open(_method, url) { this.url = url; }
      send() { block(this.url); this.onerror(); }
    },
    WebSocket: class {
      constructor(url) { block(url); throw new DOMException('Blocked by CSP', 'SecurityError'); }
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    });
  }
  const geometryURL = new URL('./geometry.mjs', import.meta.url).href;
  const hook = registerHooks({
    load(url, context, nextLoad) {
      if (url !== geometryURL) return nextLoad(url, context);
      return { format: 'module', shortCircuit: true,
        source: 'export const measureGeometry = ({ track }) => ({ fixtureEpoch: track.tle_epoch });' };
    },
  });
  t.after(() => hook.deregister());

  const offline = {
    policy: "connect-src 'self'", serviceWorkerControlled: false,
    fixtureResponses: 6, deniedFetches: 0, blockedResources: 3,
  };
  const workers = [{ type: 'module', url: '/assets/maplibre-gl-worker-fixture.js' }];
  const makeProof = (renderersEnabled = true) => {
    globalThis.document = makeDocument();
    return createProof({
      fixture, offline, tile, workers, renderersEnabled,
      localTiles: { map: 1, iss: 1 },
      rawFetch: async (url) => {
        const request = new URL(url);
        if (request.protocol === 'https:') { block(url); throw new TypeError('Blocked by CSP'); }
        paths.push(request.pathname);
        now++;
        return new Response(tile);
      },
    });
  };
  return { fixture, offline, workers, makeProof, contextEvent };
}

test('selected native check 6 requires the delivered private GET, digest and both time windows', async (t) => {
  const { makeProof, fixture } = createProofHarness(t);
  const proof = makeProof(false);
  proof.expectsAccountPlan = true;
  const root = new Window().document;
  root.body.innerHTML = `
    <div id="cards"><div data-target-id="g1-account"><span class="card-name">Account proof target</span></div></div>
    <div id="upcoming-cards"><div data-target-id="g1-account-later"><span class="card-name">Account later target</span></div></div>`;
  const manifest = JSON.parse(fixture.files['/manifest.json']);
  const path = '/v/g1/private/g1-fixture/ios_passes.json';
  const url = new URL(path, 'capacitor://localhost/');
  const response = new Response(fixture.files[path]);
  const delivered = await accountResponse('GET', url, response);
  assert.equal(await response.text(), fixture.files[path]);
  const check = async (receipt) => {
    proof.fixtureReady = Promise.resolve().then(() => {
      proof.fixtureEvidence = { accountPlan: accountEvidence(receipt, manifest, root) };
    });
    return proof.runCheck(6);
  };
  const success = await check(delivered);
  assert.equal(success.status, 'pass');
  assert.equal(success.evidence.accountPlan.path, path);
  assert.equal(success.evidence.accountPlan.digest, createHash('sha256').update(fixture.files[path]).digest('hex'));
  assert.equal((await check({ ...delivered, method: 'POST' })).status, 'fail');
  assert.equal((await check({ ...delivered, path: '/v/g1/ios_passes.json' })).status, 'fail');
  assert.equal((await check(await accountResponse('GET', url, new Response('[]')))).status, 'fail');
  const queue = root.getElementById('cards');
  const later = root.getElementById('upcoming-cards').firstElementChild;
  queue.append(later.cloneNode(true));
  assert.equal((await check(delivered)).status, 'fail', 'later card must stay out of Queue');
  queue.lastElementChild.remove();
  later.remove();
  assert.equal((await check(delivered)).status, 'fail', 'later card must appear in Upcoming');
  root.getElementById('upcoming-cards').append(later);
  queue.firstElementChild.remove();
  assert.equal((await check(delivered)).status, 'fail', 'near card must appear in Queue');
});

test('GPU-free proof keeps native checks and relaunch available with no renderer', async (t) => {
  const { makeProof } = createProofHarness(t);
  const proof = makeProof(false);
  document.getElementById = () => assert.fail('A scoped proof attempted to open a renderer');
  for (const id of [1, 6, 7]) {
    const result = await proof.runCheck(id);
    assert.equal(result.status, 'pass', JSON.stringify(result.evidence));
  }
  const before = proof.prepareRelaunch();
  const relaunched = makeProof(false);
  const result = await relaunched.verifyRelaunch(before, {
    beforeLaunchId: 'first-launch', afterLaunchId: 'second-launch', appQuitObserved: true,
  });
  assert.equal(result.status, 'pass', JSON.stringify(result.evidence));
  assert.equal(result.evidence.after.token, before.token);
  for (const tab of ['map', 'iss']) {
    await assert.rejects(relaunched.capture(tab), /Renderers are disabled/);
  }
});

test('Safari checks exercise browser egress and storage without a Capacitor bridge', async (t) => {
  const { makeProof } = createProofHarness(t, 'https://g1-fixture.invalid');
  delete globalThis.Capacitor;
  const proof = makeProof();
  const digest = await proof.safari.runCheck(1);
  assert.equal(digest.status, 'pass', JSON.stringify(digest.evidence));
  assert.equal(digest.evidence.web, digest.evidence.expected);
  assert.deepEqual(digest.evidence.egress.connectSrcBlockedHosts, [
    'g1-fetch.invalid', 'g1-websocket.invalid', 'g1-xhr.invalid',
  ]);
  assert.equal(digest.evidence.egress.capacitorHttp, undefined);
  assert.equal((await proof.runCheck(1)).status, 'fail');
  assert.throws(() => proof.safari.runCheck(6), /Safari fixture runs checks 1 through 5/);
  const before = proof.prepareRelaunch();
  assert.equal((await proof.safari.verifyStorage(before)).status, 'fail');
  const reloaded = makeProof();
  const storage = await reloaded.safari.verifyStorage(before);
  assert.equal(storage.status, 'pass', JSON.stringify(storage.evidence));
  assert.equal(storage.evidence.after.token, before.token);
});

test('independent checks return the full report and the native-driven phases reach checks 8–10', async (t) => {
  const { fixture, offline, workers, makeProof } = createProofHarness(t);
  const proof = makeProof();
  const failedStartup = makeProof();
  failedStartup.fixtureReady = Promise.reject(new Error('Unable to import the frontend'));
  assert.match((await failedStartup.runCheck(2)).evidence.error, /Unable to import the frontend/);
  assert.equal((await failedStartup.runCheck(1)).status, 'pass');
  assert.equal((await failedStartup.runCheck(6)).status, 'pass');
  const manifest = JSON.parse(fixture.files['/manifest.json']);
  const fixtureEvidence = {
    version: manifest.version, generatedAt: manifest.generated_at,
    trackSHA256: manifest.artifacts.track.sha256, queueCard: 'Synthetic proof target',
  };
  proof.fixtureEvidence = fixtureEvidence;
  const initialResults = [];
  for (let id = 1; id <= 7; id++) {
    if (id === 4) window.__opdMap.blankNextFrame();
    initialResults.push(await proof.runCheck(id));
  }
  assert.deepEqual(proof.summary(), {
    fixtureSHA256: fixture.fixtureSHA256, fixture: fixtureEvidence,
    documentId: proof.documentId, localOrigin: 'capacitor://localhost', offline,
  });
  assert.deepEqual(initialResults.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(window.__opdMap.getSource('g1-worker'), undefined);
  assert.equal(window.__opdMap.getLayer('g1-worker'), undefined);
  workers[0].url = 'https://off-origin.invalid/assets/maplibre-gl-worker-fixture.js';
  assert.equal((await proof.runCheck(2)).status, 'fail');
  workers[0].url = '/assets/maplibre-gl-worker-fixture.js';
  workers[0].error = 'Worker script failed';
  const failedWorker = await proof.runCheck(2);
  assert.equal(failedWorker.status, 'fail');
  assert.match(failedWorker.evidence.stack, /Actual bundled MapLibre worker module did not start/);
  assert.equal(failedWorker.evidence.workers[0].error, 'Worker script failed');
  delete workers[0].error;

  // XCTest collects checks 8–10 separately after the first launch has returned.
  const beforeRelaunch = proof.prepareRelaunch();
  const relaunched = makeProof();
  const relaunch = await relaunched.verifyRelaunch(beforeRelaunch, {
    beforeLaunchId: 'first-launch', afterLaunchId: 'second-launch', appQuitObserved: true,
  });
  const beforeRecovery = await relaunched.select('iss');
  assert.equal(localStorage.getItem(TAB_STORAGE_KEY), 'tab-iss');
  const recovered = makeProof();
  const recovery = await recovered.verifyRecovery(beforeRecovery, { terminationCallbacks: 1, reloads: 1 });
  const stress = await recovered.stress(600_000);
  const results = [...initialResults, relaunch, recovery, stress];
  assert.deepEqual(results.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (const result of results) {
    assert.deepEqual(Object.keys(result).sort(), ['evidence', 'id', 'status']);
    assert.equal(result.status, 'pass', 'Check ' + result.id + ': ' + JSON.stringify(result.evidence));
    assert.ok(Object.keys(result.evidence).length > 0);
  }
  assert.equal(initialResults[4].evidence.geometry.fixtureEpoch, '2026-11-10T00:00:00Z');
  assert.equal(initialResults[6].evidence.witnessedPaths, 100);
  assert.deepEqual(stress.evidence.sessions.map(({ verifiedMoveTimesMs }) => verifiedMoveTimesMs),
    Array.from({ length: 2 }, () => Array.from({ length: 30 }, (_, i) => i * 10_000)));

  const lostProof = makeProof();
  window.__opdMap.loseOnRepaint();
  const lostFrame = await lostProof.runCheck(4);
  assert.equal(lostFrame.status, 'fail');
  assert.match(lostFrame.evidence.error, /webglcontextlost: GPU disconnected/);
  const lostRenderer = await lostProof.runCheck(3);
  assert.equal(lostRenderer.status, 'fail');
  assert.match(lostRenderer.evidence.error, /webglcontextlost: GPU disconnected/);
});

test('failed renderer checks retain creation events by canvas tab and document without published renderers', async (t) => {
  const { makeProof, contextEvent } = createProofHarness(t);
  const proof = makeProof();
  await proof.select('iss');
  const mapCanvas = window.__opdMap.getCanvas();
  const issCanvas = window.__opdIss.getCanvas();
  delete window.__opdMap;
  delete window.__opdIss;
  contextEvent(mapCanvas, 'webglcontextcreationerror', 'Map GPU unavailable');
  contextEvent(issCanvas, 'webglcontextcreationerror', 'ISS GPU unavailable');

  for (const [id, tab, statusMessage] of [
    [2, 'map', 'Map GPU unavailable'], [3, 'map', 'Map GPU unavailable'],
    [4, 'map', 'Map GPU unavailable'], [5, 'iss', 'ISS GPU unavailable'],
  ]) {
    const result = await proof.runCheck(id);
    assert.equal(result.status, 'fail');
    assert.match(result.evidence.error, new RegExp('Timed out waiting for ' + tab + ' renderer'));
    assert.deepEqual(result.evidence.webglContextEvents, [
      { documentId: proof.documentId, tab, type: 'webglcontextcreationerror', statusMessage, atMs: 0 },
    ]);
  }

  const reloaded = makeProof();
  assert.notEqual(reloaded.documentId, proof.documentId);
  const noContextEvent = await reloaded.runCheck(3);
  assert.equal(noContextEvent.status, 'fail');
  assert.equal(noContextEvent.evidence.webglContextEvents, undefined);
});

test('a generic worker query TypeError preserves context events and worker evidence after restoration', async (t) => {
  const { makeProof, workers, contextEvent } = createProofHarness(t);
  const proof = makeProof();
  const map = window.__opdMap;
  let firstQuery = true;
  map.querySourceFeatures = () => {
    if (firstQuery) {
      contextEvent(map.getCanvas(), 'webglcontextlost', 'GPU disconnected');
      firstQuery = false;
    }
    throw new TypeError('Cannot read properties of null');
  };
  const loss = { documentId: proof.documentId, tab: 'map', type: 'webglcontextlost', statusMessage: 'GPU disconnected', atMs: 0 };
  const failedQuery = await proof.runCheck(2);
  assert.equal(failedQuery.status, 'fail');
  assert.equal(failedQuery.evidence.error, 'TypeError: Cannot read properties of null');
  assert.deepEqual(failedQuery.evidence.workers, workers);
  assert.deepEqual(failedQuery.evidence.webglContextEvents, [loss]);

  contextEvent(map.getCanvas(), 'webglcontextrestored');
  assert.equal((await proof.runCheck(3)).status, 'pass');
  const afterRestore = await proof.runCheck(2);
  assert.equal(afterRestore.status, 'fail');
  assert.deepEqual(afterRestore.evidence.webglContextEvents, [loss, { ...loss, type: 'webglcontextrestored', statusMessage: '' }]);
  assert.deepEqual(failedQuery.evidence.webglContextEvents, [loss]);
});

test('stress reports a renderer failure', async () => {
  const original = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { getElementById() { throw new Error('renderer failed'); } });
  try {
    const proof = createProof({});
    const result = await proof.stress(600_000);
    assert.equal(result.status, 'fail');
    assert.match(result.evidence.error, /renderer failed/);
  } finally {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  }
});

test('Map stress keeps its requested camera while a zoom-out waits for tiles', async (t) => {
  const { makeProof } = createProofHarness(t);
  const proof = makeProof();
  const map = window.__opdMap;
  const jumpTo = map.jumpTo;
  const repaint = map.triggerRepaint;
  const issCenter = [-97, 28];
  let bearingWrites = 0;
  const camera = proof.guardMapCamera({
    setCenter: (center) => jumpTo({ center, zoom: map.getZoom() }),
    easeTo: ({ center }) => jumpTo({ center, zoom: map.getZoom() }),
    setBearing: () => { bearingWrites++; },
  });
  let zoomOutFrames = null;
  t.mock.method(map, 'jumpTo', (next) => {
    if (zoomOutFrames === null && map.getZoom() === 4.9 && next.zoom === 3) {
      zoomOutFrames = 0;
      map.blankNextFrame();
    }
    jumpTo(next);
  });
  t.mock.method(map, 'triggerRepaint', () => {
    if (zoomOutFrames !== null && zoomOutFrames++ === 1) {
      camera.setCenter(issCenter);
      camera.easeTo({ center: issCenter });
      camera.setBearing(0);
    }
    repaint();
  });

  const result = await proof.stress(600_000);
  assert.equal(result.status, 'pass', JSON.stringify(result.evidence));
  assert.ok(zoomOutFrames >= 2);
  assert.equal(bearingWrites, 0);
  camera.setCenter(issCenter);
  assert.deepEqual(map.getCenter(), { lng: -97, lat: 28 });
});

test('ISS stress keeps its camera during resize and restores nadir with the side dock on the next tick', async (t) => {
  const [bundle] = await build({
    configFile: false,
    root: fileURLToPath(new URL('../../frontend/', import.meta.url)),
    publicDir: false,
    logLevel: 'silent',
    plugins: [issCameraHold],
    build: {
      lib: { entry: 'src/iss-view/index.ts', name: 'IssView', formats: ['iife'] },
      minify: false,
      write: false,
    },
  });
  const tle = await readFile(new URL('../../tests/fixtures/iss-2026-11-10.txt', import.meta.url), 'utf8');
  const fixture = makeFixture(tle.trim().split('\n'));
  const { makeProof } = createProofHarness(t);
  const proof = makeProof();
  const map = window.__opdIss;
  const jumpTo = map.jumpTo;
  const repaint = map.triggerRepaint;
  const browser = new Window({ url: 'https://g1-fixture.invalid/' });
  browser.innerWidth = 760;
  browser.innerHeight = 580;
  const host = browser.document.createElement('div');
  Object.defineProperty(host, 'clientWidth', { value: 760 });
  browser.document.body.append(host);
  browser.__opdG1 = proof;
  const timer = t.mock.method(browser, 'setInterval', () => 1);
  const load = compileFunction(bundle.output[0].code + '\nreturn IssView;',
    ['window', 'document', 'HTMLElement', 'getComputedStyle', 'ResizeObserver'], { filename: 'iss-view-proof.js' });
  const { mountIssScene } = load(browser, browser.document, browser.HTMLElement, browser.getComputedStyle.bind(browser), browser.ResizeObserver);
  const scene = mountIssScene(host, {
    nowMs: () => fixture.now, launches: () => [], session: { mode: 'horizon' },
    createRenderer: () => ({
      ready: async () => {}, resize() {}, destroy() {},
      aim({ pose }) {
        jumpTo({ center: [pose.camera.lonDeg, pose.camera.latDeg], zoom: 4.8478066574280145 });
      },
    }),
  });
  t.after(async () => {
    scene.dispose();
    await browser.happyDOM.close();
  });
  scene.update({ manifestVersion: 'g1', generatedAtMs: fixture.now, track: JSON.parse(fixture.files['/v/g1/track.json']) });
  await Promise.resolve();
  assert.equal(scene.phase(), 'running');
  const nadir = host.querySelector('[data-iss-preset="nadir"]');
  const querySelector = document.querySelector;
  t.mock.method(document, 'querySelector', (selector) => (
    selector === '[data-iss-preset="nadir"]' ? nadir : querySelector(selector)
  ));
  const readCamera = () => ({ center: map.getCenter(), zoom: map.getZoom() });
  nadir.click();
  const nadirCamera = readCamera();
  const sceneRoot = scene.element();
  assert.equal(sceneRoot.dataset.issSideDock, undefined);
  assert.equal(timer.mock.calls.length, 1);
  const [tick] = timer.mock.calls[0].arguments;
  let zoomOutFrames = null;
  t.mock.method(map, 'jumpTo', (next) => {
    if (zoomOutFrames === null && map.getZoom() === 4.9 && next.zoom === 3) {
      zoomOutFrames = 0;
      map.blankNextFrame();
    }
    jumpTo(next);
  });
  t.mock.method(map, 'triggerRepaint', () => {
    if (zoomOutFrames !== null && zoomOutFrames++ === 1) {
      assert.equal(proof.heldCamera, 'iss');
      browser.innerHeight = 550;
      browser.dispatchEvent(new browser.Event('resize'));
    }
    repaint();
  });

  const result = await proof.stress(600_000);
  assert.equal(result.status, 'pass', JSON.stringify(result.evidence));
  assert.ok(zoomOutFrames >= 2);
  assert.notDeepEqual(readCamera(), nadirCamera);
  tick();
  assert.deepEqual(readCamera(), nadirCamera);
  assert.equal(sceneRoot.dataset.issSideDock, 'on');
});

test('failed stress retains the rendered and requested camera evidence', async (t) => {
  const { makeProof } = createProofHarness(t);
  const proof = makeProof();
  t.mock.method(window.__opdMap, 'getCenter', () => ({ lng: 0, lat: 0 }));

  const { status, evidence } = await proof.stress(600_000);
  assert.equal(status, 'fail');
  assert.match(evidence.error, /requested camera/);
  assert.deepEqual(evidence.sessions.map(({ tab, moves }) => ({ tab, moves })), [{ tab: 'map', moves: 0 }]);
  assert.equal(evidence.before.zoom, 2);
  assert.equal(evidence.actual.zoom, 3);
  assert.deepEqual([evidence.actual.lng, evidence.actual.lat], [0, 0]);
  assert.equal(evidence.requested.zoom, 3);
  assert.notDeepEqual(evidence.requested.center, [0, 0]);
});

test('stress rejects a shortened or increased duration', async (t) => {
  const { makeProof } = createProofHarness(t);
  const proof = makeProof();
  for (const duration of [60_000, 599_999, 600_001]) {
    const result = await proof.stress(duration);
    assert.equal(result.status, 'fail');
    assert.match(result.evidence.error, /exactly 600000/);
  }
});

test('a page reload cannot stand in for app quit or native process termination', () => {
  const before = { documentId: 'before', tab: 'tab-iss', token: 'sentinel' };
  const after = { ...before, documentId: 'after' };
  assert.throws(() => verifyRelaunch(before, after, {}), /actual app quit/);
  assert.throws(() => verifyRecovery(before, after, {}), /native web process/);
  assert.throws(() => verifyRecovery(before, { ...after, tab: 'tab-map' }, { terminationCallbacks: 1, reloads: 1 }), /changed tab/);
  assert.equal(verifyRelaunch(before, after, { appQuitObserved: true, beforeLaunchId: 'a', afterLaunchId: 'b' }).after.token, 'sentinel');
});

test('rendered stress frames must match the requested pan and zoom', () => {
  const before = { lng: 0, lat: 0, zoom: 3 };
  const after = { lng: 12, lat: 15, zoom: 4 };
  assert.doesNotThrow(() => verifyMove(before, after, [12, 15], 4));
  assert.throws(() => verifyMove(before, before, [12, 15], 4), {
    message: /requested camera/,
    evidence: { before, actual: before, requested: { center: [12, 15], zoom: 4 } },
  });
  assert.throws(() => verifyMove(before, { ...after, zoom: 3 }, [12, 15], 3), /requested camera/);
  assert.throws(() => verifyMove(before, { ...after, lng: 0, lat: 0 }, [0, 0], 4), /requested camera/);
  assert.equal(CHECKS.length, 10);
});

function stressSessions() {
  return ['map', 'iss'].map((tab) => ({
    tab, elapsedMs: 300_005, moves: 10, tileFrames: 10, minimumTilePixels: 60,
    verifiedMoveTimesMs: Array.from({ length: 10 }, (_, i) => (i + 1) * 30_000),
  }));
}

test('full stress accepts both five-minute timelines with regular verified tile moves', () => {
  const sessions = stressSessions();
  assert.equal(verifyStress(sessions, 600_000).actualDurationMs, 600_010);
  assert.throws(() => verifyStress([{ ...sessions[0], elapsedMs: 299_995 }, sessions[1]], 600_000), /requested duration/);
  assert.throws(() => verifyStress([{ ...sessions[0], tileFrames: 999 }, sessions[1]], 600_000), /bundled tiles/);
  assert.throws(() => verifyStress([sessions[0], { ...sessions[1], minimumTilePixels: 0 }], 600_000), /bundled tiles/);
});

test('stress rejects a long gap between verified moves on either renderer', () => {
  for (const index of [0, 1]) {
    const sessions = stressSessions();
    const stalled = sessions[index];
    stalled.verifiedMoveTimesMs[4] = 175_000;
    assert.throws(() => verifyStress(sessions, 600_000), new RegExp(stalled.tab + '.*gap'));

    const lateStart = stressSessions();
    lateStart[index].verifiedMoveTimesMs[0] = 35_000;
    assert.throws(() => verifyStress(lateStart, 600_000), new RegExp(stalled.tab + '.*gap'));
  }
});

test('stress rejects a renderer without a move in its final 30 seconds', () => {
  for (const index of [0, 1]) {
    const sessions = stressSessions();
    const stopped = sessions[index];
    stopped.verifiedMoveTimesMs = Array.from({ length: 10 }, (_, i) => i * 29_000);
    assert.throws(() => verifyStress(sessions, 600_000), new RegExp(stopped.tab + '.*final'));
  }
});
