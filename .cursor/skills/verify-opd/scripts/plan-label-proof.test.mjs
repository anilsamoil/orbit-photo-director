import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { PLAN_TILE_HELPERS } from './drive.mjs';

function loadHelpers() {
  const context = {
    performance,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: { querySelectorAll: () => [] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  };
  vm.createContext(context);
  vm.runInContext(`${PLAN_TILE_HELPERS}\nthis.planWaitTiles = planWaitTiles;\nthis.planRasterReady = planRasterReady;\nthis.planSymbolNames = planSymbolNames;\nthis.planViewport = planViewport;\nthis.planLockRasterCamera = planLockRasterCamera;\nthis.planReleaseRasterCamera = planReleaseRasterCamera;\nthis.planCameraMatches = planCameraMatches;\nthis.planCanadaReady = planCanadaReady;\nthis.planWaitCanada = planWaitCanada;\nthis.planPaintOpacity = planPaintOpacity;\nthis.planWaitTiles = planWaitTiles;`, context);
  return context;
}

function loadedManager(zoom) {
  const z = Math.max(0, Math.round(zoom + 1));
  const n = 2 ** z;
  const lng = 2;
  const lat = 46;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lng + 180) / 360) * n)));
  const rad = lat * Math.PI / 180;
  const yRaw = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n);
  const y = Math.max(0, Math.min(n - 1, yRaw));
  const coord = { canonical: { z, x, y } };
  return {
    getVisibleCoordinates: () => [coord],
    getTile: () => ({ state: 'loaded' }),
  };
}

function waitingMap({ idle, unloadAfterRepaint, idleAfterMs = 0, center = { lng: 2, lat: 46 } }) {
  let tilesReady = true;
  const zoom = center.lng === 37 ? 6.5 : 2;
  const z = Math.max(0, Math.round(zoom + 1));
  const n = 2 ** z;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((center.lng + 180) / 360) * n)));
  const rad = center.lat * Math.PI / 180;
  const yRaw = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n);
  const y = Math.max(0, Math.min(n - 1, yRaw));
  const coord = { canonical: { z, x, y } };
  const manager = {
    getVisibleCoordinates: () => [coord],
    getTile: () => ({ state: tilesReady ? 'loaded' : 'loading' }),
    hasTransition: () => false,
  };
  let pending = null;
  let listeners = 0;
  return {
    getZoom: () => zoom,
    getCenter: () => center,
    areTilesLoaded: () => tilesReady,
    loaded: () => tilesReady,
    getCanvas: () => ({ clientWidth: 400, clientHeight: 300, getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) }),
    getStyle: () => ({ sources: {}, layers: [] }),
    project: () => ({ x: 10, y: 10 }),
    style: { tileManagers: { 'inset-labels': manager, 'inset-basemap': manager } },
    listeners() { return listeners; },
    on(event, callback) {
      if (event !== 'idle') return;
      listeners += 1;
      if (!idle) return;
      pending = setTimeout(() => {
        pending = null;
        if (unloadAfterRepaint) tilesReady = false;
        callback();
      }, idleAfterMs);
    },
    off() {
      listeners = Math.max(0, listeners - 1);
      if (pending) {
        clearTimeout(pending);
        pending = null;
      }
    },
    triggerRepaint() {},
  };
}

function centerTile(z) {
  const n = 2 ** z;
  const lng = 2;
  const lat = 46;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lng + 180) / 360) * n)));
  const rad = lat * Math.PI / 180;
  const yRaw = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n);
  const y = Math.max(0, Math.min(n - 1, yRaw));
  return { canonical: { z, x, y } };
}

