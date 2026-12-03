import {
  GEO_IR_LAST_GOOD_EXPIRY_MS,
  GEO_IR_SOURCES,
  GIBS_IR_SCAN_DEADLINE_MS,
  geoIROwnedTileUrl,
  geoIRSourcesForTiles,
  geoIRVisibleOwnedTiles,
  gibsHoldExpired,
  resolveGibsGeoIRFrame,
  resolveRealEarthGeoIRFrame,
  subscribeGeoIRTileReports,
  type GeoIRLastGood,
  type GeoIROwnedTile,
  type GeoIRSource,
} from '../../../tile-precache';
import type { MapCore } from '../../map-core/core';
import type { RasterTileRef } from '../../map-core/vendor-map';

/** Age of the shown cloud imagery. Never negative. */
export function formatImageryAge(compositeMs: number, nowMs: number): string {
  const ageMin = Math.max(0, Math.floor((nowMs - compositeMs) / 60_000));
  if (ageMin < 90) return `~${ageMin}m old`;
  if (ageMin < 24 * 60) return `~${Math.round(ageMin / 60)}h old`;
  const ageD = Math.round(ageMin / 1440);
  return `~${ageD} day${ageD === 1 ? '' : 's'} old`;
}

export function gibsIrLegendLine(label: string, frameIso: string, nowMs: number, scrubbed: boolean): string {
  const time = `frame ${frameIso.slice(11, 16)} UTC · ${formatImageryAge(Date.parse(frameIso), nowMs)}`;
  const scrub = scrubbed ? ' · LIVE now (not the scrubbed time)' : '';
  return `IR · ${label} · ${time}${scrub} · misses low cloud`;
}

type IrRun = {
  frameIso: string | null;
  unavailable: boolean;
  feedDown: boolean;
  probeInFlight: boolean;
  tiles: Map<string, 'loaded' | 'error'>;
  generation: number;
  scan: {
    controller: AbortController;
    startedAtMs: number;
    timer: ReturnType<typeof setTimeout>;
  } | null;
  holdTimer: ReturnType<typeof setTimeout> | null;
};

type IrState = {
  core: MapCore | null;
  irVisible: boolean;
  nowMs: () => number;
  onChange: () => void;
  activeIds: GeoIRSource['id'][];
  lastGoodByLayer: Record<string, GeoIRLastGood>;
  byId: Record<GeoIRSource['id'], IrRun>;
  errorLogged: boolean;
  bound: boolean;
  visible: GeoIROwnedTile[];
};

function freshRun(): IrRun {
  return {
    frameIso: null,
    unavailable: false,
    feedDown: false,
    probeInFlight: false,
    tiles: new Map(),
    generation: 0,
    scan: null,
    holdTimer: null,
  };
}

function freshById(): Record<GeoIRSource['id'], IrRun> {
  return {
    'goes-west': freshRun(),
    'goes-east': freshRun(),
    'meteosat-0': freshRun(),
    'meteosat-iodc': freshRun(),
    himawari: freshRun(),
  };
}

const ir: IrState = {
  core: null,
  irVisible: false,
  nowMs: () => 0,
  onChange: () => undefined,
  activeIds: [],
  lastGoodByLayer: {},
  byId: freshById(),
  errorLogged: false,
  bound: false,
  visible: [],
};

function runOf(source: GeoIRSource): IrRun {
  return ir.byId[source.id];
}

function isActive(source: GeoIRSource): boolean {
  return ir.activeIds.includes(source.id);
}

function clearHoldTimer(source: GeoIRSource): void {
  const run = runOf(source);
  if (run.holdTimer === null) return;
  clearTimeout(run.holdTimer);
  run.holdTimer = null;
}

function stopScan(source: GeoIRSource): void {
  const run = runOf(source);
  if (!run.scan) {
    run.probeInFlight = false;
    return;
  }
  clearTimeout(run.scan.timer);
  run.scan.controller.abort();
  run.scan = null;
  run.probeInFlight = false;
  run.generation += 1;
}

function armHold(source: GeoIRSource, resolvedAtMs: number): void {
  clearHoldTimer(source);
  const delay = resolvedAtMs + GEO_IR_LAST_GOOD_EXPIRY_MS - ir.nowMs() + 1;
  runOf(source).holdTimer = setTimeout(() => {
    runOf(source).holdTimer = null;
    dropExpired(source);
  }, Math.max(0, delay));
}

