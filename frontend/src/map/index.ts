import type { InsetHandle } from '../insets/host';
import { hostKind, ingestPasses, layerById, selectIosPool, shownAttribution } from '../host/catalogue';
import { hasMapSatellites, hostTileUrl } from '../host/facade';
import { syncSatellitePicker } from '../map-chrome';
import { tileLayer, tileTemplate } from '../host/tiles';
import type { TileLayerId } from '../host/types';
import type { Manifest, PassEntry, Track } from '../types';
import { fetchArtifact, fetchIosPasses } from '../manifest';
import { loadTrackedRecords } from '../tracked';
import { createVendorMap } from './adapters/maplibre';
import { createIssRenderer } from './adapters/maplibre/iss-view';
import { createTrackInset } from './adapters/maplibre/track-inset';
import { sceneFrame, sensorField } from '../iss-view/model';
import { registerViirsAlphaProtocol } from './adapters/maplibre/viirs-alpha';
import { viirsAlphaUrl } from '../night-lights';
import { initialCamera } from './map-core/camera';
import { createClock } from './map-core/clock';
import { createMapCore, type MapCore } from './map-core/core';
import type { LayerSpec, StyleSpec } from './map-core/layer-spec';
import type { VendorMap } from './map-core/vendor-map';
import { FEATURES } from './features';
import {
  attachBasemap,
  bindBasemapClock,
  ensureImageryDateBadge,
  refreshBasemap,
  refreshForecastCloudLayer,
  resetBasemapForTest,
  setBasemapManifest,
  setCloudTileDate,
  setForecastSwapDeferred,
} from './features/basemap';
import {
  applyBearing,
  applyInitialBearing,
  bindBearingToggle,
  bindFollowMarker,
  bindFollowToggle,
  clearBearingPref,
  currentBearingMode,
  exitFollow,
  isFollowing,
  noteFollowCore,
  resetFollowMemoryForTest,
  setFollowEnv,
} from './features/follow-iss';
import { bindGroundTrackClock, refreshGroundTrack } from './features/ground-track';
import {
  createIssMarkerElement,
  hasIssMarker,
  issMarkerPosition,
  markerPositionAt,
  moveIssMarkerToView,
  syncIssMarker,
  tickIssMarker,
} from './features/iss-marker';
import { groundTrackFeatures } from './features/ground-track/geometry';
import { refreshLabels, resetLabelsForTest } from './features/labels';
import { applyPublishedOrbits, satellites } from './features/satellites';
import {
  ascentPadLayer,
  ascentTrajectoryLayer,
  bindAscentPad,
  bindExitFollow,
  bindLaunchStore,
  bindLaunchTargets,
  launchHazardFillLayer,
  launchHazardOutlineLayer,
  noteLaunchCore,
  refreshAscentTrajectorySource,
  resetLaunchForTest,
  setLaunchPasses,
  syncLaunchHazards,
  syncMapLaunchMode,
} from './features/launch-corridor';
import {
  GLOBAL_DIM_LAYER,
  NIGHT_LIGHTS_LAYER,
  refreshNightLights,
  resetNightLightsForTest,
} from './features/night-lights';
import {
  applyTargetLaunchVisibility,
  bindProfileChangedListener,
  bindTargetInteractions,
  bindTargetsClock,
  myTargetsCasingLayer,
  myTargetsLayer,
  noteTargetCore,
  refreshMyTargetsSource,
  refreshTargetsIfPresent,
  refreshTargetsSource,
  setTargetPasses,
  targetsLayer,
} from './features/targets';
import {
  SUBSOLAR_LAYER,
  TERMINATOR_FILL_LAYER,
  TERMINATOR_LINE_LAYER,
  bindTerminatorClock,
  refreshTerminator,
  refreshTerminatorGeometry,
} from './features/terminator';
import {
  bindScrubServices,
  bindTimeScrubClock,
  bindTimeSlider,
  bindTimeToggle,
  maybeSnapToLive,
  resetScrubControlsForTest,
  scrubTrack,
  setScrubTrack,
  updateTimeStepLabels,
  _resetScrubTierStateForTest,
} from './features/time-scrub';
import { setMapLaunchMode } from '../map-launch-mode';
import { parseProfileFromURL } from '../profile';
import {
  GIBS_GEO_IR_MAX_ZOOM,
  GIBS_MAX_ZOOM,
  GEO_IR_SOURCES,
  VIIRS_BLACK_MARBLE_MAX_ZOOM,
  geoIROwnedTileUrl,
  geoIRTimeForNow,
  geoIRWinBounds,
  gibsTrueColorUrl,
  yesterdayIso,
} from '../tile-precache';