function cappedFranceMap(zoom) {
  const labelZ = Math.min(6, Math.max(0, Math.round(zoom + 1)));
  const baseZ = Math.min(20, Math.max(0, Math.round(zoom + 1)));
  const manager = (z) => ({
    getVisibleCoordinates: () => [centerTile(z)],
    getTile: () => ({ state: 'loaded' }),
    hasTransition: () => false,
  });
  return {
    getZoom: () => zoom,
    getCenter: () => ({ lng: 2, lat: 46 }),
    areTilesLoaded: () => true,
    loaded: () => true,
    getCanvas: () => ({
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }),
    }),
    getStyle: () => ({
      sources: {
        'inset-labels': { tiles: ['https://tiles.example/labels/{z}/{y}/{x}'], tileSize: 256, maxzoom: 6 },
        'inset-basemap': { tiles: ['https://tiles.example/dark/{z}/{y}/{x}'], tileSize: 256, maxzoom: 20 },
      },
      layers: [],
    }),
    project: () => ({ x: 10, y: 10 }),
    getRenderWorldCopies: () => false,
    style: {
      tileManagers: {
        'inset-labels': manager(labelZ),
        'inset-basemap': manager(baseZ),
      },
    },
    on(event, callback) {
      if (event === 'idle') queueMicrotask(callback);
    },
    off() {},
    triggerRepaint() {},
  };
}

test('below zoom 1.5 a quiet reference source is ready and a visible reference tile is not', async () => {
  const { planWaitTiles, planRasterReady } = loadHelpers();
  const quiet = cappedFranceMap(1.2);
  quiet.style.tileManagers['inset-labels'] = {
    getVisibleCoordinates: () => [],
    getTile: () => null,
    hasTransition: () => false,
  };
  const waited = await planWaitTiles(quiet);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.equal(waited.urls.some((url) => url.includes('/labels/')), false);
  const shown = cappedFranceMap(1.2);
  assert.equal(planRasterReady(shown), false);
  const loaded = cappedFranceMap(1.5);
  assert.equal(planRasterReady(loaded), true);
});

test('France at 5.49, 5.5, 6.5, and 8 counts each source at the tile it draws', async () => {
  const { planWaitTiles, planViewport } = loadHelpers();
  for (const zoom of [5.49, 5.5, 6.5, 8]) {
    const map = cappedFranceMap(zoom);
    const waited = await planWaitTiles(map);
    const labelZ = Math.min(6, Math.max(0, Math.round(zoom + 1)));
    const baseZ = Math.min(20, Math.max(0, Math.round(zoom + 1)));
    assert.equal(waited.tilesOk, true, `${zoom} ${JSON.stringify(waited.detail)}`);
    assert.equal(waited.tileZ, labelZ);
    assert.ok(waited.urls.some((url) => url.includes(`/labels/${labelZ}/`)), waited.urls.join(' '));
    assert.ok(waited.urls.some((url) => url.includes(`/dark/${baseZ}/`)), waited.urls.join(' '));
    assert.equal(waited.urls.some((url) => url.includes(`/labels/${Math.round(zoom + 1)}/`)), zoom <= 5.49);
    const scale = planViewport(map).scale;
    const drawn = (512 * (2 ** zoom)) / (256 * (2 ** labelZ));
    assert.ok(Math.abs(scale - drawn) < 1e-9, `${zoom} scale ${scale} expected ${drawn}`);
  }
});

test('a repaint that never goes idle is still a tile failure, and the listener is removed', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  const timedOut = await planWaitTiles(map);
  assert.equal(timedOut.tilesOk, false);
  assert.equal(map.listeners(), 0);
  assert.match(PLAN_TILE_HELPERS, /PLAN_REPAINT_IDLE_MS = 2000/);
});

test('the raster lock covers one jump and the next jump reaches the requested camera', () => {
  const { planLockRasterCamera, planReleaseRasterCamera, planCameraMatches } = loadHelpers();
  let zoom = 1;
  let center = { lng: 0, lat: 0 };
  const map = {
    getZoom: () => zoom,
    getCenter: () => ({ ...center }),
    jumpTo(camera) {
      zoom = camera.zoom;
      center = { lng: camera.center[0], lat: camera.center[1] };
    },
  };
  planLockRasterCamera(map, { center: [-100, 50], zoom: 8 });
  map.jumpTo({ center: [2, 46], zoom: 1.2 });
  assert.equal(planCameraMatches(map, { center: [2, 46], zoom: 1.2 }).ok, false);
  assert.equal(map.getZoom(), 8);
  planReleaseRasterCamera(map);
  map.jumpTo({ center: [2, 46], zoom: 1.2 });
  assert.equal(planCameraMatches(map, { center: [2, 46], zoom: 1.2 }).ok, true);
  assert.equal(map.getZoom(), 1.2);
});