function dropExpired(source: GeoIRSource): void {
  const last = ir.lastGoodByLayer[source.layer];
  if (!last || !gibsHoldExpired(last.resolvedAtMs, ir.nowMs())) return;
  delete ir.lastGoodByLayer[source.layer];
  if (!ir.irVisible || !isActive(source)) return;
  const run = runOf(source);
  run.frameIso = null;
  run.unavailable = true;
  run.feedDown = false;
  applyVisibility();
  ir.onChange();
}

function holdOf(source: GeoIRSource): GeoIRLastGood | null {
  const last = ir.lastGoodByLayer[source.layer];
  if (!last || gibsHoldExpired(last.resolvedAtMs, ir.nowMs())) return null;
  return last;
}

function setTiles(source: GeoIRSource, timeIso: string): void {
  const core = ir.core;
  if (!core) return;
  try {
    core.setRasterTiles(source.sourceId, [geoIROwnedTileUrl(source, timeIso)]);
  } catch {}
}

function showHeld(source: GeoIRSource, entered: boolean): void {
  const run = runOf(source);
  const last = ir.lastGoodByLayer[source.layer];
  const nowMs = ir.nowMs();
  if (last && gibsHoldExpired(last.resolvedAtMs, nowMs)) {
    delete ir.lastGoodByLayer[source.layer];
    run.frameIso = null;
    run.unavailable = true;
    clearHoldTimer(source);
    return;
  }
  const held = holdOf(source);
  if (!held) {
    if (entered) {
      run.unavailable = false;
      run.frameIso = null;
    }
    return;
  }
  if (run.frameIso !== held.timeIso) {
    run.frameIso = held.timeIso;
    run.unavailable = false;
    run.tiles.clear();
    run.feedDown = false;
    setTiles(source, held.timeIso);
  }
  armHold(source, held.resolvedAtMs);
}

function applyFallback(source: GeoIRSource): void {
  const run = runOf(source);
  const held = holdOf(source);
  if (held) {
    const same = run.frameIso === held.timeIso;
    run.frameIso = held.timeIso;
    run.unavailable = false;
    armHold(source, held.resolvedAtMs);
    if (!same) {
      run.tiles.clear();
      run.feedDown = false;
      setTiles(source, held.timeIso);
    }
    return;
  }
  run.frameIso = null;
  run.unavailable = true;
  run.feedDown = false;
  clearHoldTimer(source);
}

function releaseScan(source: GeoIRSource, controller: AbortController): void {
  const run = runOf(source);
  if (!run.scan || run.scan.controller !== controller) return;
  clearTimeout(run.scan.timer);
  run.scan.controller.abort();
  run.scan = null;
  run.probeInFlight = false;
  run.generation += 1;
  if (ir.irVisible && isActive(source)) applyFallback(source);
  applyVisibility();
  ir.onChange();
}

function startScan(source: GeoIRSource): void {
  const run = runOf(source);
  if (run.scan) return;
  const controller = new AbortController();
  const startedAtMs = ir.nowMs();
  const generation = run.generation + 1;
  run.generation = generation;
  const timer = setTimeout(() => releaseScan(source, controller), GIBS_IR_SCAN_DEADLINE_MS);
  run.scan = { controller, startedAtMs, timer };
  run.probeInFlight = true;
  void resolveFrame(source, controller, startedAtMs, generation);
}