export { createIssMarkerElement, markerPositionAt } from './features/iss-marker';
export { getSatelliteTopbarReadouts } from './features/satellites';
export {
  applyDistanceThreshold,
  buildTargetPopupContent,
  cloudSourceLabel,
  dropLookupPin,
  patchPopupWeather,
  pickTargetAtTap,
} from './features/targets';
export type { TargetHit, TargetPopupProps } from './features/targets';
export {
  buildAscentFeatures,
  buildLaunchMapFeatures,
  clearLaunchOnMap,
  focusLaunchOnMap,
  isLaunchShownOnMap,
  syncMapLaunchMode as _syncMapLaunchModeForTest,
} from './features/launch-corridor';
export {
  LOOKAHEAD_MAX_MINUTES,
  bindTimeSlider,
  bindTimeToggle,
  clampLookahead,
  formatViewTimeReadout,
  isScrubbed,
  maybeSnapToLive,
  rafCoalesce,
  setLookahead,
  _getScrubTier2RunCountForTest,
  _getViewTimeMsForTest,
  _isScrubTier2TimerArmedForTest,
  _resetScrubTierStateForTest,
} from './features/time-scrub';
export { applyFollowISS, readBearingMode, _resetFollowStateForTest } from './features/follow-iss';
export type { BearingMode } from './features/follow-iss';


let core: MapCore | null = null;
const clock = createClock();
registerViirsAlphaProtocol(() => clock.viewMs());
bindBasemapClock(clock);
bindTerminatorClock(clock);
bindGroundTrackClock(clock);
bindTargetsClock(clock);
bindTimeScrubClock(clock);
bindScrubServices({
  refreshTargets() {
    if (scrubTrack()) refreshTargetsSource();
  },
  hasMarker: hasIssMarker,
  hasTrack: () => scrubTrack() !== null,
  markerPosition: () => issMarkerPosition(),
  moveMarker: () => moveIssMarkerToView(),
  easeTo(pos) {
    if (core) core.easeTo({ center: [pos.lon, pos.lat], duration: 600 });
  },
  onLiveSnap(pos) {
    if (isFollowing() && core && scrubTrack()) core.easeTo({ center: [pos.lon, pos.lat], duration: 600 });
  },
  deferForecast: setForecastSwapDeferred,
  refreshForecast: refreshForecastCloudLayer,
});
bindLaunchTargets({
  refreshIfPresent: refreshTargetsIfPresent,
  refresh: refreshTargetsSource,
  applyVisibility: applyTargetLaunchVisibility,
});
bindExitFollow(exitFollow);
bindFollowMarker({
  hasTrack: () => scrubTrack() !== null,
  position: () => issMarkerPosition(),
});

function admittedTile(id: TileLayerId, upstream: string): string {
  return hostTileUrl(id, upstream);
}

