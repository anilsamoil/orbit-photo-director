import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserHost } from '../src/host/browser';
import { installHost } from '../src/host/facade';
import { dispatchAdapterTransport } from './adapter-transport';

import { maplibreMapOptions, maplibreStyle } from '../src/map/adapters/maplibre';
import { initialCamera } from '../src/map/map-core/camera';
import {
  MANIFEST_FIXTURE,
  TRACK_FIXTURE,
  buildMapDock,
  currentMaplibreDouble,
  renderedMap,
  resetMaplibreDouble,
  stubArtifactFetch,
} from './maplibre-double';

vi.mock('maplibre-gl', async () => (await import('./maplibre-double')).maplibreModuleMock());

// map.ts keeps the map, the ISS marker and every bind*-once flag in module
// scope with no teardown, so a shared registry would let the first test
// decide what the rest observe. A fresh registry per test makes each case a
// first render.
let mapModule: typeof import('../src/map');

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-05-04T12:10:00Z'));
  buildMapDock();
  stubArtifactFetch({ 'passes.json': [], 'track.json': TRACK_FIXTURE });
  vi.resetModules();
  resetMaplibreDouble();
  mapModule = await import('../src/map');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('renderMap bring-up', () => {
  it('stacks twenty-three layers bottom-first, basemap under overlays under labels', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().layerOrder).toEqual([
      'esri-imagery-layer',
      'carto-dark-layer',
      'gibs-clouds-layer',
      'geo-ir-goes-west-layer',
      'geo-ir-goes-east-layer',
      'geo-ir-meteosat-0-layer',
      'geo-ir-meteosat-iodc-layer',
      'geo-ir-himawari-layer',
      'ne-coastline-layer',
      'night-lights-global-dim-layer',
      'terminator-night-fill-layer',
      'viirs-night-lights-layer',
      'iss-track-layer',
      'my-targets-casing',
      'my-targets-layer',
      'targets-layer',
      'terminator-line-layer',
      'subsolar-point-layer',
      'launch-hazard-fill-layer',
      'launch-hazard-outline-layer',
      'ascent-trajectory-layer',
      'ascent-pad-layer',
      'esri-labels-reference-layer',
    ]);
  });

  it('inserts the three night layers below the ground track so the polyline stays visible', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const beforeTrack = renderedMap().addLayerCalls
      .filter((call) => call.beforeId !== undefined)
      .map((call) => [call.id, call.beforeId]);
    expect(beforeTrack).toEqual([
      ['night-lights-global-dim-layer', 'iss-track-layer'],
      ['terminator-night-fill-layer', 'iss-track-layer'],
      ['viirs-night-lights-layer', 'iss-track-layer'],
    ]);
  });

  it('adds every runtime layer in one documented sequence', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().addLayerCalls.map((call) => call.id)).toEqual([
      'iss-track-layer',
      'my-targets-casing',
      'my-targets-layer',
      'targets-layer',
      'night-lights-global-dim-layer',
      'terminator-night-fill-layer',
      'viirs-night-lights-layer',
      'terminator-line-layer',
      'subsolar-point-layer',
      'launch-hazard-fill-layer',
      'launch-hazard-outline-layer',
      'ascent-trajectory-layer',
      'ascent-pad-layer',
      'esri-labels-reference-layer',
    ]);
  });

  it('wires every layer to a source that exists', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    const wiring = map.layerOrder.map((id) => [id, map.getLayer(id)?.source ?? null]);
    expect(wiring).toEqual([
      ['esri-imagery-layer', 'esri-imagery'],
      ['carto-dark-layer', 'carto-dark'],
      ['gibs-clouds-layer', 'gibs-clouds'],
      ['geo-ir-goes-west-layer', 'geo-ir-goes-west'],
      ['geo-ir-goes-east-layer', 'geo-ir-goes-east'],
      ['geo-ir-meteosat-0-layer', 'geo-ir-meteosat-0'],
      ['geo-ir-meteosat-iodc-layer', 'geo-ir-meteosat-iodc'],
      ['geo-ir-himawari-layer', 'geo-ir-himawari'],
      ['ne-coastline-layer', 'ne-coastline'],
      ['night-lights-global-dim-layer', null],
      ['terminator-night-fill-layer', 'terminator-night-fill'],
      ['viirs-night-lights-layer', 'viirs-night-lights'],
      ['iss-track-layer', 'iss-track'],
      ['my-targets-casing', 'my-targets'],
      ['my-targets-layer', 'my-targets'],
      ['targets-layer', 'targets'],
      ['terminator-line-layer', 'terminator-line'],
      ['subsolar-point-layer', 'subsolar-point'],
      ['launch-hazard-fill-layer', 'launch-hazards'],
      ['launch-hazard-outline-layer', 'launch-hazards'],
      ['ascent-trajectory-layer', 'ascent-trajectory'],
      ['ascent-pad-layer', 'ascent-pad'],
      ['esri-labels-reference-layer', 'esri-labels-reference'],
    ]);
    const dangling = wiring
      .filter(([, source]) => source !== null && !map.sources.has(source as string))
      .map(([id]) => id);
    expect(dangling).toEqual([]);
  });

  it('opens with the imagery, IR, night and launch overlays hidden', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    expect(map.layerOrder.filter((id) => map.visibilityOf(id) === 'none')).toEqual([
      'esri-imagery-layer',
      'geo-ir-goes-west-layer',
      'geo-ir-goes-east-layer',
      'geo-ir-meteosat-0-layer',
      'geo-ir-meteosat-iodc-layer',
      'geo-ir-himawari-layer',
      'night-lights-global-dim-layer',
      'viirs-night-lights-layer',
      'launch-hazard-fill-layer',
      'launch-hazard-outline-layer',
      'ascent-trajectory-layer',
      'ascent-pad-layer',
    ]);
  });

  it('constructs the map from buildStyle and initialCamera, not an inline literal', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const container = document.getElementById('map')!;
    const { style, container: constructedContainer, transformRequest, ...camera } = renderedMap().options;
    expect(constructedContainer).toBe(container);
    expect(style).toEqual(maplibreStyle(mapModule.buildStyle()));
    expect(transformRequest).toEqual(expect.any(Function));
    expect(camera).toEqual(maplibreMapOptions(initialCamera(container.clientWidth || window.innerWidth)));
  });

  it('adds the navigation control to the top left', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().controls.map((entry) => entry.position)).toEqual(['top-left']);
  });

  it('places one ISS marker on the map at the track position for now', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const { markers } = currentMaplibreDouble();
    expect(markers).toHaveLength(1);
    expect(markers[0]?.added).toBe(renderedMap());
    expect(markers[0]?.options.anchor).toBe('center');
    expect(markers[0]?.lngLat).toEqual([0.06, 0.01]);
  });

  it('binds the interaction handlers the map needs to answer a tap', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(renderedMap().handlers.map((entry) => `${entry.event}:${entry.layerId ?? '*'}`)).toEqual([
      'movestart:*',
      'moveend:*',
      'error:*',
      'click:*',
      'mouseenter:targets-layer',
      'mouseleave:targets-layer',
      'mouseenter:my-targets-layer',
      'mouseleave:my-targets-layer',
      'dragstart:*',
      'zoomstart:*',
      'rotatestart:*',
      'moveend:*',
      'click:launch-hazard-fill-layer',
      'click:ascent-pad-layer',
      'mouseenter:ascent-pad-layer',
      'mouseleave:ascent-pad-layer',
      'styledata:*',
      'dragstart:*',
      'zoomstart:*',
      'rotatestart:*',
      'moveend:*',
      'moveend:*',
      'contextmenu:*',
      'touchstart:*',
      'touchmove:*',
      'touchend:*',
      'click:dropped-pin-layer',
      'mouseenter:dropped-pin-layer',
      'mouseleave:dropped-pin-layer',
      'error:*',
      'moveend:*',
    ]);
  });

  it('is idempotent: a second render adds no duplicate layer, source or marker', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const map = renderedMap();
    const layers = [...map.layerOrder];
    const sources = [...map.sources.keys()];
    const addLayerCalls = map.addLayerCalls.length;
    await mapModule.renderMap(MANIFEST_FIXTURE);
    expect(map.layerOrder).toEqual(layers);
    expect([...map.sources.keys()]).toEqual(sources);
    expect(map.addLayerCalls).toHaveLength(addLayerCalls);
    expect(currentMaplibreDouble().constructed).toHaveLength(1);
    expect(currentMaplibreDouble().markers).toHaveLength(1);
  });

  it('keeps the badge tied to the cloud tiles after UTC midnight', async () => {
    await mapModule.renderMap(MANIFEST_FIXTURE);
    const cloudSource = renderedMap().getSource('gibs-clouds');
    const badge = document.querySelector('.map-imagery-date');
    expect(cloudSource?.spec.tiles).toEqual([expect.stringContaining('/default/2026-05-03/')]);
    expect(badge?.textContent).toBe('Imagery: 2026-05-03 daily · ~1 day old');

    vi.setSystemTime(new Date('2026-05-05T00:10:00Z'));
    await mapModule.refreshMapForManifest({ ...MANIFEST_FIXTURE, cloud_composite_hour: '2026-05-05T00:00:00Z' });
    expect(renderedMap().getSource('gibs-clouds')?.spec.tiles).toEqual([expect.stringContaining('/default/2026-05-03/')]);
    expect(renderedMap().tilesSetOn('gibs-clouds')).toEqual([]);
    expect(badge?.textContent).toBe('Imagery: 2026-05-03 daily · ~2 days old');
  });
});