async function resolveFrame(
  source: GeoIRSource,
  controller: AbortController,
  startedAtMs: number,
  generation: number,
): Promise<void> {
  const run = runOf(source);
  let resolution: Awaited<ReturnType<typeof resolveGibsGeoIRFrame>>;
  try {
    resolution = source.feed === 'realearth'
      ? await resolveRealEarthGeoIRFrame(
        source.layer,
        startedAtMs,
        ir.lastGoodByLayer[source.layer] ?? null,
        fetch,
        controller.signal,
      )
      : await resolveGibsGeoIRFrame(
        source.layer,
        startedAtMs,
        ir.lastGoodByLayer[source.layer] ?? null,
        fetch,
        controller.signal,
      );
  } catch {
    if (run.scan?.controller === controller) releaseScan(source, controller);
    return;
  }
  const arrivedAt = ir.nowMs();
  if (arrivedAt - startedAtMs >= GIBS_IR_SCAN_DEADLINE_MS) {
    releaseScan(source, controller);
    return;
  }
  if (controller.signal.aborted || generation !== run.generation) return;
  if (gibsHoldExpired(startedAtMs, arrivedAt)) return;
  if (run.scan?.controller === controller) {
    clearTimeout(run.scan.timer);
    run.scan = null;
  }
  run.probeInFlight = false;
  if (!ir.irVisible || !isActive(source)) return;
  const confirmed = resolution.status === 'live' && !gibsHoldExpired(Date.parse(resolution.timeIso), startedAtMs)
    ? { timeIso: resolution.timeIso, resolvedAtMs: startedAtMs }
    : resolution.status === 'held'
      && !gibsHoldExpired(resolution.lastGood.resolvedAtMs, startedAtMs)
      && !gibsHoldExpired(resolution.lastGood.resolvedAtMs, arrivedAt)
      ? resolution.lastGood
      : null;
  if (!confirmed) {
    const existing = ir.lastGoodByLayer[source.layer];
    if (existing && !gibsHoldExpired(existing.resolvedAtMs, arrivedAt)) {
      run.unavailable = false;
      run.frameIso = existing.timeIso;
      applyVisibility();
      ir.onChange();
      return;
    }
    delete ir.lastGoodByLayer[source.layer];
    run.frameIso = null;
    run.unavailable = true;
    run.feedDown = false;
    clearHoldTimer(source);
    applyVisibility();
    ir.onChange();
    return;
  }
  ir.lastGoodByLayer[source.layer] = confirmed;
  armHold(source, confirmed.resolvedAtMs);
  run.unavailable = false;
  const changed = run.frameIso !== confirmed.timeIso;
  run.frameIso = confirmed.timeIso;
  if (changed) {
    run.tiles.clear();
    run.feedDown = false;
    setTiles(source, confirmed.timeIso);
  }
  applyVisibility();
  ir.onChange();
}

function sourceShown(source: GeoIRSource): boolean {
  if (!ir.irVisible || !isActive(source)) return false;
  const run = runOf(source);
  if (run.unavailable || !run.frameIso) return false;
  const last = ir.lastGoodByLayer[source.layer];
  return !!last && last.timeIso === run.frameIso && !gibsHoldExpired(last.resolvedAtMs, ir.nowMs());
}

function applyVisibility(): void {
  const core = ir.core;
  if (!core) return;
  for (const source of GEO_IR_SOURCES) {
    try {
      core.setVisibility(source.layerId, sourceShown(source) ? 'visible' : 'none');
    } catch {}
  }
}

export function resetIrState(): void {
  for (const source of GEO_IR_SOURCES) {
    stopScan(source);
    clearHoldTimer(source);
  }
  ir.activeIds = [];
  ir.lastGoodByLayer = {};
  ir.byId = freshById();
  ir.errorLogged = false;
  ir.visible = [];
}

export function setIrHooks(hooks: { core: MapCore | null; nowMs: () => number; onChange: () => void }): void {
  ir.core = hooks.core;
  ir.nowMs = hooks.nowMs;
  ir.onChange = hooks.onChange;
}

export function syncIr(irVisible: boolean, probe: boolean): void {
  ir.irVisible = irVisible;
  const core = ir.core;
  const previous = new Set(ir.activeIds);
  if (!core || !irVisible) {
    ir.visible = [];
    ir.activeIds = [];
    for (const source of GEO_IR_SOURCES) {
      stopScan(source);
      clearHoldTimer(source);
    }
    applyVisibility();
    ir.onChange();
    return;
  }
  let view;
  try {
    view = core.bounds();
  } catch {
    return;
  }
  ir.visible = geoIRVisibleOwnedTiles(view, core.zoom());
  const active = geoIRSourcesForTiles(ir.visible);
  ir.activeIds = active.map((source) => source.id);
  const activeIds = new Set(ir.activeIds);
  for (const source of GEO_IR_SOURCES) {
    if (!activeIds.has(source.id)) {
      stopScan(source);
      clearHoldTimer(source);
      continue;
    }
    const entered = !previous.has(source.id);
    showHeld(source, entered);
    if ((probe || entered) && !runOf(source).scan) startScan(source);
    applyTileHealth(source);
  }
  applyVisibility();
  ir.onChange();
}

function tileKey(frame: string, tile: { z: number; x: number; y: number; wrap: number }): string {
  return `${frame}:${tile.z}:${tile.x}:${tile.y}:${tile.wrap}`;
}

