import { issPositionWithAltSGP4 } from '../../../iss-sgp4';
import { liveIssPosition } from '../../../iss';
import { greatCircleBearingDeg } from '../../../pin-drop';
import type { MapCore } from '../../map-core/core';
import type { MapFeature } from '../../map-core/feature';
import { PREF_KEYS } from '../../map-core/prefs';

export type BearingMode = 'north' | 'iss-up';

const BEARING_NOOP_THRESHOLD_DEG = 0.5;
const BEARING_EASE_MS = 600;

type MarkerPosition = { lat: number; lon: number };

type Motion = { toward: number; pending: MarkerPosition | null };

type Runtime = {
  core: MapCore | null;
  mode: BearingMode;
  follow: boolean;
  motion: Motion | null;
  motionWatch: boolean;
  toggleBound: boolean;
  bearingBound: boolean;
  operatorAimed: boolean;
  commit: number;
  hasTrack: () => boolean;
  position: () => MarkerPosition | null;
};

function readStoredMode(): BearingMode {
  try {
    const stored = localStorage.getItem(PREF_KEYS.bearingMode);
    return stored === 'north' ? 'north' : 'iss-up';
  } catch {
    return 'iss-up';
  }
}

const state: Runtime = {
  core: null,
  mode: readStoredMode(),
  follow: true,
  motion: null,
  motionWatch: false,
  toggleBound: false,
  bearingBound: false,
  operatorAimed: false,
  commit: 0,
  hasTrack: () => false,
  position: () => null,
};

export function readBearingMode(): BearingMode {
  return readStoredMode();
}

export function currentBearingMode(): BearingMode {
  return state.mode;
}

export function isFollowing(): boolean {
  return state.follow;
}

export function noteFollowCore(core: MapCore | null): void {
  state.core = core;
}

export function bindFollowMarker(marker: { hasTrack(): boolean; position(): MarkerPosition | null }): void {
  state.hasTrack = marker.hasTrack;
  state.position = marker.position;
}

export function setFollowEnv(core: MapCore | null, follow: boolean): void {
  state.core = core;
  state.follow = follow;
}

function followMayMove(core: MapCore): boolean {
  return state.follow && !core.clock.isScrubbed() && !core.userGesture();
}

function northEaseHolds(core: MapCore, pos: MarkerPosition): boolean {
  if (state.mode !== 'north' || state.motion === null) return false;
  state.motion.pending = pos;
  const apart = bearingApart(core.bearing(), state.motion.toward) >= 0.01;
  if (!apart || core.moving() || core.userGesture()) return true;
  state.motion = null;
  return false;
}

/** Recenter on the live ISS while follow is on and the view is live.
 *  setCenter aborts a north ease, so that ease keeps the latest center
 *  and this applies it once the bearing has reached north. */
export function applyFollowISS(pos: MarkerPosition): void {
  const core = state.core;
  if (!core || !state.follow || core.clock.isScrubbed()) return;
  if (northEaseHolds(core, pos)) return;
  const center: [number, number] = [pos.lon, pos.lat];
  requestAnimationFrame(() => {
    const live = state.core;
    if (live !== core || !followMayMove(live)) return;
    if (northEaseHolds(live, pos)) return;
    live.setCenter(center);
    if (!state.follow || state.mode !== 'north' || !followMayMove(live)) return;
    live.setBearing(0);
  });
}

/** The follow handler is registered before the ease watch. It reads a pending
 *  center before that watch clears the record, and applies the center on a
 *  later frame. setCenter here would fire another moveend inside this one. */
function settleMotion(): void {
  const motion = state.motion;
  if (!motion?.pending) return;
  const core = state.core;
  if (!core || !state.follow || state.mode !== 'north') return;
  if (Math.abs(core.bearing()) >= 0.01) return;
  const center: [number, number] = [motion.pending.lon, motion.pending.lat];
  requestAnimationFrame(() => {
    const live = state.core;
    if (live !== core || state.motion || state.mode !== 'north' || !followMayMove(live)) return;
    live.setCenter(center);
  });
}

export function exitFollow(): void {
  if (!state.follow) return;
  state.follow = false;
  reflectFollowButton();
}

function reflectFollowButton(): void {
  const btn = document.getElementById('toggle-follow-iss');
  if (!btn) return;
  btn.classList.toggle('active', state.follow);
  btn.setAttribute('aria-pressed', state.follow ? 'true' : 'false');
  btn.title = state.follow
    ? 'Following ISS — click again or pan, zoom, or rotate to release'
    : 'Recenter on ISS — click again or pan to release';
}

export function computeIssHeading(nowMs: number): number | null {
  const core = state.core;
  const track = core?.view().track;
  if (!track) return null;
  const here = liveIssPosition(track, nowMs) ?? issPositionWithAltSGP4(track, nowMs);
  const ahead = liveIssPosition(track, nowMs + 30_000) ?? issPositionWithAltSGP4(track, nowMs + 30_000);
  if (!here || !ahead) return null;
  if (here.lat === ahead.lat && here.lon === ahead.lon) return null;
  return greatCircleBearingDeg(here.lat, here.lon, ahead.lat, ahead.lon);
}