export function buildStyle(dateIso = yesterdayIso()): StyleSpec {
  const dark = admittedTile('esri-dark', tileTemplate('esri-dark'));
  const imagery = admittedTile('esri-imagery', tileTemplate('esri-imagery'));
  const labels = admittedTile('esri-labels', tileTemplate('esri-labels'));
  const coast = admittedTile('natural-earth-coastline', tileTemplate('natural-earth-coastline'));
  const clouds = gibsTrueColorUrl(dateIso);
  const night = viirsAlphaUrl('2016-01-01', clock.viewMs());
  const sources: StyleSpec['sources'] = {};
  if (dark) sources['carto-dark'] = {
    type: 'raster',
    tiles: [dark],
    tileSize: 256,
    maxzoom: 16,
    attribution: shownAttribution('esri-dark-gray', tileLayer('esri-dark').attribution),
  };
  if (clouds) sources['gibs-clouds'] = {
    type: 'raster',
    tiles: [clouds],
    tileSize: 256,
    maxzoom: GIBS_MAX_ZOOM,
    attribution: shownAttribution('gibs-viirs-true-color', 'Imagery from <a href="https://earthdata.nasa.gov">NASA GIBS</a>'),
  };
  if (imagery) sources['esri-imagery'] = {
    type: 'raster',
    tiles: [imagery],
    tileSize: 256,
    maxzoom: 19,
    attribution: layerById('esri-world-imagery')!.attribution,
  };
  if (coast) sources['ne-coastline'] = {
    type: 'geojson',
    data: coast,
    attribution: shownAttribution('natural-earth-lines-labels', 'Coastlines: <a href="https://www.naturalearthdata.com/">Natural Earth</a>'),
  };
  if (night) sources['viirs-night-lights'] = {
    type: 'raster',
    tiles: [night],
    tileSize: 256,
    maxzoom: VIIRS_BLACK_MARBLE_MAX_ZOOM,
    attribution: shownAttribution('black-marble-2016-baseline', 'Night lights: <a href="https://earthdata.nasa.gov">NASA GIBS VIIRS Black Marble</a> (static 2016)'),
  };
  const frame = geoIRTimeForNow();
  for (const source of GEO_IR_SOURCES) {
    const tile = geoIROwnedTileUrl(source, frame);
    if (!tile) continue;
    const [west, south, east, north] = geoIRWinBounds(source);
    sources[source.sourceId] = {
      type: 'raster',
      tiles: [tile],
      tileSize: 256,
      minzoom: 0,
      maxzoom: GIBS_GEO_IR_MAX_ZOOM,
      bounds: [west, south, east, north],
      attribution: shownAttribution(
        'gibs-' + source.id + '-ir',
        tileLayer(source.feed === 'realearth' ? 'realearth-geo-ir' : 'gibs-geo-ir').attribution,
      ),
    };
  }
  if (labels) sources['esri-labels-reference'] = {
    type: 'raster',
    tiles: [labels],
    tileSize: 256,
    maxzoom: 19,
    attribution: shownAttribution('esri-reference-labels', tileLayer('esri-labels').attribution),
  };
  const layers: LayerSpec[] = [
    {
      id: 'esri-imagery-layer',
      type: 'raster' as const,
      source: 'esri-imagery',
      layout: { visibility: 'none' as const },
      paint: { 'raster-opacity': 1.0 },
    },
    {
      id: 'carto-dark-layer',
      type: 'raster' as const,
      source: 'carto-dark',
      paint: { 'raster-opacity': 1.0 },
    },
    {
      id: 'gibs-clouds-layer',
      type: 'raster',
      source: 'gibs-clouds',
      paint: { 'raster-opacity': 0.55 },
    },
    ...GEO_IR_SOURCES.map((source) => ({
      id: source.layerId,
      type: 'raster' as const,
      source: source.sourceId,
      layout: { visibility: 'none' as const },
      paint: { 'raster-opacity': 0.82 },
    })),
    {
      id: 'ne-coastline-layer',
      type: 'line' as const,
      source: 'ne-coastline',
      paint: {
        'line-color': '#f4d27a',
        'line-width': 0.6,
        'line-opacity': 0.75,
      },
    },
  ];
  return {
    sources,
    layers: layers.filter((layer) => 'source' in layer && Object.prototype.hasOwnProperty.call(sources, layer.source)),
  };
}

const mapRender: { generation: number; loading: Promise<void> | null; mounted: boolean } = {
  generation: 0, loading: null, mounted: false,
};