function visibleOf(source: GeoIRSource): GeoIROwnedTile[] {
  return ir.visible.filter((tile) => tile.sourceId === source.id);
}

function visibleLoaded(source: GeoIRSource): boolean {
  const frame = runOf(source).frameIso;
  if (!frame) return false;
  return visibleOf(source).some((tile) => runOf(source).tiles.get(tileKey(frame, tile)) === 'loaded');
}

function applyTileHealth(source: GeoIRSource): boolean {
  const run = runOf(source);
  if (!run.frameIso) return false;
  let loaded = false;
  let failed = false;
  for (const tile of visibleOf(source)) {
    const outcome = run.tiles.get(tileKey(run.frameIso, tile));
    if (outcome === 'loaded') loaded = true;
    else if (outcome === 'error') failed = true;
  }
  const next = loaded ? false : failed;
  if (next === run.feedDown) return false;
  run.feedDown = next;
  return true;
}

function noteTile(
  sourceId: string | undefined,
  tile: RasterTileRef | undefined,
  frame: string | undefined,
  outcome: 'loaded' | 'error',
): void {
  if (!sourceId?.startsWith('geo-ir-') || !tile || !frame) return;
  const source = GEO_IR_SOURCES.find((item) => item.sourceId === sourceId);
  if (!source || !isActive(source)) return;
  const run = runOf(source);
  if (run.frameIso !== frame) return;
  const match = visibleOf(source).find((item) => (
    item.z === tile.z && item.x === tile.x && item.y === tile.y && item.wrap === tile.wrap
  ));
  if (!match) return;
  if (outcome === 'error' && !ir.errorLogged) {
    ir.errorLogged = true;
    console.warn('[map] some geo-IR tiles 404 (disk edge / unpublished frame); IR left on.');
  }
  run.tiles.set(tileKey(frame, match), outcome);
  if (applyTileHealth(source)) ir.onChange();
}

export function irLegendText(nowMs: number, scrubbed: boolean): string | null {
  if (!ir.irVisible) return null;
  if (ir.activeIds.length === 0) return 'IR: no geostationary coverage here';
  const lines: string[] = [];
  for (const source of GEO_IR_SOURCES) {
    if (!isActive(source)) continue;
    const run = runOf(source);
    if (run.unavailable || run.feedDown) {
      lines.push(`IR · ${source.label} · feed unavailable`);
      continue;
    }
    if (run.frameIso) {
      lines.push(gibsIrLegendLine(source.label, run.frameIso, nowMs, scrubbed));
      continue;
    }
    lines.push(`IR · ${source.label} · loading`);
  }
  return lines.join('\n');
}

export function bindIrMap(core: MapCore): void {
  ir.core = core;
  if (ir.bound) return;
  ir.bound = true;
  core.on('error', ({ sourceId, tile, frame }) => {
    noteTile(sourceId, tile, frame, 'error');
  });
  core.on('moveend', () => {
    if (!ir.irVisible) return;
    syncIr(true, false);
    ir.onChange();
  });
  core.on('data', ({ sourceId, tileLoaded, tile, frame }) => {
    if (!tileLoaded) return;
    noteTile(sourceId, tile, frame, 'loaded');
  });
  core.on('idle', () => {
    let changed = false;
    for (const source of GEO_IR_SOURCES) {
      if (!isActive(source)) continue;
      const run = runOf(source);
      const awaitingFrame = run.probeInFlight && run.frameIso === null;
      if (awaitingFrame || run.unavailable) continue;
      if (!visibleLoaded(source) && !run.feedDown) {
        run.feedDown = true;
        changed = true;
      }
    }
    if (changed) ir.onChange();
  });
  subscribeGeoIRTileReports((report) => {
    const source = GEO_IR_SOURCES.find((item) => item.id === report.sourceId);
    if (!source || !report.frame) return;
    const matches = ir.visible.filter((tile) => (
      tile.sourceId === source.id && tile.z === report.z && tile.x === report.x && tile.y === report.y
    ));
    if (matches.length === 0) return;
    const run = runOf(source);
    if (run.frameIso !== report.frame) return;
    for (const tile of matches) run.tiles.set(tileKey(report.frame, tile), report.ok ? 'loaded' : 'error');
    if (applyTileHealth(source)) ir.onChange();
  });
}

export function noteIrErrorReset(): void {
  ir.errorLogged = false;
}