test('Kenya west settles inside the repaint idle limit and drops the listener', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: true, idleAfterMs: 1000, center: { lng: 37, lat: 1 } });
  const started = Date.now();
  const waited = await planWaitTiles(map);
  const elapsed = Date.now() - started;
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.ok(elapsed >= 900 && elapsed < 1500, elapsed);
  assert.equal(map.listeners(), 0);
  assert.ok(waited.repaintMs >= 900 && waited.repaintMs < 1500, waited.repaintMs);
});

test('a full capture paints dirty overlays when a queued repaint never runs', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  const events = new EventEmitter();
  map.on = events.on.bind(events);
  map.off = events.off.bind(events);
  let dirty = true;
  map.loaded = () => !dirty;
  // MapLibre coalesces triggerRepaint while its previous frame is pending.
  map.redraw = () => {
    dirty = false;
    events.emit('render');
  };
  const waited = await planWaitTiles(map, true);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.equal(dirty, false);
  assert.equal(events.listenerCount('idle'), 0);
  assert.equal(events.listenerCount('render'), 0);
});

test('a full readiness wait still requires loaded() and areTilesLoaded()', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  map.loaded = () => false;
  map.areTilesLoaded = () => false;
  const renderListeners = [];
  const baseOn = map.on;
  map.on = (event, callback) => {
    if (event === 'render') {
      renderListeners.push(callback);
      return;
    }
    baseOn(event, callback);
  };
  map.triggerRepaint = () => {
    for (const callback of renderListeners.slice()) callback();
  };
  const started = Date.now();
  const waited = await planWaitTiles(map, true);
  assert.equal(waited.tilesOk, false, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started >= 1500, Date.now() - started);
});

test('a full capture waits out placement and style transitions', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  map.loaded = () => true;
  map.areTilesLoaded = () => true;
  map.style.hasTransitions = () => true;
  const renderListeners = [];
  const baseOn = map.on;
  map.on = (event, callback) => {
    if (event === 'render') {
      renderListeners.push(callback);
      return;
    }
    baseOn(event, callback);
  };
  map.triggerRepaint = () => {
    for (const callback of renderListeners.slice()) callback();
  };
  const started = Date.now();
  const waited = await planWaitTiles(map, true);
  assert.equal(waited.tilesOk, false, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started >= 1500, Date.now() - started);
});

test('capturePlanCanvas keeps the full readiness argument', () => {
  const source = readFileSync(new URL('./drive.mjs', import.meta.url), 'utf8');
  const capture = source.slice(source.indexOf('async function capturePlanCanvas'), source.indexOf('function visiblePlanNames'));
  assert.match(capture, /planWaitTiles\(map, true\)/);
});

test('paint opacity includes the text color alpha', () => {
  const { planPaintOpacity } = loadHelpers();
  assert.equal(planPaintOpacity({ 'text-opacity': 1, 'text-color': '#f7f4ea' }), 1);
  assert.equal(planPaintOpacity({ 'text-opacity': 1, 'text-color': 'transparent' }), 0);
  assert.equal(planPaintOpacity({ 'text-opacity': 1, 'text-color': { r: 1, g: 1, b: 1, a: 0 } }), 0);
  assert.equal(planPaintOpacity({ 'text-opacity': 0.5, 'text-color': { r: 1, g: 1, b: 1, a: 0.5 } }), 0.25);
});

test('two paints settle a ready raster even when loaded() is false', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  map.loaded = () => false;
  map.areTilesLoaded = () => false;
  const renderListeners = [];
  const baseOn = map.on;
  map.on = (event, callback) => {
    if (event === 'render') {
      renderListeners.push(callback);
      return;
    }
    baseOn(event, callback);
  };
  map.triggerRepaint = () => {
    for (const callback of renderListeners.slice()) callback();
  };
  const started = Date.now();
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started < 500, Date.now() - started);
  assert.equal(map.listeners(), 0);
});

