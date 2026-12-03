import { hostTileUrl, installedHost } from '../../../host/facade';
import { tileTemplate } from '../../../host/tiles';
import type { ForecastCloudsIndex, Manifest } from '../../../types';
import {
  GEO_IR_LAST_GOOD_EXPIRY_MS,
  GIBS_IR_SCAN_DEADLINE_MS,
  geoIRLayerEnabled,
  geoIRTileUrl,
  geoIRTimeForNow,
  gibsHoldExpired,
  pickGeoIRSat,
  resolveGibsGeoIRFrame,
  type GeoIRLastGood,
  type GeoIRSat,
} from '../../../tile-precache';
import type { Clock } from '../../map-core/clock';
import type { MapCore } from '../../map-core/core';
import type { MapFeature } from '../../map-core/feature';
import type { LayerId } from '../../map-core/catalog';
import { PREF_KEYS } from '../../map-core/prefs';
import { compactFrameKey, nearestForecastFrame } from './forecast';
import { basemapVisibility } from './visibility';

export { basemapVisibility } from './visibility';
export { compactFrameKey, nearestForecastFrame } from './forecast';

/** Forecast cloud frames stay off. A scrubbed view keeps the observed
 *  imagery and the "observed — not forecast" badge. The test override is
 *  the only switch that turns the machinery on. */
const FORECAST_CLOUDS_UI = false;

const BASEMAP_LAYERS = [
  'gibs-clouds-layer',
  'fcst-clouds-layer',
  'esri-imagery-layer',
  'carto-dark-layer',
] as const satisfies readonly LayerId[];

type Runtime = {
  core: MapCore | null;
  clock: Clock | null;
  cloudsVisible: boolean;
  cloudTileDate: string | null;
  irVisible: boolean;
  currentGeoIRSat: GeoIRSat | null;
  currentGeoIRTime: string | null;
  geoIrAnyLoaded: boolean;
  geoIrFeedDown: boolean;
  geoIrUnavailable: boolean;
  lastGoodByLayer: Record<string, GeoIRLastGood>;
  irResolveGeneration: number;
  gibsProbeInFlight: boolean;
  holdTimer: ReturnType<typeof setTimeout> | null;
  gibsScan: {
    layer: string;
    controller: AbortController;
    startedAtMs: number;
    timer: ReturnType<typeof setTimeout>;
  } | null;
  manifest: Manifest | null;
  fcstTilesFailed: boolean;
  fcstCurrentFrameKey: string | null;
  esriTilesFailed: boolean;
  forecastUiOverride: boolean | null;
  lastImageryBadgeArgs: { container: HTMLElement; manifest: Manifest } | null;
  deferTileSwap: boolean;
  cloudToggleBound: boolean;
  irToggleBound: boolean;
  irErrorLogged: boolean;
};

/** Clouds default on: a missing key is visible, and only `'0'` hides them. */
export function readCloudsVisible(): boolean {
  try {
    const stored = localStorage.getItem(PREF_KEYS.cloudsVisible);
    return stored === null ? true : stored === '1';
  } catch {
    return true;
  }
}

/** IR defaults off. Only the exact stored value `'1'` turns it on. */
export function readIrVisible(): boolean {
  try {
    return localStorage.getItem(PREF_KEYS.irVisible) === '1';
  } catch {
    return false;
  }
}

const state: Runtime = {
  core: null,
  clock: null,
  cloudsVisible: readCloudsVisible(),
  cloudTileDate: null,
  irVisible: readIrVisible(),
  currentGeoIRSat: null,
  currentGeoIRTime: null,
  geoIrAnyLoaded: false,
  geoIrFeedDown: false,
  geoIrUnavailable: false,
  lastGoodByLayer: {},
  irResolveGeneration: 0,
  gibsProbeInFlight: false,
  holdTimer: null,
  gibsScan: null,
  manifest: null,
  fcstTilesFailed: false,
  fcstCurrentFrameKey: null,
  esriTilesFailed: false,
  forecastUiOverride: null,
  lastImageryBadgeArgs: null,
  deferTileSwap: false,
  cloudToggleBound: false,
  irToggleBound: false,
  irErrorLogged: false,
};

function mapClock(): Clock {
  const clock = state.clock;
  if (!clock) throw new Error('bindBasemapClock before using the basemap');
  return clock;
}