export async function renderMap(manifest: Manifest, restoredPool?: PassEntry[] | null): Promise<void> {
  const container = document.getElementById('map');
  if (!container) return;

  const showSatellites = hasMapSatellites();
  syncSatellitePicker(showSatellites);

  const profileName = parseProfileFromURL(window.location.href);
  const ios = hostKind() === 'ios';
  const generation = ++mapRender.generation;
  let passes: PassEntry[];
  let track: Track | null = null;
  if (ios) {
    const pool = restoredPool !== undefined ? restoredPool : await fetchIosPasses(manifest, '', profileName);
    if (generation !== mapRender.generation) return;
    passes = selectIosPool(ingestPasses(pool ?? []), clock.now()).map;
    container.dataset.passPool = pool === null ? 'unavailable' : passes.length === 0 ? 'empty' : 'ready';
  } else {
    passes = await fetchArtifact<PassEntry[]>(manifest, 'passes', '', profileName);
    track = await fetchArtifact<Track>(manifest, 'track');
    if (generation !== mapRender.generation) return;
  }
  const tracked = showSatellites ? loadTrackedRecords(manifest) : null;
  setBasemapManifest(manifest);

  if (!core) {
    const dateIso = yesterdayIso();
    const vendor = createVendorMap({
      container,
      style: buildStyle(dateIso),
      camera: initialCamera(container.clientWidth || window.innerWidth),
    });
    core = createMapCore(vendor, clock);
    setCloudTileDate(dateIso);
    attachBasemap(core);
    mapRender.loading = vendor.whenLoaded();
  }
  if (mapRender.loading) {
    await mapRender.loading;
    mapRender.loading = null;
    if (generation !== mapRender.generation) return;
  }
  noteTargetCore(core);
  noteLaunchCore(core);
  noteFollowCore(core);
  setTargetPasses(passes);
  setLaunchPasses(passes);
  if (ios) {
    refreshTargetsSource();
    if (!core.hasLayer('targets-layer')) {
      core.ensureLayer(targetsLayer());
      bindTargetInteractions(core);
    }
    track = await fetchArtifact<Track>(manifest, 'track').catch(() => null);
    if (generation !== mapRender.generation) return;
  }
  const trackedRecords = await tracked;
  if (generation !== mapRender.generation) return;
  const isFirstInit = !mapRender.mounted;
  mapRender.mounted = true;
  core.setTrack(track);
  setScrubTrack(track);

  const legendPanel = document.getElementById('map-legend-panel');
  if (legendPanel) ensureImageryDateBadge(legendPanel, manifest);
  refreshGroundTrack(core);

  refreshMyTargetsSource();
  core.ensureLayer(myTargetsCasingLayer());
  core.ensureLayer(myTargetsLayer());
  if (!ios) refreshTargetsSource();
  if (!core.hasLayer('targets-layer')) {
    core.ensureLayer(targetsLayer());
    bindTargetInteractions(core);
  }

  refreshTerminatorGeometry(core);
  core.ensureLayer(GLOBAL_DIM_LAYER);
  core.ensureLayer(TERMINATOR_FILL_LAYER);
  core.ensureLayer(NIGHT_LIGHTS_LAYER);
  core.ensureLayer(TERMINATOR_LINE_LAYER);
  core.ensureLayer(SUBSOLAR_LAYER);

  refreshAscentTrajectorySource();
  syncLaunchHazards(core.clock.now());
  core.ensureLayer(launchHazardFillLayer());
  core.ensureLayer(launchHazardOutlineLayer());
  core.ensureLayer(ascentTrajectoryLayer());
  if (!core.hasLayer('ascent-pad-layer')) {
    core.ensureLayer(ascentPadLayer());
    bindAscentPad(core);
  }
  syncMapLaunchMode();
  bindLaunchStore();
  syncIssMarker(core);
  if (trackedRecords) {
    applyPublishedOrbits(trackedRecords);
  }

  if (isFirstInit) {
    clock.every(1000, (nowMs) => {
      syncLaunchHazards(nowMs);
      if (!core || !hasIssMarker() || !scrubTrack()) return;
      if (maybeSnapToLive(nowMs)) return;
      tickIssMarker(nowMs);
      if (currentBearingMode() === 'iss-up') applyBearing(false);
    });
    clock.every(30_000, () => {
      updateTimeStepLabels();
    });
  }
  updateTimeStepLabels();
  refreshLabels(core);
  bindTimeToggle();
  bindTimeSlider();
  bindBearingToggle();
  bindFollowToggle();
  if (isFirstInit) {
    for (const feature of FEATURES) {
      if (feature === satellites && !showSatellites) continue;
      feature.mount(core);
    }
  }
  bindProfileChangedListener();
  refreshBasemap();
  refreshTerminator(core);
  refreshNightLights(core);
  if (isFirstInit) applyInitialBearing();
}