test('raster tiles that stay loading do not settle', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  for (const id of ['inset-labels', 'inset-basemap']) {
    map.style.tileManagers[id].getTile = () => ({ state: 'loading' });
  }
  const started = Date.now();
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, false, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started >= 1500, Date.now() - started);
  assert.equal(map.listeners(), 0);
});

test('loaded() without a render or an idle is still a tile failure', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  map.loaded = () => true;
  map.areTilesLoaded = () => true;
  map.isMoving = () => false;
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, false);
  assert.equal(waited.detail.idle, false);
  assert.equal(map.listeners(), 0);
});

test('a map that is not loaded and never goes idle is still a tile failure', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: false });
  map.loaded = () => false;
  map.isMoving = () => false;
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, false);
  assert.equal(waited.detail.idle, false);
  assert.equal(map.listeners(), 0);
});

test('a render settles only when the map and its tiles are both loaded', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: true, idleAfterMs: 400 });
  map.loaded = () => true;
  map.areTilesLoaded = () => true;
  const renderListeners = [];
  const baseOn = map.on;
  map.on = (event, callback) => {
    if (event === 'render') {
      renderListeners.push(callback);
      return;
    }
    baseOn(event, callback);
  };
  map.triggerRepaint = () => {
    for (const callback of renderListeners.slice()) callback();
  };
  const started = Date.now();
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started < 350, Date.now() - started);
  assert.equal(map.listeners(), 0);
});

test('the plan screenshot does not jump again when the camera is already there', () => {
  const source = readFileSync(new URL('./drive.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(map\.__opdRasterCamera && !planCameraMatches\(map, map\.__opdRasterCamera\)\.ok\) map\.jumpTo\(map\.__opdRasterCamera\);/);
});

test('a loading in-view raster tile omitted from the renderable list holds the gate', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: true });
  const visible = map.style.tileManagers['inset-labels'].getVisibleCoordinates()[0];
  const hidden = {
    tileID: { canonical: { z: visible.canonical.z, x: visible.canonical.x + 1, y: visible.canonical.y }, key: 'hidden' },
    state: 'loading',
  };
  for (const id of ['inset-labels', 'inset-basemap']) {
    map.style.tileManagers[id]._inViewTiles = {
      getAllTiles: () => [
        hidden,
        { tileID: { canonical: visible.canonical, key: 'center' }, state: 'loaded' },
      ],
    };
  }
  setTimeout(() => {
    hidden.state = 'loaded';
  }, 250);
  const started = Date.now();
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started >= 200, Date.now() - started);
  assert.equal(map.listeners(), 0);
});