/** The manifest `renderMap` just loaded. Frame selection reads it outside
 *  that function. */
export function setBasemapManifest(manifest: Manifest | null): void {
  state.manifest = manifest;
}

export function setCloudTileDate(date: string | null): void {
  state.cloudTileDate = date;
}

/** Hold forecast tile swaps while the slider thumb is down. The release
 *  clears this before the explicit frame refresh. */
export function setForecastSwapDeferred(deferred: boolean): void {
  state.deferTileSwap = deferred;
}

/** Test-only. Turns the dormant forecast machinery on, or back to the
 *  production flag when passed null. */
export function _setForecastCloudsUiForTest(on: boolean | null): void {
  state.forecastUiOverride = on;
}

/** Test-only. The real flag is set by the tile-error handler. */
export function _setFcstTilesFailedForTest(failed: boolean): void {
  state.fcstTilesFailed = failed;
}

/** Test-only. Matches the basemap fields `_resetMapStateForTest` used to
 *  clear. The in-memory IR flag and the Esri-failure flag survive, and the
 *  IR preference key is removed. */
export function resetBasemapForTest(): void {
  state.lastImageryBadgeArgs = null;
  state.manifest = null;
  state.fcstTilesFailed = false;
  state.fcstCurrentFrameKey = null;
  state.cloudsVisible = true;
  state.cloudTileDate = null;
  state.deferTileSwap = false;
  state.currentGeoIRSat = null;
  state.currentGeoIRTime = null;
  state.geoIrAnyLoaded = false;
  state.geoIrFeedDown = false;
  state.geoIrUnavailable = false;
  state.lastGoodByLayer = {};
  state.irResolveGeneration += 1;
  state.gibsProbeInFlight = false;
  if (state.holdTimer !== null) clearTimeout(state.holdTimer);
  state.holdTimer = null;
  stopGibsScan();
  try {
    localStorage.removeItem(PREF_KEYS.irVisible);
  } catch {}
}

function activeForecastIndex(manifest: Manifest | null | undefined): ForecastCloudsIndex | undefined {
  const enabled = state.forecastUiOverride ?? FORECAST_CLOUDS_UI;
  return enabled ? manifest?.forecast_clouds : undefined;
}

function frameForIndex(
  fc: ForecastCloudsIndex | undefined,
  nowMs: number,
): { iso: string; validMs: number } | null {
  if (!mapClock().isScrubbed() || state.fcstTilesFailed || !state.cloudsVisible) return null;
  if (!fc || !Array.isArray(fc.valid_times) || fc.valid_times.length === 0) return null;
  return nearestForecastFrame(fc.valid_times, mapClock().viewMs(nowMs), nowMs);
}

function forecastFrameForView(nowMs = mapClock().now()): { iso: string; validMs: number } | null {
  return frameForIndex(activeForecastIndex(state.manifest), nowMs);
}

function applyCloudsVisibility(): void {
  const core = state.core;
  if (!core) return;
  let forecastFrameActive = false;
  try {
    forecastFrameActive = core.hasLayer('fcst-clouds-layer') && forecastFrameForView() !== null;
  } catch {}
  const visibility = basemapVisibility({
    cloudsVisible: state.cloudsVisible,
    irVisible: state.irVisible,
    forecastFrameActive,
    esriTilesFailed: state.esriTilesFailed,
  });
  try {
    for (const layerId of BASEMAP_LAYERS) core.setVisibility(layerId, visibility[layerId]);
  } catch {}
}

/** Point the forecast raster at the frame for this view, then apply the
 *  basemap decision. A bad manifest path or a tile failure leaves the
 *  observed layer in charge. */