describe('optional Map Satellites capability', () => {
  it.each([
    { kind: 'ios', capability: 'startup.v1' },
    { kind: 'ios', capability: 'identity.v1' },
    { kind: 'browser', capability: 'tiles.v1' },
  ] as const)('omits controls, restored selections and lookups on $capability', async ({ kind, capability }) => {
    const browser = createBrowserHost(dispatchAdapterTransport);
    installHost({ ...browser, kind, capabilities: new Set([capability]) });
    if (kind === 'ios') vi.stubGlobal('Capacitor', { getPlatform: () => 'ios' });
    const panel = document.createElement('div');
    panel.id = 'satellite-picker-panel';
    document.body.append(panel);
    localStorage.setItem('opd-selected-satellites', '["48274"]');
    localStorage.setItem('opd-hidden-published-satellites', '["tracked:starship"]');
    const reads = vi.spyOn(localStorage, 'getItem');
    const requests = stubArtifactFetch({
      'passes.json': [], 'track.json': TRACK_FIXTURE, 'tracked.json': { objects: [] },
    });
    const manifest = {
      ...MANIFEST_FIXTURE, artifacts: {
        ...MANIFEST_FIXTURE.artifacts,
        tracked: { path: 'v/fixture/tracked.json', bytes: 14, sha256: '' },
      },
    };
    try {
      const render = mapModule.renderMap(manifest, []);
      const toggle = document.getElementById('toggle-satellite-picker');
      const picker = document.getElementById('satellite-picker-panel');
      await render;
      expect(toggle).toBeNull();
      expect(picker).toBeNull();
      await mapModule.refreshMapForManifest(manifest, []);
      expect(reads).not.toHaveBeenCalledWith('opd-selected-satellites');
      expect(reads).not.toHaveBeenCalledWith('opd-hidden-published-satellites');
      const urls = requests.mock.calls.map(([input]) => String(input));
      expect(urls.some(url => url.endsWith('/track.json'))).toBe(true);
      expect(urls.some(url => url.endsWith('/tracked.json'))).toBe(false);
      expect(urls.some(url => url.includes('celestrak.org'))).toBe(false);
      expect(mapModule.getSatelliteTopbarReadouts()).toEqual([]);
      expect(renderedMap().layerOrder).toContain('iss-track-layer');
      expect(currentMaplibreDouble().markers).toHaveLength(1);
      expect(currentMaplibreDouble().markers[0]?.lngLat).toEqual([0.06, 0.01]);
      expect(localStorage.getItem('opd-selected-satellites')).toBe('["48274"]');
    } finally {
      reads.mockRestore();
      installHost(browser);
    }
  });

  it('declines direct satellite lookup before reading cached or remote elements when disabled', async () => {
    const browser = createBrowserHost(dispatchAdapterTransport);
    const { resolveOrbit, CURATED_SATELLITES } = await import('../src/satellites');
    const requests = stubArtifactFetch({});
    installHost({ ...browser, capabilities: new Set(['plans.v1', 'tiles.v1']) });
    const reads = vi.spyOn(localStorage, 'getItem');
    try {
      await resolveOrbit(CURATED_SATELLITES[1]!, [], 'ask');
      expect(reads).not.toHaveBeenCalled();
      expect(requests).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      installHost(browser);
    }
  });
});