export async function refreshMapForManifest(manifest: Manifest, pool?: PassEntry[] | null): Promise<void> {
  if (!core) return;
  await renderMap(manifest, pool);
}

export function _setCurrentTrackForTest(track: Track | null): void {
  setScrubTrack(track);
  core?.setTrack(track);
}

export function _resetMapStateForTest(): void {
  resetLaunchForTest();
  setMapLaunchMode(false);
  resetFollowMemoryForTest();
  clock.setViewTime({ kind: 'live' });
  resetScrubControlsForTest();
  setScrubTrack(null);
  core?.setTrack(null);
  resetBasemapForTest();
  resetLabelsForTest();
  resetNightLightsForTest();
  clearBearingPref();
  _resetScrubTierStateForTest();
}

export function _setFollowEnvForTest(
  vendor: { setCenter(center: [number, number]): void } | null,
  follow: boolean,
): MapCore | null {
  core = vendor ? createMapCore(vendor as unknown as VendorMap, clock) : null;
  noteTargetCore(core);
  noteLaunchCore(core);
  setFollowEnv(core, follow);
  return core;
}

export function resizeMap(): void {
  if (core) core.resize();
}

const HORIZON_INSET_MS = 1000;
const PLAN_INSET_MS = 1000;
const PLAN_TRACK_EVERY = 5;

type PublishedIss = { getContainer(): HTMLElement };

function publishedIss(): PublishedIss | null {
  const candidate = (window as unknown as { __opdIss?: PublishedIss }).__opdIss;
  if (!candidate || typeof candidate.getContainer !== 'function') return null;
  return candidate;
}

/** Earth-from-ISS preview. One `createIssRenderer` hook slot, so this stays unmounted while the ISS scene exists. */
export function mountHorizonInset(frame: HTMLElement, track: Track, nowMs: () => number): InsetHandle {
  const held = { track };
  let stopped = false;
  let painting = false;
  const renderer = createIssRenderer(frame, {
    onImagery() {},
    onContextLost() {},
  }, { labels: false });
  const paint = (): void => {
    if (stopped || painting) return;
    if (frame.clientWidth < 2 || frame.clientHeight < 2) return;
    const posed = sceneFrame(held.track, nowMs(), 'horizon');
    if (!posed.ok) return;
    painting = true;
    const widthPx = Math.round(frame.clientWidth);
    const heightPx = Math.round(frame.clientHeight);
    renderer.resize(widthPx, heightPx);
    void renderer.aim({
      pose: posed.pose,
      verticalFovDeg: sensorField().vertical,
      widthPx,
      heightPx,
      lightingUtcMs: nowMs(),
    }).finally(() => {
      painting = false;
    });
  };
  void renderer.ready().then(() => {
    if (!stopped) paint();
  });
  const timer = window.setInterval(paint, HORIZON_INSET_MS);
  return {
    setTrack(next) {
      held.track = next;
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timer);
      const owned = publishedIss()?.getContainer() === frame;
      renderer.destroy();
      delete frame.dataset.issPlaceLayers;
      frame.style.width = '';
      frame.style.height = '';
      if (owned) delete (window as unknown as { __opdIss?: PublishedIss }).__opdIss;
    },
  };
}

/** Mercator preview of the ISS position and the current ground track. */
export function mountPlanInset(frame: HTMLElement, track: Track, nowMs: () => number): InsetHandle {
  const held = { track };
  const inset = createTrackInset(frame, createIssMarkerElement());
  let stopped = false;
  let ticks = 0;
  const paint = (): void => {
    if (stopped || frame.clientWidth < 2 || frame.clientHeight < 2) return;
    ticks += 1;
    const position = markerPositionAt(held.track, 0, nowMs());
    const features = ticks === 1 || ticks % PLAN_TRACK_EVERY === 0
      ? groundTrackFeatures(held.track, false)
      : null;
    inset.show(features, position, new Date(nowMs()));
  };
  paint();
  const timer = window.setInterval(paint, PLAN_INSET_MS);
  return {
    setTrack(next) {
      held.track = next;
      ticks = 0;
      paint();
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timer);
      inset.destroy();
    },
  };
}