export function refreshForecastCloudLayer(): void {
  const core = state.core;
  if (!core) return;
  const frame = forecastFrameForView();
  const fc = activeForecastIndex(state.manifest);
  if (frame && fc) {
    const key = compactFrameKey(frame.iso);
    if (!/^clouds-fcst\/\d{8}T\d{6}Z$/.test(fc.prefix) || !/^\d{8}T\d{6}Z$/.test(key)) {
      applyCloudsVisibility();
      return;
    }
    if (!installedHost().layerEnabled('fcst-clouds')) return;
    const url = hostTileUrl(
      'fcst-clouds',
      tileTemplate('fcst-clouds')
        .replaceAll('{run}', fc.prefix.slice('clouds-fcst/'.length))
        .replaceAll('{frame}', key),
    );
    try {
      if (!core.hasSource('fcst-clouds')) {
        core.addRasterSource('fcst-clouds', {
          type: 'raster',
          tiles: [url],
          tileSize: 256,
          maxzoom: fc.max_zoom,
        });
        core.ensureLayer({
          id: 'fcst-clouds-layer',
          type: 'raster',
          source: 'fcst-clouds',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.55 },
        });
        state.fcstCurrentFrameKey = key;
      } else if (state.fcstCurrentFrameKey !== key) {
        if (state.deferTileSwap) {
          applyCloudsVisibility();
          return;
        }
        core.setRasterTiles('fcst-clouds', [url]);
        state.fcstCurrentFrameKey = key;
      }
    } catch {}
  }
  applyCloudsVisibility();
}

function reflectCloudsButton(): void {
  const btn = document.getElementById('toggle-clouds');
  if (!btn) return;
  btn.classList.toggle('active', state.cloudsVisible);
  btn.setAttribute('aria-pressed', state.cloudsVisible ? 'true' : 'false');
  btn.title = state.cloudsVisible
    ? 'Clouds shown (dark basemap) — click to hide clouds and show satellite imagery'
    : 'Clouds hidden (satellite imagery) — click to show clouds and dark basemap';
}

function reflectIrButton(): void {
  const btn = document.getElementById('toggle-ir');
  if (!btn) return;
  btn.classList.toggle('active', state.irVisible);
  btn.setAttribute('aria-pressed', state.irVisible ? 'true' : 'false');
  btn.title = state.irVisible
    ? 'Live IR cloud-tops shown (replaces daily clouds; misses low cloud) — click to hide'
    : 'Show live geostationary IR cloud-tops (~10 min, day + night; replaces the daily clouds layer)';
}

function bindCloudToggle(): void {
  if (state.cloudToggleBound) return;
  const btn = document.getElementById('toggle-clouds');
  if (!btn) return;
  reflectCloudsButton();
  btn.addEventListener('click', () => {
    state.cloudsVisible = !state.cloudsVisible;
    try {
      localStorage.setItem(PREF_KEYS.cloudsVisible, state.cloudsVisible ? '1' : '0');
    } catch {}
    reflectCloudsButton();
    if (state.cloudsVisible && state.irVisible) {
      state.irVisible = false;
      stopGibsScan();
      clearHoldTimer();
      try {
        localStorage.setItem(PREF_KEYS.irVisible, '0');
      } catch {}
      applyIrVisibility();
      reflectIrButton();
    }
    refreshForecastCloudLayer();
  });
  state.cloudToggleBound = true;
}

function clearHoldTimer(): void {
  if (state.holdTimer === null) return;
  clearTimeout(state.holdTimer);
  state.holdTimer = null;
}

function armHoldDeadline(layer: string, resolvedAtMs: number): void {
  clearHoldTimer();
  const delay = resolvedAtMs + GEO_IR_LAST_GOOD_EXPIRY_MS - mapClock().now() + 1;
  state.holdTimer = setTimeout(() => {
    state.holdTimer = null;
    dropExpiredHold(layer);
  }, Math.max(0, delay));
}

function dropExpiredHold(layer: string): void {
  const last = state.lastGoodByLayer[layer];
  if (!last || !gibsHoldExpired(last.resolvedAtMs, mapClock().now())) return;
  delete state.lastGoodByLayer[layer];
  if (state.currentGeoIRSat?.source !== 'gibs' || state.currentGeoIRSat.layer !== layer) return;
  state.currentGeoIRTime = null;
  state.geoIrUnavailable = true;
  state.geoIrFeedDown = false;
  applyIrVisibility();
  refreshImageryDateBadgeForView();
}

function gibsFramePastDeadline(): boolean {
  const sat = state.currentGeoIRSat;
  if (!sat || sat.source !== 'gibs' || state.currentGeoIRTime === null) return false;
  const last = state.lastGoodByLayer[sat.layer];
  return !last || gibsHoldExpired(last.resolvedAtMs, mapClock().now());
}