function bearingApart(a: number, b: number): number {
  return Math.abs(((a - b + 540) % 360) - 180);
}

function nearBearing(a: number, b: number): boolean {
  return bearingApart(a, b) < BEARING_NOOP_THRESHOLD_DEG;
}

function watchMotion(core: MapCore): void {
  if (state.motionWatch) return;
  state.motionWatch = true;
  core.on('moveend', () => {
    state.motion = null;
  });
}

function releaseBearingCommit(): void {
  state.commit += 1;
}

function desiredBearing(core: MapCore): number | null {
  if (state.mode === 'north') return 0;
  return computeIssHeading(core.clock.viewMs());
}

/** Apply the bearing mode. A camera already on that bearing stays put, and an ease toward another bearing is replaced.
 *  The record is marked after easeTo, so the moveend from the ease just
 *  interrupted does not drop that mark. An ease that has already finished,
 *  including a duration-0 cancel, clears the record in this same turn.
 *  When the duration ends and no frame has arrived, setBearing writes the
 *  bearing. A user gesture keeps that write from running, including a
 *  right-drag that has not emitted dragstart. */
export function applyBearing(animate: boolean): void {
  const core = state.core;
  if (!core) return;
  watchMotion(core);
  const desired = desiredBearing(core);
  if (desired === null) return;
  if (state.motion !== null && nearBearing(state.motion.toward, desired)) return;
  const current = core.bearing();
  if (nearBearing(current, desired)) {
    if (state.motion !== null) {
      releaseBearingCommit();
      state.motion = null;
      core.easeTo({ bearing: desired, duration: 0 });
    } else if (state.mode === 'north' && !core.moving() && !core.userGesture() && bearingApart(current, desired) > 0) {
      core.setBearing(desired);
    }
    return;
  }
  if (animate) {
    releaseBearingCommit();
    const token = state.commit;
    core.easeTo({ bearing: desired, duration: BEARING_EASE_MS });
    state.motion = { toward: desired, pending: null };
    if (nearBearing(core.bearing(), desired)) {
      state.motion = null;
      return;
    }
    window.setTimeout(() => {
      if (token !== state.commit) return;
      const live = state.core;
      if (live !== core || state.motion === null || !nearBearing(state.motion.toward, desired)) return;
      if (live.userGesture()) return;
      state.motion = null;
      live.setBearing(desired);
    }, BEARING_EASE_MS);
    return;
  }
  releaseBearingCommit();
  state.motion = null;
  core.setBearing(desired);
}

export function applyInitialBearing(): void {
  if (state.operatorAimed) return;
  applyBearing(true);
}

export function bindFollowToggle(): void {
  if (state.toggleBound) return;
  const btn = document.getElementById('toggle-follow-iss');
  if (!btn) return;
  reflectFollowButton();
  btn.addEventListener('click', () => {
    if (state.follow) {
      state.follow = false;
      reflectFollowButton();
      return;
    }
    state.follow = true;
    reflectFollowButton();
    if (!state.hasTrack()) return;
    const pos = state.position();
    const core = state.core;
    if (pos && core) core.flyTo({ center: [pos.lon, pos.lat], duration: 800 });
  });
  const core = state.core;
  if (core) {
    core.on('dragstart', () => {
      releaseBearingCommit();
      exitFollow();
    });
    core.on('zoomstart', ({ byUser }) => {
      if (!byUser) return;
      releaseBearingCommit();
      exitFollow();
    });
    core.on('rotatestart', ({ byUser }) => {
      if (!byUser) return;
      releaseBearingCommit();
      state.operatorAimed = true;
      state.motion = null;
      exitFollow();
    });
    core.on('moveend', () => { settleMotion(); });
  }
  state.toggleBound = true;
}

export function bindBearingToggle(): void {
  if (state.bearingBound) return;
  const northBtn = document.getElementById('bearing-north');
  const issBtn = document.getElementById('bearing-iss');
  if (!northBtn || !issBtn) return;
  const reflectActive = (): void => {
    northBtn.classList.toggle('active', state.mode === 'north');
    issBtn.classList.toggle('active', state.mode === 'iss-up');
  };
  reflectActive();
  const setMode = (mode: BearingMode): void => {
    state.mode = mode;
    state.operatorAimed = true;
    try { localStorage.setItem(PREF_KEYS.bearingMode, mode); } catch {}
    reflectActive();
    applyBearing(true);
  };
  northBtn.addEventListener('click', () => { setMode('north'); });
  issBtn.addEventListener('click', () => { setMode('iss-up'); });
  state.bearingBound = true;
}

export function resetFollowMemoryForTest(): void {
  releaseBearingCommit();
  state.follow = false;
  state.mode = 'north';
  state.motion = null;
  state.motionWatch = false;
  state.operatorAimed = false;
}

export function clearBearingPref(): void {
  try { localStorage.removeItem(PREF_KEYS.bearingMode); } catch {}
}

export function resetFollowForTest(): void {
  resetFollowMemoryForTest();
  clearBearingPref();
}

export function _resetFollowStateForTest(): void {
  state.follow = false;
}

export const followIss: MapFeature = {
  id: 'follow-iss',
  mount(core) {
    state.core = core;
  },
};