test('the Canada hide wait is not applied to the main page', () => {
  const source = readFileSync(new URL('./drive.mjs', import.meta.url), 'utf8');
  const pair = source.slice(source.indexOf('async function compareLockedPair'), source.indexOf('export async function proveFractionalPlanLabels'));
  assert.match(pair, /withLockedPlan\(mainSend[^\n]*false\)/);
  assert.doesNotMatch(pair, /withLockedPlan\(mainSend[^\n]*true\)/);
  assert.match(pair, /planContractForDrive\([\s\S]*OPD_VERIFY_CANADA_WAIT !== '0'/);
  const ready = source.slice(source.indexOf('function planCanadaReady'), source.indexOf('let canadaTrack'));
  assert.doesNotMatch(ready, /Math\.round/);
  assert.match(source, /canadaTrack\.rasterShowsSameCountry\(/);
  assert.match(source, /canadaRasterView\(/);
});

function placedCanadaMap(hidden) {
  return {
    getZoom: () => 1.5,
    project: () => ({ x: 40, y: 40 }),
    getCanvas: () => ({
      clientWidth: 400,
      clientHeight: 300,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }),
      closest: () => ({ dataset: { insetHiddenCountries: hidden }, clientWidth: 400, clientHeight: 300 }),
    }),
    getStyle: () => ({ sources: { 'inset-labels': { maxzoom: 19 } }, layers: [] }),
    triggerRepaint() {},
    style: {
      _serializedAllLayers: () => ({}),
      imageManager: { listImages: () => [] },
      _layers: {},
      placement: {
        collisionIndex: {
          grid: { query: () => [{ key: { bucketInstanceId: 'b', featureIndex: 0 }, x1: 120, y1: 120, x2: 180, y2: 140 }] },
        },
        retainedQueryData: {
          b: {
            featureIndex: {
              lookupSymbolFeatures: () => ({
                'inset-countries': [{
                  feature: {
                    properties: { name: 'Canada' },
                    layer: {
                      source: 'inset-countries',
                      layout: { 'text-field': ['get', 'name'] },
                      paint: { 'text-opacity': hidden ? 0 : 1, 'text-color': '#f7f4ea' },
                    },
                  },
                }],
              }),
            },
          },
        },
      },
    },
  };
}

test('the Canada hide wait fails closed when the hide never arrives', async () => {
  const helpers = loadHelpers();
  helpers.rasterShowsSameCountry = () => true;
  const map = {
    getZoom: () => 1.5,
    project: () => ({ x: 0, y: 0 }),
    getCanvas: () => ({
      clientWidth: 100,
      clientHeight: 100,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
      closest: () => ({ dataset: { insetHiddenCountries: '' } }),
    }),
    style: {},
    triggerRepaint() {},
  };
  const started = Date.now();
  const waited = await helpers.planWaitCanada(map, 1.5);
  assert.equal(waited.ready, false);
  assert.equal(waited.showsSame, true);
  assert.ok(Date.now() - started >= 8000, Date.now() - started);
});

test('Canada is hidden only when rasterShowsSameCountry holds, and otherwise stays visible and placed', async () => {
  const helpers = loadHelpers();
  const { planCanadaReady } = helpers;
  assert.equal(planCanadaReady(1.5, ['Canada'], 0, true, false), true);
  assert.equal(planCanadaReady(1.5, [], 1, true, true), false);
  assert.equal(planCanadaReady(1.5, ['Canada'], 1, true, true), false);
  assert.equal(planCanadaReady(1.5, [], 1, false, true), true);
  assert.equal(planCanadaReady(1.5, ['Canada'], 0, false, true), false);
  assert.equal(planCanadaReady(1.5, [], 1, false, false), false);
  assert.equal(planCanadaReady(2.99, [], 1, false, true), true);
  assert.equal(planCanadaReady(2.99, ['Canada'], 0, false, false), false);
  assert.equal(planCanadaReady(3, [], undefined, false, false), true);
  helpers.rasterShowsSameCountry = () => false;
  const visible = await helpers.planWaitCanada(placedCanadaMap(''), 1.5);
  assert.equal(visible.ready, true);
  assert.equal(visible.showsSame, false);
  helpers.rasterShowsSameCountry = () => true;
  assert.equal(planCanadaReady(1.5, [], 1, true, true), false);
  const hidden = helpers.planCanadaReady(1.5, ['Canada'], 0, helpers.rasterShowsSameCountry(), false);
  assert.equal(hidden, true);
});

test('a loaded raster that is still fading does not settle until the fade ends', async () => {
  const { planWaitTiles } = loadHelpers();
  const map = waitingMap({ idle: true, idleAfterMs: 0 });
  let fading = true;
  for (const id of ['inset-labels', 'inset-basemap']) {
    map.style.tileManagers[id].hasTransition = () => fading;
  }
  setTimeout(() => { fading = false; }, 350);
  const started = Date.now();
  const waited = await planWaitTiles(map);
  assert.equal(waited.tilesOk, true, JSON.stringify(waited.detail));
  assert.ok(Date.now() - started >= 300, Date.now() - started);
  assert.equal(map.listeners(), 0);
});

test('tiles are read again after the repaint idle', async () => {
  const { planWaitTiles } = loadHelpers();
  const dropped = await planWaitTiles(waitingMap({ idle: true, unloadAfterRepaint: true }));
  assert.equal(dropped.tilesOk, false);
  const held = await planWaitTiles(waitingMap({ idle: true, unloadAfterRepaint: false }));
  assert.equal(held.tilesOk, true);
});

test('plan symbol names drop a transparent label and keep a swapped name', () => {
  const { planSymbolNames } = loadHelpers();
  const france = (layer) => ({
    properties: { name: 'France' },
    geometry: { type: 'Point', coordinates: [2, 46] },
    layer,
  });
  const painted = {
    type: 'symbol',
    source: 'inset-countries',
    paint: { 'text-opacity': 1, 'text-color': '#f7f4ea' },
    layout: { 'text-field': ['get', 'name'] },
  };
  const map = {
    getZoom: () => 2,
    getCanvas: () => ({ clientWidth: 400, clientHeight: 300 }),
    getStyle: () => ({ layers: [{ id: 'inset-countries', type: 'symbol', source: 'inset-countries', paint: painted.paint }] }),
    project: () => ({ x: 20, y: 20 }),
    queryRenderedFeatures: () => [
      france(painted),
      france({ ...painted, paint: { 'text-opacity': 0, 'text-color': '#f7f4ea' }, layout: { 'text-field': ['get', 'name'] } }),
      france({ ...painted, paint: { 'text-opacity': 1, 'text-color': 'transparent' }, layout: { 'text-field': ['get', 'name'] } }),
      france({ ...painted, layout: { 'text-field': 'X' } }),
    ],
  };
  assert.deepEqual([...planSymbolNames(map)], ['France', 'X']);
});

test('MapLibre color and formatted text stay visible, hidden text stays out, and two Frances both count', () => {
  const { planSymbolNames } = loadHelpers();
  const color = { r: 0.97, g: 0.96, b: 0.92, a: 1 };
  const clear = { r: 0, g: 0, b: 0, a: 0 };
  const formatted = { sections: [{ text: 'France' }] };
  const france = (layer) => ({
    properties: { name: 'France' },
    geometry: { type: 'Point', coordinates: [2, 46] },
    layer,
  });
  const visible = {
    type: 'symbol',
    source: 'inset-countries',
    paint: { 'text-opacity': 1, 'text-color': color },
    layout: { 'text-field': formatted, visibility: 'visible' },
  };
  const map = {
    getZoom: () => 1.49,
    getCanvas: () => ({ clientWidth: 400, clientHeight: 300 }),
    getStyle: () => ({ layers: [{ id: 'inset-countries', type: 'symbol', source: 'inset-countries', paint: { 'text-opacity': 1, 'text-color': '#f7f4ea' } }] }),
    project: () => ({ x: 20, y: 20 }),
    queryRenderedFeatures: () => [
      france(visible),
      france(visible),
      france({ ...visible, layout: { ...visible.layout, visibility: 'none' } }),
      france({ ...visible, paint: { 'text-opacity': 1, 'text-color': clear } }),
    ],
  };
  const names = [...planSymbolNames(map)];
  assert.deepEqual(names, ['France', 'France']);
});

for (const [index, side] of ['candidate', 'candidate after a visibility change', 'reference'].entries()) {
  test(`the low zoom ${side} sweep samples the settled country placement`, async () => {
    const source = readFileSync(new URL('./drive.mjs', import.meta.url), 'utf8');
    const sweep = source.slice(source.indexOf('const sweepNotes'), source.indexOf('const offCentroid =', source.indexOf('const sweepNotes')));
    const waits = [...sweep.matchAll(/await (planWaitTiles\(map[^)]*\))/g)];
    assert.equal(waits.length, 3);
    const map = waitingMap({ idle: false });
    const events = new EventEmitter();
    map.on = events.on.bind(events);
    map.off = events.off.bind(events);
    map.style.placement = { stale: true };
    map.loaded = () => !map.style.placement.stale;
    map.triggerRepaint = () => {
      events.emit('idle');
      setTimeout(() => {
        map.style.placement.stale = false;
        events.emit('render');
      }, 0);
    };
    const helpers = loadHelpers();
    helpers.map = map;
    helpers.zoom = map.getZoom();
    const result = await vm.runInContext(waits[index][1], helpers);
    assert.equal(result.tilesOk, true);
    assert.equal(map.style.placement.stale, false);
    assert.equal(events.listenerCount('idle') + events.listenerCount('render'), 0);
  });
}