function stopGibsScan(): void {
  const scan = state.gibsScan;
  if (scan) {
    clearTimeout(scan.timer);
    scan.controller.abort();
  }
  state.gibsScan = null;
  state.gibsProbeInFlight = false;
}

function applyGibsScanFallback(layer: string): void {
  const core = state.core;
  const sat = state.currentGeoIRSat;
  if (!core || !sat || sat.source !== 'gibs' || sat.layer !== layer) return;
  const last = state.lastGoodByLayer[layer];
  const nowMs = mapClock().now();
  if (last && !gibsHoldExpired(last.resolvedAtMs, nowMs)) {
    const sameFrame = state.currentGeoIRTime === last.timeIso;
    state.currentGeoIRTime = last.timeIso;
    state.geoIrUnavailable = false;
    armHoldDeadline(layer, last.resolvedAtMs);
    if (!sameFrame) {
      state.geoIrAnyLoaded = false;
      state.geoIrFeedDown = false;
      try {
        if (geoIRLayerEnabled(sat)) core.setRasterTiles('geo-ir', [geoIRTileUrl(sat, last.timeIso)]);
      } catch {}
    }
  } else {
    state.currentGeoIRTime = null;
    state.geoIrUnavailable = true;
    state.geoIrFeedDown = false;
    clearHoldTimer();
  }
  applyIrVisibility();
  refreshImageryDateBadgeForView();
}

function releaseGibsScan(controller: AbortController): void {
  const scan = state.gibsScan;
  if (!scan || scan.controller !== controller) return;
  clearTimeout(scan.timer);
  scan.controller.abort();
  state.gibsScan = null;
  state.gibsProbeInFlight = false;
  if (state.irVisible && state.currentGeoIRSat?.layer === scan.layer) applyGibsScanFallback(scan.layer);
}

function startGibsScan(sat: GeoIRSat): void {
  if (state.gibsScan?.layer === sat.layer) return;
  stopGibsScan();
  const controller = new AbortController();
  const startedAtMs = mapClock().now();
  const timer = setTimeout(() => releaseGibsScan(controller), GIBS_IR_SCAN_DEADLINE_MS);
  state.gibsScan = { layer: sat.layer, controller, startedAtMs, timer };
  void resolveGibsFrame(sat, controller, startedAtMs);
}

function rearmDisplayedHold(): void {
  if (!state.irVisible) return;
  const sat = state.currentGeoIRSat;
  if (!sat || sat.source !== 'gibs' || state.currentGeoIRTime === null) return;
  const last = state.lastGoodByLayer[sat.layer];
  if (!last || last.timeIso !== state.currentGeoIRTime) return;
  if (gibsHoldExpired(last.resolvedAtMs, mapClock().now())) return;
  armHoldDeadline(sat.layer, last.resolvedAtMs);
}

function repickGeoIRForView(probeGibs: boolean): void {
  const core = state.core;
  if (!core || !state.irVisible) return;
  let lat: number;
  let lng: number;
  try {
    [lng, lat] = core.center();
  } catch {
    return;
  }
  const sat = pickGeoIRSat(lat, lng);
  const previousLayer = state.currentGeoIRSat?.layer ?? null;
  state.currentGeoIRSat = sat;
  if (!sat) {
    stopGibsScan();
    state.currentGeoIRTime = null;
    state.geoIrUnavailable = false;
    return;
  }
  if (sat.source !== 'gibs') {
    stopGibsScan();
    const time = geoIRTimeForNow(mapClock().now());
    const changed = previousLayer !== sat.layer || time !== state.currentGeoIRTime;
    state.geoIrUnavailable = false;
    if (changed) {
      state.currentGeoIRTime = time;
      state.geoIrAnyLoaded = false;
      state.geoIrFeedDown = false;
      try {
        if (geoIRLayerEnabled(sat)) core.setRasterTiles('geo-ir', [geoIRTileUrl(sat, time)]);
      } catch {}
    }
    return;
  }
  const layerChanged = previousLayer !== sat.layer;
  if (layerChanged) {
    state.geoIrAnyLoaded = false;
    state.geoIrFeedDown = false;
    state.geoIrUnavailable = false;
    const held = state.lastGoodByLayer[sat.layer];
    if (held && !gibsHoldExpired(held.resolvedAtMs, mapClock().now())) {
      state.currentGeoIRTime = held.timeIso;
      armHoldDeadline(sat.layer, held.resolvedAtMs);
      try {
        if (geoIRLayerEnabled(sat)) core.setRasterTiles('geo-ir', [geoIRTileUrl(sat, held.timeIso)]);
      } catch {}
    } else {
      state.currentGeoIRTime = null;
    }
  }
  const last = state.lastGoodByLayer[sat.layer];
  if (last && gibsHoldExpired(last.resolvedAtMs, mapClock().now())) {
    delete state.lastGoodByLayer[sat.layer];
    state.currentGeoIRTime = null;
    state.geoIrUnavailable = true;
    clearHoldTimer();
  }
  if (probeGibs || layerChanged) startGibsScan(sat);
}

async function resolveGibsFrame(sat: GeoIRSat, controller: AbortController, startedAtMs: number): Promise<void> {
  const core = state.core;
  if (!core || !geoIRLayerEnabled(sat)) return;
  const generation = state.irResolveGeneration + 1;
  state.irResolveGeneration = generation;
  state.gibsProbeInFlight = true;
  let resolution: Awaited<ReturnType<typeof resolveGibsGeoIRFrame>>;
  try {
    resolution = await resolveGibsGeoIRFrame(
      sat.layer,
      startedAtMs,
      state.lastGoodByLayer[sat.layer] ?? null,
      fetch,
      controller.signal,
    );
  } catch {
    if (state.gibsScan?.controller === controller) releaseGibsScan(controller);
    return;
  }
  const arrivedAt = mapClock().now();
  if (arrivedAt - startedAtMs >= GIBS_IR_SCAN_DEADLINE_MS) {
    releaseGibsScan(controller);
    return;
  }
  if (controller.signal.aborted || generation !== state.irResolveGeneration) return;
  if (gibsHoldExpired(startedAtMs, arrivedAt)) return;
  if (state.gibsScan?.controller === controller) {
    clearTimeout(state.gibsScan.timer);
    state.gibsScan = null;
  }
  state.gibsProbeInFlight = false;
  if (!state.irVisible || state.currentGeoIRSat?.layer !== sat.layer) return;
  const confirmed = resolution.status === 'live' && !gibsHoldExpired(Date.parse(resolution.timeIso), startedAtMs)
    ? { timeIso: resolution.timeIso, resolvedAtMs: startedAtMs }
    : resolution.status === 'held'
      && !gibsHoldExpired(resolution.lastGood.resolvedAtMs, startedAtMs)
      && !gibsHoldExpired(resolution.lastGood.resolvedAtMs, arrivedAt)
      ? resolution.lastGood
      : null;
  if (!confirmed) {
    delete state.lastGoodByLayer[sat.layer];
    state.currentGeoIRTime = null;
    state.geoIrUnavailable = true;
    state.geoIrFeedDown = false;
    clearHoldTimer();
    applyIrVisibility();
    refreshImageryDateBadgeForView();
    return;
  }
  state.lastGoodByLayer[sat.layer] = confirmed;
  armHoldDeadline(sat.layer, confirmed.resolvedAtMs);
  state.geoIrUnavailable = false;
  const changed = state.currentGeoIRTime !== confirmed.timeIso;
  state.currentGeoIRTime = confirmed.timeIso;
  if (changed) {
    state.geoIrAnyLoaded = false;
    state.geoIrFeedDown = false;
    try {
      if (geoIRLayerEnabled(sat)) core.setRasterTiles('geo-ir', [geoIRTileUrl(sat, confirmed.timeIso)]);
    } catch {}
  }
  applyIrVisibility();
  refreshImageryDateBadgeForView();
}

function applyIrVisibility(): void {
  const core = state.core;
  if (!core) return;
  const showRaster = state.irVisible
    && state.currentGeoIRSat !== null
    && state.currentGeoIRTime !== null
    && !state.geoIrUnavailable
    && !gibsFramePastDeadline();
  try {
    core.setVisibility('geo-ir-layer', showRaster ? 'visible' : 'none');
  } catch {}
}

function refreshIr(): void {
  repickGeoIRForView(true);
  applyIrVisibility();
  applyCloudsVisibility();
  refreshImageryDateBadgeForView();
  rearmDisplayedHold();
}

function armIrErrorHandler(): void {
  const core = state.core;
  if (!core) return;
  core.on('error', ({ sourceId }) => {
    if (sourceId !== 'geo-ir') return;
    if (state.irErrorLogged) return;
    state.irErrorLogged = true;
    console.warn('[map] some geo-IR tiles 404 (disk edge / unpublished frame); IR left on.');
  });
}

function bindIrToggle(): void {
  if (state.irToggleBound) return;
  const btn = document.getElementById('toggle-ir');
  if (!btn) return;
  armIrErrorHandler();
  reflectIrButton();
  mapClock().every(120_000, () => {
    if (!state.irVisible) return;
    repickGeoIRForView(true);
    applyIrVisibility();
    refreshImageryDateBadgeForView();
  });
  const core = state.core;
  if (core) {
    core.on('moveend', () => {
      if (!state.irVisible) return;
      repickGeoIRForView(false);
      applyIrVisibility();
      refreshImageryDateBadgeForView();
    });
    core.on('data', ({ sourceId, tileLoaded }) => {
      if (sourceId === 'geo-ir' && tileLoaded) {
        state.geoIrAnyLoaded = true;
        if (state.geoIrFeedDown) {
          state.geoIrFeedDown = false;
          refreshImageryDateBadgeForView();
        }
      }
    });
    core.on('idle', () => {
      const gibsActive = state.currentGeoIRSat?.source === 'gibs';
      const awaitingFrame = state.gibsProbeInFlight && state.currentGeoIRTime === null;
      if (gibsActive && (awaitingFrame || state.geoIrUnavailable)) return;
      if (state.irVisible && state.currentGeoIRSat && !state.geoIrAnyLoaded && !state.geoIrFeedDown) {
        state.geoIrFeedDown = true;
        refreshImageryDateBadgeForView();
      }
    });
  }
  btn.addEventListener('click', () => {
    if (state.irErrorLogged) state.irErrorLogged = false;
    state.irVisible = !state.irVisible;
    if (!state.irVisible) {
      stopGibsScan();
      clearHoldTimer();
    }
    try {
      localStorage.setItem(PREF_KEYS.irVisible, state.irVisible ? '1' : '0');
    } catch {}
    if (state.irVisible && state.cloudsVisible) {
      state.cloudsVisible = false;
      try {
        localStorage.setItem(PREF_KEYS.cloudsVisible, '0');
      } catch {}
      reflectCloudsButton();
    }
    reflectIrButton();
    refreshIr();
  });
  state.irToggleBound = true;
}

export function gibsIrLegendLine(label: string, frameIso: string, nowMs: number, scrubbed: boolean): string {
  const time = `frame ${frameIso.slice(11, 16)} UTC · ${formatImageryAge(Date.parse(frameIso), nowMs)}`;
  const scrub = scrubbed ? ' · LIVE now (not the scrubbed time)' : '';
  return `IR · ${label} · ${time}${scrub} · misses low cloud`;
}

/** Age of the shown cloud imagery. Never negative. */
export function formatImageryAge(compositeMs: number, nowMs: number): string {
  const ageMin = Math.max(0, Math.floor((nowMs - compositeMs) / 60_000));
  if (ageMin < 90) return `~${ageMin}m old`;
  if (ageMin < 24 * 60) return `~${Math.round(ageMin / 60)}h old`;
  const ageD = Math.round(ageMin / 1440);
  return `~${ageD} day${ageD === 1 ? '' : 's'} old`;
}

function lastValidTimeMs(fc: ForecastCloudsIndex): number {
  let max = Number.NEGATIVE_INFINITY;
  for (const iso of fc.valid_times) {
    const t = Date.parse(iso);
    if (!Number.isNaN(t) && t > max) max = t;
  }
  return max;
}

/** The imagery badge. Its wording follows the layer on screen: live IR,
 *  the daily composite, or the observed-not-forecast line while scrubbed. */
export function ensureImageryDateBadge(container: HTMLElement, manifest: Manifest): void {
  state.lastImageryBadgeArgs = { container, manifest };
  let badge = container.querySelector<HTMLElement>('.map-imagery-date');
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'map-imagery-date';
    container.appendChild(badge);
  }
  if (state.irVisible) {
    const sat = state.currentGeoIRSat;
    if (!sat) {
      badge.textContent = 'IR: no geostationary coverage here';
    } else if (state.geoIrUnavailable || state.geoIrFeedDown) {
      badge.textContent = `IR · ${sat.label} · feed unavailable`;
    } else if (sat.source === 'gibs' && state.currentGeoIRTime) {
      badge.textContent = gibsIrLegendLine(sat.label, state.currentGeoIRTime, mapClock().now(), mapClock().isScrubbed());
    } else if (sat.source === 'gibs' && state.gibsProbeInFlight) {
      badge.textContent = `IR · ${sat.label} · loading`;
    } else {
      const scrub = mapClock().isScrubbed() ? ' · LIVE now (not the scrubbed time)' : '';
      badge.textContent = `IR · ${sat.label} · latest · frame time unavailable${scrub} · misses low cloud`;
    }
    badge.hidden = false;
    return;
  }
  const date = state.cloudTileDate;
  const captureMs = date ? Date.parse(`${date}T12:00:00Z`) : NaN;
  if (Number.isNaN(captureMs) || new Date(captureMs).toISOString().slice(0, 10) !== date) {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  if (!mapClock().isScrubbed()) {
    badge.textContent = `Imagery: ${date} daily · ${formatImageryAge(captureMs, mapClock().now())}`;
  } else {
    const nowMs = mapClock().now();
    const fc = activeForecastIndex(manifest);
    const frame = frameForIndex(fc, nowMs);
    const eligible = !!fc && state.cloudsVisible && !state.fcstTilesFailed
      && Array.isArray(fc.valid_times) && fc.valid_times.length > 0;
    if (frame && fc) {
      const aheadH = Math.round((frame.validMs - nowMs) / 3_600_000);
      const runHH = fc.gfs_run.slice(11, 13);
      const horizon = aheadH < 1 ? 'now' : `+${aheadH}h`;
      badge.textContent = `Clouds: GFS forecast ${horizon} · coarse (${runHH}z)`;
    } else if (eligible && fc && lastValidTimeMs(fc) < mapClock().viewMs(nowMs)) {
      const endH = Math.max(0, Math.round((lastValidTimeMs(fc) - nowMs) / 3_600_000));
      badge.textContent = `Clouds: observed ${date} — forecast ends +${endH}h`;
    } else {
      badge.textContent = `Clouds: observed ${date} — not forecast`;
    }
  }
  badge.hidden = false;
}

function refreshImageryDateBadgeForView(): void {
  if (state.lastImageryBadgeArgs) {
    ensureImageryDateBadge(state.lastImageryBadgeArgs.container, state.lastImageryBadgeArgs.manifest);
  }
}

/** Forecast layer, IR satellite, IR visibility, and the imagery badge.
 *  Terminator, night lights, and labels stay with their own callers. */
export function refreshBasemap(): void {
  refreshForecastCloudLayer();
  repickGeoIRForView(true);
  applyIrVisibility();
  refreshImageryDateBadgeForView();
}

/** Tile-failure fallback for the forecast raster and Esri imagery. One-way
 *  for the session. Registered when the map is created, before the style
 *  finishes loading, so a first-paint failure is not missed. */
export function attachBasemap(core: MapCore): void {
  state.core = core;
  core.on('error', ({ sourceId }) => {
    if (sourceId === 'fcst-clouds' && !state.fcstTilesFailed) {
      state.fcstTilesFailed = true;
      console.warn('[map] forecast cloud tile load failed; observed layer for the rest of this session');
      applyCloudsVisibility();
      refreshImageryDateBadgeForView();
    }
    if (sourceId === 'esri-imagery' && !state.esriTilesFailed) {
      state.esriTilesFailed = true;
      console.warn('[map] Esri imagery tile load failed; falling back to Carto Dark basemap for the rest of this session');
      applyCloudsVisibility();
    }
  });
}

/** Share the composition root's clock. The forecast layer and the imagery
 *  badge refresh on every view-time change, including scrubs that never
 *  call `renderMap`. */
export function bindBasemapClock(clock: Clock): void {
  state.clock = clock;
  clock.onViewTime(() => {
    refreshForecastCloudLayer();
    refreshImageryDateBadgeForView();
  });
}

/** Clouds, IR, the Esri/Carto basemap, and the imagery badge. */
export const basemap: MapFeature = {
  id: 'basemap',
  mount(core) {
    state.core = core;
    bindCloudToggle();
    bindIrToggle();
  },
};
