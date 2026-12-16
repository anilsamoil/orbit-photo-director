/**
 * SNAP (SNAP's Not an Astro Photographer) — frontend entry point.
 *
 * Loads manifest.json once, dereferences every artifact through it (so mixed-version
 * reads are impossible), renders the queue, wires up Shoot/Skip POST actions, and
 * refreshes every 60s. The map view is loaded lazily when the user toggles to it.
 */

import './host/install-browser';
import { bundledMapRecovery, devSourcePath } from './map-retry-mode';

export { bundledMapRecovery, devSourcePath };
import { hostRequest, installedHost } from './host/facade';
import { renderCards, type CardAction } from './card';
import { hostKind, ingestPasses, iosQueuePasses, presentStatus, selectIosPool, showLaunchRows } from './host/catalogue';
import { renderPassThumbnail } from './pass-thumbnail';
import { bindHelp, syncHelpButton } from './help';
import { bindMapChrome, syncMapChrome, updateShotlistBarHeight } from './map-chrome';
import { bindInsets, type InsetHost } from './insets/host';
import { bindLegendDisclosure } from './map-legend';
import { bindLiveReadout } from './live-readout';
import { bindTopbarPan } from './topbar-pan';
import { paintEqualDigits } from './digits';
import { formatCountdown, parseUtcIso } from './countdown';
import {
  ACCESS_REAUTH_PATH,
  getAccessRecoveryPath,
  bannerAuthExpired,
  bannerError,
  bannerFromManifest,
  bannerLoading,
  bannerOffline,
  bannerWithLaunchesOverlay,
  bannerWithTleOverlay,
} from './banner';
import { buildPayload, drainQueue, postCalib } from './calib';
import type { BannerState } from './banner';
import { liveIssNow } from './iss';
import { createPollScheduler, isOnline, type PollScheduler } from './network-status';
import { DEFAULT_DISTANCE_THRESHOLD_KM, filterPassesByDistance, filterRemovedCurated } from './pass-filter';
import { emptyQueueHint, EMPTY_HINT_THRESHOLD_MIN } from './empty-hint';
import { NetworkTransportError } from './network-probe';
import { buildIcs } from './ics';
import { shareOrDownloadIcs } from './calendar-share';
import { clearShotlist, isInShotlist, nextSequence, pruneExpired, shotlistCount, toggleShotlist } from './shotlist';
import { fetchKpData, initKpWidget, refreshAuroraVisibility, renderKpWidget } from './aurora';
import { betaNoticeText, scanBetaForecast } from './beta-angle';
import { initSunWidget } from './sun';
import { loadOrCreateProfileFromURL, loadProfile, removePersonalTarget, saveProfile, toggleCuratedRemoved, type Profile } from './profile';
import { EDIT_TARGET_EVENT, subscribeProfileChanged } from './profile-events';
import { getAccountProfile, getSignedInAccountProfile, invalidateRosterReadScope, resolveAccountProfile } from './profile-session';
import { bindLinkedRosterPageLifecycle, pollLinkedRosterTargets, setLinkedRosterTargetsOffline } from './profile-roster-targets';
import { isRosterProfile } from './crew-roster';
import { mountProfileMenu } from './profile-menu';
import { deleteProfileTarget, putRemovedCuratedIds } from './profile-api';
import { rememberPublishedIssTle } from './iss-tle';
import { markProfileTargetsChanged } from './profile-target-sync';
import { applicableIosPool, clearSnapshot, readIosPool, readSnapshot, saveIosPool, saveSnapshot, type IosPoolRecord, type Snapshot } from './snapshot';
import { getSortOrder, setSortOrder, sortPassesByOrder, type SortOrder } from './sort-pref';
import { applyTargetFilter, getQueueFilter, getTargetFilter, setQueueFilter, setTargetFilter, type TargetFilter } from './target-filter-pref';
import type { Manifest, PassEntry, Status, Track } from './types';
import { fetchCupolaWindows, fetchCuratedTargets, fetchIosPasses, fetchManifest, fetchStatus, fetchTop24h, fetchTop5, fetchTrack } from './manifest';
import { setupCupolaPane } from './cupola-pane';
import { gibsTrueColorUrl, precacheTilesForTargets, precacheWorldBaseTiles, publicPrefetchPasses, yesterdayIso } from './tile-precache';
import { fetchLog, fetchLogResult, mergeLogEntries, openRateModal, renderLog } from './log';
import type { MergedRow } from './log';
import { aggregateShootCounts, claimMapShotFetch, publishShotCounts } from './shot-counts';
import { launchCatalog, subscribeLaunchSlots } from './launch-catalog';
import { launchStore } from './launch-store';
import { isLaunchPass, legacyLaunchInHorizon, queueSlots, selectLaunches } from './launch-selectors';
import { renderLaunchCard, renderLaunchCoverage } from './launch-card';
import { renderTierCard } from './launch-tier-card';
import { collapseMapLaunchBrief, renderMapLaunchBrief } from './launch-map-brief';
import { getMapLaunchMode, launchCardBuried, setMapLaunchMode, subscribeMapLaunchMode } from './map-launch-mode';
import {
  MAP_IMPORT_URL_KEY,
  MAP_IMPORT_VIEW_KEY,
  assetPath,
  loadStylesheet,
  MAP_STYLESHEET_URL,
  mapModuleUrl,
  loadFreshMapModule,
  nextMapImportStep,
  noteMapImportSuccess,
  readChunkStatus,
  rememberedViewId,
  retryMapHref,
  stripMapImportParams,
  type MapImportAction,
} from './map-import';

const REFRESH_MS = 60_000;
const COUNTDOWN_TICK_MS = 1_000;

let currentManifest: Manifest | null = null;
let currentTop5: PassEntry[] = [];
let currentTop24h: PassEntry[] = [];
let currentIosPasses: PassEntry[] | null = null;
let lastPrefetchedVersion: string | null = null;
let currentTrack: Track | null = null;
// V3.0: status drives the launches-stale banner overlay (per ARCH-1, the
// `launches_last_successful_fetch` field on status.json is the source of
// truth for "is the launches feature degraded?").
let currentStatus: Status | null = null;
// True when the device is offline (LOS) — drives "you're offline" framing on
// the banner AND the empty-queue hint instead of blaming the generator. Set by
// doRefresh: navigator.onLine===false, a thrown fetch, or (the iOS case) a
// connectivity probe that fails when data is stale-from-SW-cache. See
// network-probe.ts for why navigator.onLine alone isn't enough.
let currentlyOffline = false;
// World-view basemap tiles (z0-3) are static, so precache them once per session
// rather than every manifest tick. Latches true after the first online refresh.
let worldBasePrecached = false;
// Re-entrancy guard. createPollScheduler explicitly does NOT serialize
// onPoll calls (see network-status.ts); visibility-resume can fire
// onPoll while a prior interval-driven refresh is still in flight.
// Returning the in-flight promise is cheaper than running two parallel
// fetch+JSON.parse+saveSnapshot pipelines.
let refreshInFlight: Promise<void> | null = null;
// Last-saved manifest version. saveSnapshot is idempotent for the same
// version (the only thing that changes between intra-tick polls is the
// counter on R2), so skipping unchanged writes drops ~350K localStorage
// writes over an 8-month mission to ~5K.
let lastSavedManifestVersion: string | null = null;
/** Footer is showing sign-in recovery. Status ticks must not clear it. */
let sessionBannerHeld = false;
let mapLoadErrorHeld = false;
let mapLoadGeneration = 0;
/** Last access probe threw, so a held sign-in banner is still the honest one. */
let accessProbeUnknown = false;

function recoveryHref(): string {
  try {
    return getAccessRecoveryPath(new URL(window.location.href).searchParams.get('u') ?? undefined);
  } catch {
    return getAccessRecoveryPath();
  }
}

function showSessionRecovery(text: string): void {
  mapLoadGeneration += 1;
  const el = document.getElementById('status-banner');
  if (!el) return;
  mapLoadErrorHeld = false;
  sessionBannerHeld = true;
  el.className = 'banner banner-red';
  el.onclick = null;
  el.style.cursor = '';
  const copy = document.createElement('p');
  copy.className = 'banner-copy';
  copy.textContent = text;
  const actions = document.createElement('div');
  actions.className = 'banner-actions';
  const signIn = document.createElement('a');
  signIn.className = 'banner-action';
  signIn.href = recoveryHref();
  signIn.textContent = 'Sign in';
  const reload = document.createElement('button');
  reload.className = 'banner-action';
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.addEventListener('click', () => {
    window.location.assign(recoveryHref());
  });
  actions.append(signIn, reload);
  el.replaceChildren(copy, actions);
}

function mapViewActive(): boolean {
  return document.getElementById('view')?.className === 'view-map';
}

function setBanner(state: BannerState): void {
  if (sessionBannerHeld) return;
  if (mapLoadErrorHeld && mapViewActive()) return;
  const el = document.getElementById('status-banner');
  if (!el) return;
  const nextClass = `banner banner-${state.level}`;
  const classChanged = el.className !== nextClass;
  const textChanged = el.textContent !== state.text;
  const cursorChanged = el.style.cursor !== '';
  if (classChanged) el.className = nextClass;
  if (textChanged) el.textContent = state.text;
  el.onclick = null;
  if (cursorChanged) el.style.cursor = '';
  if (classChanged || textChanged || cursorChanged) queueMicrotask(syncMapChrome);
}

/** Make the banner a one-tap escape to the Cloudflare Access login. */
function setAuthBanner(state: BannerState): void {
  mapLoadGeneration += 1;
  sessionBannerHeld = false;
  mapLoadErrorHeld = false;
  setBanner(state);
  const el = document.getElementById('status-banner');
  if (!el) return;
  sessionBannerHeld = true;
  el.style.cursor = 'pointer';
  el.onclick = () => {
    // Full navigation, not fetch: we WANT the browser to follow the 302 to the
    // Access login and render it. location.assign on a denylisted path is the
    // only route that escapes the precached shell.
    window.location.assign(getAccessRecoveryPath(getAccountProfile()?.name ?? getCurrentProfile()?.name));
  };
}

/** True when Cloudflare Access has logged us out.
 *
 *  Detected with redirect:'manual' — a 302 to the Access origin surfaces as an
 *  opaqueredirect response (type 'opaqueredirect', status 0) which is readable
 *  without CORS. A normal fetch would follow the redirect cross-origin and fail
 *  CORS instead, which is indistinguishable from a plain network error.
 *
 *  Probes a denylisted /api/ path so the service worker does not intercept it;
 *  probing /manifest.json would hit the NetworkFirst route and get answered from
 *  cache, which is the exact blindness this function exists to defeat.
 *
 *  Returns false on any error: a genuine LOS must NOT be misreported as a login
 *  problem, or the operator taps through to a login page that cannot load.
 */
async function isAccessSessionExpired(): Promise<boolean> {
  accessProbeUnknown = false;
  try {
    const r = await hostRequest(ACCESS_REAUTH_PATH, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'include',
    });
    return r.type === 'opaqueredirect';
  } catch {
    accessProbeUnknown = true;
    return false;
  }
}

/** Generator ticks hourly, so anything past ~2.5h means we are not receiving
 *  fresh manifests at all. Only then is the auth probe worth an extra request. */
const AUTH_PROBE_AGE_MINUTES = 150;

/** If the manifest looks frozen, find out whether it is an expired Access
 *  session (fixable in one tap) rather than a real comms gap. */
async function maybeFlagExpiredSession(generatedAtIso: string): Promise<boolean> {
  const ageMin = (Date.now() - parseUtcIso(generatedAtIso).getTime()) / 60000;
  if (ageMin < AUTH_PROBE_AGE_MINUTES) {
    sessionBannerHeld = false;
    return false;
  }
  if (await isAccessSessionExpired()) {
    invalidateRosterReadScope();
    setAuthBanner(bannerAuthExpired(ageMin));
    return true;
  }
  if (accessProbeUnknown && sessionBannerHeld) return true;
  sessionBannerHeld = false;
  return false;
}

function onRosterProfile(): boolean {
  return isRosterProfile(getAccountProfile()?.name ?? '');
}

/** Render or hide the topbar "N pending sync" badge based on the calib queue.
 *  The badge sits inside the Log tab button so the user sees the count
 *  regardless of which view they're on. */
function updatePendingSyncBadge(): void {
  const el = document.getElementById('pending-sync-badge');
  if (!el) return;
  const n = onRosterProfile() ? 0 : installedHost().outbox.count();
  if (n === 0) {
    el.hidden = true;
    el.textContent = '';
  } else {
    el.hidden = false;
    el.textContent = String(n);
    el.title = `${n} calibration ${n === 1 ? 'entry' : 'entries'} queued — will sync when online`;
  }
}

function isStaleManifest(manifest: Manifest, nowMs: number): boolean {
  const generated = Date.parse(manifest.generated_at);
  if (Number.isNaN(generated)) return true;
  const ageMin = (nowMs - generated) / 60000;
  return ageMin >= 60 || !manifest.freshness.ok;
}

function accountName(): string {
  const signedIn = hostKind() === 'ios' ? getSignedInAccountProfile()?.name : undefined;
  return signedIn ?? getAccountProfile()?.name ?? currentProfile?.name ?? '';
}

function poolRecord(manifest: Manifest, passes: PassEntry[] | null): IosPoolRecord {
  return {
    version: manifest.version,
    account: accountName(),
    profile: currentProfile?.name ?? accountName(),
    manifest,
    state: passes === null ? 'unavailable' : passes.length === 0 ? 'empty' : 'ready',
    passes: passes ?? undefined,
  };
}

function applyStoredPool(record: IosPoolRecord | null): void {
  if (!record) {
    currentIosPasses = null;
    return;
  }
  currentIosPasses = record.state === 'unavailable'
    ? null
    : record.state === 'empty'
      ? []
      : ingestPasses(record.passes ?? []);
}

async function prefetchVerified(manifest: Manifest, passes: PassEntry[], account: string, profile?: string): Promise<void> {
  if (lastPrefetchedVersion === manifest.version || !acceptsRefresh(manifest, account, profile)) return;
  const catalog = await fetchCuratedTargets(manifest).catch(() => []);
  if (!acceptsRefresh(manifest, account, profile)) return;
  const admitted = publicPrefetchPasses(selectIosPool(passes, Date.now()).queue, catalog);
  if (!admitted.length || currentManifest?.version !== manifest.version || !isOnline()) return;
  precacheTilesForTargets(admitted, gibsTrueColorUrl(yesterdayIso()));
  lastPrefetchedVersion = manifest.version;
}

function acceptsRefresh(manifest: Manifest, account: string, profile?: string): boolean {
  if (hostKind() !== 'ios') return true;
  if (accountName() !== account || currentProfile?.name !== profile) return false;
  const stored = readIosPool();
  if (stored?.account === account && (stored.profile ?? account) === (profile ?? account)
    && stored.version > manifest.version) return false;
  const ranked = readSnapshot();
  return !(ranked && (!ranked.ios_plan || ranked.ios_plan.account === account) && ranked.manifest.version > manifest.version)
    && !(currentManifest && currentManifest.version > manifest.version);
}

function acceptIosPool(manifest: Manifest, passes: PassEntry[] | null): void {
  if (currentManifest?.version !== manifest.version) {
    currentTrack = null;
    currentStatus = null;
    currentTop5 = [];
    currentTop24h = [];
  }
  currentManifest = manifest;
  currentIosPasses = passes;
  saveIosPool(poolRecord(manifest, passes));
  renderQueue();
  renderPendingMapPane();
  if (mapModule) {
    void mapModule.refreshMapForManifest(manifest, currentIosPasses).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[map] pool refresh failed', error);
    });
  }
}

async function refresh(): Promise<void> {
  const online = isOnline();
  if (online && !sessionBannerHeld) pollLinkedRosterTargets();
  if (showLaunchRows(hostKind())) void launchCatalog.refresh(online);
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = Promise.all([launchStore.refresh(online), doRefresh()]).then(() => {}).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doRefresh(): Promise<void> {
  // Skip the network round-trip entirely when the OS says we're offline —
  // saves a doomed fetch + the error banner flash on every poll while LOS.
  // (navigator.onLine===false is reliable; the unreliable case is iOS reporting
  // online in Airplane Mode, handled by the probe in the success path below.)
  if (!isOnline()) {
    currentlyOffline = true;
    renderOfflineBanner();
    renderQueue();
    // Map is the default landing tab, and its only other render call site sits
    // PAST the network fetch below. Without this, an offline cold boot paints
    // the Queue pane (which isn't visible) and leaves the Map pane blank for
    // the entire LOS, even though the manifest and track are already in
    // localStorage and MapLibre is precached. Recovery would be an
    // undiscoverable tap on the already-active Map tab.
    renderPendingMapPane();
    return;
  }
  try {
    const account = accountName();
    const profileName = currentProfile?.name;
    const manifest = await fetchManifest();
    if (!acceptsRefresh(manifest, account, profileName)) return;
    // Stage everything before mutating module state so a partial failure
    // (any artifact 404, JSON parse, etc.) leaves currentManifest/Top5/Track
    // pointing at the previous snapshot. This is the transactional refresh
    // discipline from the V2 plan: versioned URLs guarantee artifact
    // separation; an aborted refresh never produces a torn snapshot.
    // status.json is fetched alongside the others — V3 needs the
    // launches_last_successful_fetch field to drive the stale-launches
    // banner overlay. Older manifests without status in the artifacts map
    // would 404; we tolerate it (the launches overlay simply doesn't fire).
    //
    // v1.6.7.0+ slot 5: per-profile manifest variant selection. When the
    // operator is on `?u=jack` (or any non-default profile), fetch the
    // per-profile variant of passes/status/top5/top_24h if the manifest
    // declares one. Falls back to canonical when no variant exists.
    // Track is profile-agnostic (ISS orbit is universal) and stays
    // canonical-only.
    const loadPasses = (profile?: string) => fetchIosPasses(manifest, '', profile).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null as PassEntry[] | null }),
    );
    const iosTask = hostKind() === 'ios'
      ? loadPasses(profileName)
      : Promise.resolve({ ok: true as const, value: null as PassEntry[] | null });
    const canonicalTask = hostKind() === 'ios'
      ? (profileName ? loadPasses(undefined) : iosTask)
      : Promise.resolve({ ok: true as const, value: null as PassEntry[] | null });
    let top5: PassEntry[];
    let top24h: PassEntry[];
    let track: Track;
    let status: Status | null;
    try {
      const ranked = await Promise.all([
        fetchTop5(manifest, '', profileName),
        fetchTop24h(manifest, '', profileName),
        fetchTrack(manifest),
        // Promise.resolve() defends against synchronous undefined returns
        // (test mocks default to undefined; the real fetchStatus is async).
        // .catch() then handles the actual fetch-rejection case for older
        // manifests that don't have status.json in the artifacts map.
        Promise.resolve(fetchStatus(manifest, '', profileName)).catch(() => null),
      ]);
      top5 = ranked[0];
      top24h = ranked[1];
      track = ranked[2];
      status = ranked[3];
    } catch (error) {
      const ios = await iosTask;
      if (!acceptsRefresh(manifest, account, profileName)) return;
      if (hostKind() === 'ios') {
        acceptIosPool(manifest, ios.ok && ios.value !== null ? ingestPasses(ios.value) : null);
        const canonical = await canonicalTask;
        if (canonical.ok && canonical.value) {
          await prefetchVerified(manifest, ingestPasses(canonical.value), account, profileName);
        }
        return;
      }
      throw error;
    }
    const ios = await iosTask;
    // Disambiguate "stale data" → offline (LOS) vs genuine generator lag.
    // fetchManifest can SUCCEED while offline because the SW serves the last
    // manifest from cache, and iOS reports navigator.onLine===true in Airplane
    // Mode — so a successful fetch of STALE data does NOT prove we're online.
    // When the data is stale, probe the network (cache-busting) to tell which
    // it is. After a known outage, probe even with a recent manifest because
    // the service worker can still serve that manifest from cache.
    const ageMin = (Date.now() - Date.parse(manifest.generated_at)) / 60_000;
    const needsProbe = currentlyOffline || (Number.isFinite(ageMin) && ageMin >= EMPTY_HINT_THRESHOLD_MIN);
    const connected = !needsProbe || await installedHost().probe();
    currentlyOffline = !connected || !isOnline();

    if (!acceptsRefresh(manifest, account, profileName)) return;
    currentManifest = manifest;
    currentTop5 = ingestPasses(top5);
    currentTop24h = ingestPasses(top24h);
    if (hostKind() === 'ios') {
      if (!ios.ok || ios.value === null) currentIosPasses = null;
      else currentIosPasses = ingestPasses(ios.value);
    }
    currentTrack = track;
    rememberPublishedIssTle(track);
    updateIssNow(false);
    publishIssSnapshot();
    insetHost?.sync();
    currentStatus = presentStatus(status ?? null);
    renderPendingMapPane();

    // Persist atomically AFTER all artifacts loaded successfully — but ONLY
    // when the manifest version is STRICTLY NEWER than what's on disk AND we're
    // online. The !offline guard prevents a cache-served stale manifest from
    // resetting the snapshot's savedAt (which drives the LOS age) during LOS.
    // Two more protections in one check:
    // protections in one check:
    //   1. Skip identical-version writes (the poll fires every 60s; the
    //      generator only ticks every 60 min, so 59 of 60 polls return the
    //      same manifest — saves ~350K wasted localStorage writes / 8 mo).
    //   2. Block monotonicity regressions. A CDN edge serving a stale
    //      manifest, a multi-tab race, or a re-published version would
    //      otherwise overwrite a newer snapshot with older data — silent
    //      data corruption the user never sees. Versions are timestamped
    //      slugs (YYYYMMDDTHHMMSSZ), so lexicographic comparison works.
    const storedSnapshot = readSnapshot();
    const onDiskVersion = storedSnapshot?.manifest.version ?? null;
    const isNewer = manifest.version !== lastSavedManifestVersion
      && (onDiskVersion === null || manifest.version > onDiskVersion);
    const storedPool = hostKind() === 'ios' ? readIosPool() : null;
    const poolState = hostKind() !== 'ios'
      ? null
      : currentIosPasses === null
        ? 'unavailable'
        : currentIosPasses.length === 0
          ? 'empty'
          : 'ready';
    const poolChanged = poolState !== null && (
      storedPool?.state !== poolState
      || storedPool?.version !== manifest.version
      || storedPool?.account !== account
      || storedPool?.profile !== (profileName ?? account)
      || JSON.stringify(storedPool?.passes) !== JSON.stringify(currentIosPasses ?? undefined)
    );
    if (poolChanged && !currentlyOffline) {
      saveIosPool(poolRecord(manifest, poolState === 'unavailable' ? null : currentIosPasses));
    }
    if ((isNewer || poolChanged) && !currentlyOffline) {
      saveSnapshot({
        manifest,
        top5: ingestPasses(top5),
        top_24h: ingestPasses(top24h),
        ios_passes: poolState === 'unavailable' ? undefined : currentIosPasses ?? undefined,
        ios_plan: poolState ? { version: manifest.version, account, state: poolState } : undefined,
        track,
        // Status now fetched alongside the others (V3.0). Tolerates null
        // for older snapshots that predate this field.
        status: presentStatus(status),
        savedAt: Date.now(),
      });
      if (isNewer) lastSavedManifestVersion = manifest.version;
      // V4-P2 (Chris 2026-05-05): pre-cache basemap + cloud tiles for the
      // top-3 Queue targets at z6/z8/z10. Fire-and-forget; SW's CacheFirst
      // rules write to the tile caches automatically. Skipped when offline.
      // The website gate stays on a newer manifest. On iOS the canonical
      // plan is prefetched once, including the retry that first makes it usable.
      if (isNewer && hostKind() !== 'ios') {
        precacheTilesForTargets(ingestPasses(top5), gibsTrueColorUrl(yesterdayIso()));
      }
    }
    // Keep the Map tab's ground track + marker current as new manifests land.
    // doRefresh() polls every 60s but historically never re-rendered the map,
    // so the ground-track polyline froze at the manifest from when the tab was
    // opened while the live marker kept moving along it (Chris 2026-06-09).
    // Gated on isNewer so it re-renders once per generator tick, not every
    // poll; refreshMapForManifest itself no-ops until the map has been created
    // (first Map-tab visit), so this stays free for operators who never open
    // the Map tab.
    if ((isNewer || poolChanged) && mapModule) {
      void mapModule.refreshMapForManifest(manifest, hostKind() === 'ios' ? currentIosPasses : undefined).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('[map] manifest refresh failed', e);
      });
    }

    if (hostKind() === 'ios') {
      renderQueue();
      if (!currentlyOffline) {
        const canonical = await canonicalTask;
        if (canonical.ok && canonical.value) await prefetchVerified(manifest, ingestPasses(canonical.value), account, profileName);
      }
    }

    // World-view basemap (z0-3) precache — once per session, online only. The
    // per-target precache above only covers z6/8/10 around the top-3 targets;
    // without the world tiles the default z2 map view is a cache miss → black
    // map offline. Static tiles, so a single fire seeds the dedicated
    // opd-tiles-carto-base cache for the whole session.
    if (!currentlyOffline && !worldBasePrecached) {
      precacheWorldBaseTiles();
      worldBasePrecached = true;
    }

    // V4-P2 aurora indicator: fetch + render on EVERY refresh, not just
    // when the manifest version changes. Originally gated inside the
    // `if (isNewer)` block above on the same hourly-cadence reasoning as
    // tile precache; that was wrong for a live UI element.
    //
    // Bug it caused (anilsamoilenko, iPhone, 2026-05-17): on a return
    // visit within the same manifest hour, isNewer=false, fetchKpData
    // never fires, and the widget stays hidden in its HTML-default
    // `hidden` state. Operator sees no Kp number until the next manifest
    // tick, which can be up to an hour away.
    //
    // Precache stays gated (same tiles for same manifest version, no
    // need to re-fetch). Kp is different — it's a live indicator the
    // operator expects to see on every page load. Worker's edge cache
    // (5min TTL) bounds the upstream load to ~12 SWPC fetches/hour
    // regardless of how many refresh ticks happen client-side.
    void fetchKpData().then((kp) => {
      const widget = document.getElementById('kp-widget');
      if (widget) {
        renderKpWidget(kp, widget);
        // Aurora v1.1: append the honest "visible from the station?" note.
        // Internally rate-limited to one 9KB grid fetch per 10 min; the
        // assessment re-runs against the LIVE subpoint on every refresh.
        // Only meaningful when the Kp badge itself rendered (kp non-null).
        if (kp) {
          // INTENTIONALLY live even while time-scrubbed (4A live-domain
          // rule, same as the topbar): OVATION is a ~30min nowcast — it
          // cannot answer "+6h" questions, so the note always describes
          // NOW at the live subpoint. Do not "fix" this to follow
          // viewTimeMs; that would ship dishonest output.
          const pos = currentTrack ? liveIssNow(currentTrack, Date.now()) : null;
          refreshAuroraVisibility(pos, widget).catch(() => {
            // The aurora note is optional garnish — a failure here must
            // never take the Kp badge (or the poll loop) down with it.
          });
        }
      }
    });

    if (hostKind() !== 'ios') renderQueue();
    const accessWasExpired = sessionBannerHeld;
    if (currentlyOffline) {
      // Stale data + failed probe = LOS. Show the "LOS" framing (snapshot-age
      // based, via renderOfflineBanner) rather than blaming the generator.
      renderOfflineBanner();
    } else if (!(await maybeFlagExpiredSession(manifest.generated_at))) {
      if (!currentlyOffline && isOnline()) {
        setLinkedRosterTargetsOffline(false);
        if (accessWasExpired) pollLinkedRosterTargets();
      }
      // Not an expired Access session, so the ordinary staleness banner is
      // honest. When it IS expired, maybeFlagExpiredSession has already put the
      // tappable sign-in banner up and we must not overwrite it — a "STALE"
      // banner there is actively misleading, because it reads as a comms
      // problem the operator can only wait out, when in fact one tap fixes it.
      setBanner(bannerWithLaunchesOverlay(
        bannerWithTleOverlay(
          bannerFromManifest(manifest.generated_at, manifest.freshness.ok, Date.now()),
          track.tle_age_hours,
        ),
        launchesStaleHours(presentStatus(status), Date.now()),
      ));
    }
    updatePendingSyncBadge();
  } catch (e) {
    // Refresh failed — keep showing whatever the snapshot path rendered and
    // surface the failure in the banner. currentManifest/Top5/etc still hold
    // the last good state because we only mutated them after Promise.all
    // resolved. A snapshot-restored manifest counts as "has data" here, so
    // transient fetch errors get the offline banner rather than a red toast.
    if (currentManifest) {
      // A thrown fetch with data already on screen is the offline/LOS case.
      currentlyOffline = true;
      renderOfflineBanner();
      renderQueue();
      // Same reason as the !isOnline() early return above: a rejecting fetch
      // (lie-fi — Wi-Fi associated, downlink dead) must still paint the Map
      // landing tab from the snapshot instead of leaving it blank.
      renderPendingMapPane();
    } else {
      if (e instanceof NetworkTransportError) onOffline();
      setBanner(bannerError((e as Error).message));
    }
  }
}

function onOffline(): void {
  currentlyOffline = true;
  setLinkedRosterTargetsOffline(true);
}

/** Drop passes whose closest_approach has already happened. The generator
 *  publishes top5 as the next-90-min slice from the manifest's tick time;
 *  by the time the user looks 30-60 min later, several picks may already
 *  be in the past. Showing them as "Past" cards (Chris, 2026-05-10) is
 *  worse than honest empty state — the user wonders what they're meant
 *  to do with cards they can no longer shoot. */
function upcomingPasses(passes: PassEntry[], nowMs: number): PassEntry[] {
  return passes.filter((p) => Date.parse(p.closest_approach) > nowMs);
}

/** The threshold the queue and upcoming panes filter by. Read from the
 *  in-memory profile, which the 'profile-changed' subscriber below keeps
 *  current, so slider edits flow through without a reload. The map reads
 *  the same field straight from localStorage instead, which is why the two
 *  can disagree — see docs/agent/FOLLOWUPS.md. */
function queueDistanceThresholdKm(): number {
  return currentProfile?.distanceThresholdKm ?? DEFAULT_DISTANCE_THRESHOLD_KM;
}

/** Copy and visibility for an empty Queue. A hide rips the last card out
 *  of the DOM without a full render, so it paints this itself. */
function showQueueEmpty(empty: HTMLElement, now: number): void {
  // V4-P3 hint: when manifest is 90+ min old, empty Queue is caused
  // by generator lag (every pick has aged out of the 90-min window),
  // not orbital geometry. Surface a specific hint so the operator
  // knows to wait for the next tick rather than wondering whether
  // there are simply no passes coming.
  // 'mine' filter empties differently — it's a filter choice, not lag —
  // so name that cause instead of the generator-lag hint.
  const filter = getQueueFilter();
  if (filter === 'mine') {
    empty.textContent = 'None of your targets pass in the next 90 minutes. Switch to All to see shared targets.';
  } else if (filter === 'launches') {
    empty.textContent = 'No launches in the next 90 minutes.';
  } else {
    const hint = currentManifest ? emptyQueueHint(currentManifest, now, currentlyOffline) : null;
    empty.textContent = hint ?? 'No passes in the next 90 minutes.';
  }
  empty.hidden = false;
}

/** Render the Queue + Upcoming panes from current module state. Extracted so
 *  both the snapshot boot and a normal refresh share one render path. */
function renderQueue(): void {
  const cards = document.getElementById('cards');
  const empty = document.getElementById('empty');
  if (!cards || !empty) return;
  const now = Date.now();
  const stale = !currentManifest || isStaleManifest(currentManifest, now);
  const launches = launchStore.getState();
  for (const anchorId of ['cards', 'upcoming-cards', 'map']) {
    const anchor = document.getElementById(anchorId);
    if (!anchor) continue;
    let notice = document.getElementById(`${anchorId}-launch-coverage`);
    if (!notice) {
      notice = document.createElement('div');
      notice.id = `${anchorId}-launch-coverage`;
      if (anchorId === 'map') {
        notice.hidden = true;
        notice.addEventListener('toggle', resizeVisibleMap, true);
        const dock = document.querySelector('#map-pane > .map-control-dock');
        if (dock) dock.after(notice);
        else anchor.before(notice);
      } else anchor.before(notice);
    }
    if (anchorId === 'map') {
      const enabled = getMapLaunchMode();
      const hidden = !enabled || launchCardBuried(document.getElementById('map-inspector'));
      if (enabled && !hidden && notice.hidden) {
        notice.dataset.launchBriefOpen = '1';
        const primary = notice.querySelector<HTMLDetailsElement>('.map-launch-primary');
        if (primary) primary.open = true;
      }
      notice.hidden = hidden;
      renderMapLaunchBrief(notice, launches, now, showLaunchOnMap, isLaunchShownOnMap);
      resizeVisibleMap();
    }
    else renderLaunchCoverage(notice, launches, now, 'upcoming');
  }
  const queueFilter = getQueueFilter();
  const hidden = currentProfile?.removedCuratedIds ?? [];
  const iosQueue = hostKind() === 'ios' ? iosQueuePasses(currentIosPasses, now) : null;
  if (hostKind() === 'ios' && iosQueue === null) {
    cards.replaceChildren();
    empty.textContent = 'The complete pass list is unavailable.';
    empty.hidden = false;
    renderUpcoming(now, stale);
    return;
  }
  const pool = hostKind() === 'ios' ? iosQueue ?? [] : currentTop5;
  const ground = queueFilter === 'launches' ? [] : applyTargetFilter(
    filterPassesByDistance(
      upcomingPasses(filterRemovedCurated(pool.filter((p) => !isLaunchPass(p)), hidden), now),
      queueDistanceThresholdKm(),
    ),
    queueFilter === 'mine' ? 'mine' : 'all',
  );
  const slots = queueSlots(
    sortPassesByOrder(ground, getSortOrder()),
    queueFilter === 'mine' ? [] : selectLaunches(launches, now, 'queue'),
  );
  const visible = slots.ground;
  if (visible.length === 0 && slots.launches.length === 0) {
    cards.replaceChildren();
    showQueueEmpty(empty, now);
  } else {
    empty.hidden = true;
    // Operator preference governs display order. Generator emits
    // score-descending; we re-sort here without changing the SELECTION
    // (top-5-by-score within 90 min stays the pool of candidates).
    const sorted = sortPassesByOrder(visible, getSortOrder());
    renderCards(cards, sorted, now, stale, onCardAction, {
      renderThumbnail: thumbnailRenderer(),
    });
    cards.prepend(...slots.launches.map((selection) => renderLaunchCard(selection, launches, now, showLaunchOnMap)));
  }
  renderUpcoming(now, stale);
  // Keep the shot-list bar count fresh + prune passes that have aged out.
  updateShotlistBar();
}

/** Build a thumbnail-renderer that closes over the current track. Returns
 *  undefined when no track is available (suppresses the 🌍 button on the
 *  Queue until track.json has resolved). v2 — Component 1. */
function thumbnailRenderer(): ((p: PassEntry) => HTMLElement) | undefined {
  if (!currentTrack) return undefined;
  const t = currentTrack;
  return (p: PassEntry) => renderPassThumbnail(p, t, Date.now());
}

/** Boot the queue from localStorage before the first network round-trip
 *  resolves. Lets the page render the previous-known-good UI within a few
 *  ms of loading instead of staring at "Loading…" until manifest.json
 *  comes back (or worse, never comes back during LOS). Returns true if a
 *  snapshot was loaded, false if there was nothing to restore.
 *
 *  Caller is expected to wrap this in a try/catch + clearSnapshot — even
 *  with readSnapshot's shape validation, a snapshot whose nested fields
 *  fail (e.g. manifest.freshness.ok missing) would throw inside one of
 *  the consumers below and brick boot permanently. The init() try/catch
 *  is the recovery surface. */
function bootFromSnapshot(): boolean {
  const snap: Snapshot | null = readSnapshot();
  const account = accountName();
  const profile = currentProfile?.name ?? account;
  const pool = hostKind() === 'ios' ? applicableIosPool(snap?.manifest.version ?? '', account, profile) : null;
  if (pool?.manifest && (!snap || pool.version > snap.manifest.version)) {
    currentManifest = pool.manifest;
    currentTop5 = [];
    currentTop24h = [];
    currentTrack = null;
    currentStatus = null;
    applyStoredPool(pool);
    renderQueue();
    setBanner(bannerFromManifest(pool.manifest.generated_at, pool.manifest.freshness.ok, Date.now()));
    return true;
  }
  if (!snap) return false;
  currentManifest = snap.manifest;
  currentTop5 = ingestPasses(snap.top5);
  currentTop24h = ingestPasses(snap.top_24h);
  if (pool) applyStoredPool(pool);
  else if (hostKind() === 'ios' && !readIosPool() && snap.ios_plan && profile === account
    && snap.ios_plan.account === account && snap.ios_plan.version === snap.manifest.version) {
    currentIosPasses = snap.ios_plan.state === 'unavailable'
      ? null
      : snap.ios_plan.state === 'empty'
        ? []
        : snap.ios_passes ? ingestPasses(snap.ios_passes) : null;
  } else {
    currentIosPasses = null;
  }
  currentTrack = snap.track;
  rememberPublishedIssTle(snap.track);
  currentStatus = presentStatus(snap.status);
  // Init the version-skip cache from the loaded snapshot so the first
  // refresh doesn't write a redundant identical-version snapshot.
  lastSavedManifestVersion = snap.manifest.version;
  renderQueue();
  // The banner reflects the snapshot's manifest age, NOT current freshness —
  // refresh() will overwrite it the moment the network call resolves.
  setBanner(bannerWithLaunchesOverlay(
    bannerFromManifest(snap.manifest.generated_at, snap.manifest.freshness.ok, Date.now()),
    launchesStaleHours(snap.status, Date.now()),
  ));
  updateIssNow(false);
  return true;
}

/** Banner shown when the manifest fetch fails or navigator.onLine is false.
 *  The level escalates with snapshot age (green <1h → yellow <3h → orange
 *  <12h → red beyond) — the user is reading data from localStorage and
 *  the banner is the only signal of how stale it might be.
 *  When there's no snapshot AND no network, this still renders something
 *  useful instead of leaving the previous banner stuck. */
function renderOfflineBanner(): void {
  setLinkedRosterTargetsOffline(true);
  const snap = readSnapshot();
  if (!snap) {
    setBanner(bannerError('offline — no cached data'));
    return;
  }
  // Clamp to 0: a backward clock skew (NTP correction after a long
  // offline period) would otherwise yield a negative ageMin and render
  // "Offline · <1 min ago — last sync recent", which misleads the user
  // into thinking they just synced when they haven't. 0 means "treat as
  // freshest possible" which is wrong but at least conservative.
  const ageMin = Math.max(0, (Date.now() - snap.savedAt) / 60_000);
  setBanner(bannerWithLaunchesOverlay(
    bannerWithTleOverlay(
      bannerOffline(ageMin),
      snap.track.tle_age_hours,
    ),
    launchesStaleHours(snap.status, Date.now()),
  ));
}

/** Beta-blackout notice atop the Upcoming pane (Unit 2, D1=A). Slim line,
 *  present ONLY inside/approaching a window (rule 5: silence otherwise).
 *  Tap → Photography Almanac at the β entry. */
function renderBetaNotice(nowMs: number): void {
  const pane = document.getElementById('upcoming-pane');
  if (!pane) return;
  let line = pane.querySelector<HTMLButtonElement>('.beta-notice');
  let text: string | null = null;
  try {
    text = betaNoticeText(scanBetaForecast(currentTrack, nowMs), nowMs);
  } catch { text = null; /* notice is optional garnish */ }
  if (!text) {
    line?.remove();
    return;
  }
  if (!line) {
    line = document.createElement('button');
    line.type = 'button';
    line.className = 'beta-notice';
    line.addEventListener('click', () => {
      void import('./help').then(({ openHelpModal }) => openHelpModal('almanac-beta'));
    });
    const header = pane.querySelector('.pane-header');
    header?.insertAdjacentElement('afterend', line);
  }
  line.textContent = text;
}

function renderUpcoming(nowMs: number, stale: boolean): void {
  renderBetaNotice(nowMs);
  const cards = document.getElementById('upcoming-cards');
  const empty = document.getElementById('upcoming-empty');
  if (!cards || !empty) return;
  const filter = getTargetFilter();
  const hidden = currentProfile?.removedCuratedIds ?? [];
  if (hostKind() === 'ios' && currentIosPasses === null) {
    cards.replaceChildren();
    empty.textContent = 'The complete pass list is unavailable.';
    empty.hidden = false;
    return;
  }
  const upcomingPool = hostKind() === 'ios'
    ? selectIosPool(currentIosPasses ?? [], nowMs).upcoming
    : currentTop24h;
  const tiers = showLaunchRows(hostKind()) ? launchCatalog.read(nowMs) : null;
  if (tiers) {
    const launchCards = tiers.upcoming.map((launch) => renderTierCard(launch, showLaunchOnMap, isLaunchShownOnMap));
    const visible = applyTargetFilter(
      filterPassesByDistance(
        upcomingPasses(filterRemovedCurated(upcomingPool.filter((p) => !isLaunchPass(p)), hidden), nowMs),
        queueDistanceThresholdKm(),
      ),
      filter,
    );
    if (visible.length === 0 && launchCards.length === 0) {
      cards.replaceChildren();
      empty.textContent = filter === 'mine'
        ? 'None of your targets have an upcoming pass. Switch to All to see shared targets.'
        : 'No upcoming passes in the next 36 hours.';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    const sorted = sortPassesByOrder(visible, getSortOrder());
    renderCards(cards, sorted, nowMs, stale, onCardAction, {
      variant: 'forecast',
      renderThumbnail: thumbnailRenderer(),
    });
    cards.prepend(...launchCards);
    return;
  }
  const launches = launchStore.getState();
  const launchSelections = selectLaunches(launches, nowMs, 'upcoming');
  const visible = applyTargetFilter(
    filterPassesByDistance(
      upcomingPasses(filterRemovedCurated(upcomingPool.filter((p) => !isLaunchPass(p)), hidden), nowMs),
      queueDistanceThresholdKm(),
    ),
    filter,
  );
  // One global fallback mode. Legacy launches remain map-only and never
  // consume an immediate Queue slot or pass through personal filters.
  const legacy = hostKind() === 'ios' || launches.artifact ? [] : [...currentTop5, ...currentTop24h]
    .filter((p, index, all) => p.launch && all.findIndex((other) => other.launch?.name === p.launch?.name && other.launch?.t0 === p.launch?.t0) === index)
    .filter((p) => legacyLaunchInHorizon(p, nowMs, 36 * 3600_000));
  if (visible.length === 0 && launchSelections.length === 0 && legacy.length === 0) {
    cards.replaceChildren();
    empty.textContent = filter === 'mine'
      ? 'None of your targets have an upcoming pass. Switch to All to see shared targets.'
      : 'No upcoming passes in the next 36 hours.';
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const sorted = sortPassesByOrder(visible, getSortOrder());
  renderCards(cards, [...legacy, ...sorted], nowMs, stale, onCardAction, {
    variant: 'forecast',
    renderThumbnail: thumbnailRenderer(),
  });
  cards.prepend(...launchSelections.map((selection) => renderLaunchCard(selection, launches, nowMs, showLaunchOnMap)));
}

let countdownTimer: number | null = null;
let pollScheduler: PollScheduler | null = null;

function stopPollScheduler(): void {
  pollScheduler?.stop();
  pollScheduler = null;
}

function stopCountdown(): void {
  if (countdownTimer === null) return;
  window.clearInterval(countdownTimer);
  countdownTimer = null;
}

function rerenderCountdowns(): void {
  updateIssNow();
  const now = Date.now();
  launchStore.tick(now);
  launchCatalog.tick(now);
  if (!currentManifest) return;
  // V2-P3 perf fix (TODOS.md, 2026-05-17). Fast path: just update the
  // countdown text node in each existing card, no DOM rebuild. The
  // slow path (renderQueue) only fires when a pass crosses the
  // past-boundary, the data-passTime attribute is missing, or any
  // other unexpected DOM state — full rebuild fixes empty-state copy
  // and the upcomingPasses filter in one go.
  //
  // Why: rerenderCountdowns runs at 1Hz, so the prior `renderQueue()`
  // every tick = 86,400 full DOM rebuilds/day × 8 months unattended
  // = ~21M wasted re-renders. Same correctness for the Queue + Upcoming
  // panes; the fast path preserves the score-breakdown panel state
  // (OPEN_BREAKDOWNS) which would otherwise need a separate restore.
  if (!tryUpdateCountdownsInPlace(now)) {
    renderQueue();
  }
  setBanner(bannerWithLaunchesOverlay(
    bannerWithTleOverlay(
      bannerFromManifest(currentManifest.generated_at, currentManifest.freshness.ok, now),
      currentTrack?.tle_age_hours,
    ),
    launchesStaleHours(currentStatus, now),
  ));
}

/** Walk both card containers, update each card's countdown text in
 *  place. Return false if any card has crossed the past-boundary
 *  (caller should renderQueue to re-run upcomingPasses + the empty-
 *  state messaging). Returns false on unexpected DOM state too —
 *  caller's fallback is the safe path. */
function tryUpdateCountdownsInPlace(now: number): boolean {
  for (const containerId of ['cards', 'upcoming-cards', 'cupola-cards']) {
    const container = document.getElementById(containerId);
    if (!container) continue;
    // Snapshot children — we don't remove anything in the fast path
    // but defensive against future code changes.
    for (const child of Array.from(container.children)) {
      const card = child as HTMLElement;
      if (card.dataset.launch) continue;
      const passTime = card.dataset.passTime;
      if (!passTime) return false;  // unexpected DOM shape; safe path
      const t = Date.parse(passTime);
      if (Number.isNaN(t)) return false;  // bad timestamp; safe path
      if (t <= now) return false;  // crossed past boundary; needs re-filter
      const countdownEl = card.querySelector('.card-countdown');
      if (countdownEl instanceof HTMLElement) {
        paintEqualDigits(countdownEl, formatCountdown(passTime, now));
      }
    }
  }
  return true;
}

/** How many hours since the generator's last successful LL2 fetch. Returns
 *  undefined when status / the field is absent (older snapshots, LL2 has
 *  never succeeded), which `bannerWithLaunchesOverlay` reads as "no overlay
 *  needed." Reads `launches_last_successful_fetch` per ARCH-1's status.json
 *  fold-in. */
function launchesStaleHours(status: Status | null, nowMs: number): number | undefined {
  if (!status || !status.launches_last_successful_fetch) return undefined;
  const t = Date.parse(status.launches_last_successful_fetch);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, (nowMs - t) / 3_600_000);
}

// ── Shot-list reminders (2026-06-07) ──────────────────────────────────────
// The operator toggles passes into a shot list; "Add to Calendar" exports a
// .ics whose alarms fire 5 min before + at closest approach (OS-native, app
// closed). All client-side — no backend, no SW change. See ics.ts/shotlist.ts.

let shotlistBarEl: HTMLElement | null = null;

/** Toggle a pass in/out of the shot list, update its remind button(s) in place
 *  (a pass can show in both Queue and Upcoming), and refresh the bar. In-place
 *  update avoids a full re-render that would collapse open thumbnails. */
function handleRemindToggle(p: PassEntry): void {
  const nowSelected = toggleShotlist(p);
  // If the write didn't persist (quota / private-mode Safari), the on-screen
  // toggle would lie. Detect the mismatch and tell the operator rather than
  // letting them think a reminder is queued when it isn't.
  if (isInShotlist(p) !== nowSelected) {
    showToast("Couldn't save your selection (private browsing?).", 'error');
  }
  for (const card of document.querySelectorAll<HTMLElement>('.card')) {
    if (card.dataset.targetId === p.target_id && card.dataset.passTime === p.closest_approach) {
      const btn = card.querySelector<HTMLButtonElement>('.btn-remind');
      if (btn) {
        btn.classList.toggle('on', nowSelected);
        btn.textContent = nowSelected ? '🔔 On' : '🔔 Remind';
        btn.setAttribute('aria-pressed', nowSelected ? 'true' : 'false');
      }
    }
  }
  updateShotlistBar();
}

function ensureShotlistBar(): HTMLElement {
  if (shotlistBarEl) return shotlistBarEl;
  const bar = document.createElement('div');
  bar.id = 'shotlist-bar';
  bar.hidden = true;
  const count = document.createElement('span');
  count.className = 'shotlist-count';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'btn shotlist-add';
  addBtn.textContent = 'Add to Calendar';
  addBtn.addEventListener('click', () => void exportShotlist());
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn shotlist-clear';
  clearBtn.textContent = 'Clear';
  clearBtn.setAttribute('aria-label', 'Clear the shot list');
  clearBtn.addEventListener('click', () => {
    clearShotlist();
    for (const btn of document.querySelectorAll<HTMLButtonElement>('.btn-remind.on')) {
      btn.classList.remove('on');
      btn.textContent = '🔔 Remind';
      btn.setAttribute('aria-pressed', 'false');
    }
    updateShotlistBar();
  });
  bar.append(count, addBtn, clearBtn);
  document.body.appendChild(bar);
  shotlistBarEl = bar;
  return bar;
}

/** Show "N passes selected · Add to Calendar" when the shot list is non-empty
 *  (after pruning past passes), hide it otherwise. */
function updateShotlistBar(): void {
  const bar = ensureShotlistBar();
  const n = shotlistCount(Date.now());
  if (n === 0) {
    bar.hidden = true;
    document.body.classList.remove('shotlist-bar-visible');
    updateShotlistBarHeight(bar);
    return;
  }
  const count = bar.querySelector('.shotlist-count');
  if (count) count.textContent = `🔔 ${n} selected`;
  bar.hidden = false;
  // Pads the scroll container so the sticky bar can't hide the last card.
  document.body.classList.add('shotlist-bar-visible');
  updateShotlistBarHeight(bar);
}

/** Build the .ics from the (pruned) shot list and hand it to the OS. Honest
 *  copy: shared/downloaded is NOT "reminded" — the alarms are only live once
 *  Calendar actually adds the events. */
// Synchronous: shareOrDownloadIcs opens a window, which iOS only allows inside
// the click gesture — so no await between the tap and the open.
function exportShotlist(): void {
  const nowMs = Date.now();
  const entries = pruneExpired(nowMs);
  updateShotlistBar();
  const ics = buildIcs(entries, nowMs, nextSequence(), location.origin);
  if (!ics) {
    showToast('Nothing to add — selected passes are already in the past.', 'error');
    return;
  }
  const result = shareOrDownloadIcs(ics, 'orbit-shots.ics');
  if (result === 'failed') {
    showToast("Couldn't open the calendar file — please try again.", 'error');
    return;
  }
  showToast(
    result === 'opened'
      ? 'Opening Calendar — tap Add. Reminders go live once Calendar adds them.'
      : 'Calendar file saved — open it and tap Add. Reminders go live once Calendar adds them.',
    'success',
  );
}

async function onCardAction(action: CardAction, p: PassEntry, value?: number): Promise<void> {
  // v3 — Hide path (Anil 2026-05-26). One-tap dismiss for curated cards.
  // We MUTATE the profile + save synchronously and rip the card from the
  // DOM immediately so the operator sees instant feedback rather than
  // waiting for the next manifest refresh (~1 min away). The same id list
  // is PUT to the profile. The generator drops those targets on its next run.
  if (action === 'hide') {
    await handleHideAction(p);
    return;
  }
  if (action === 'remind') {
    handleRemindToggle(p);
    return;
  }
  if (action === 'rate') {
    // One-tap rating from the card (2026-06-17). Mirrors the Log-tab rate
    // payload: a separate 'rate' calib event keyed by target+pass+rating, so
    // it stores alongside the Shoot without clobbering it (the Worker dedupes
    // by dedupe_key). Star value rides in `value`.
    const rating = value ?? 0;
    if (rating < 1) return;
    const ratePayload = {
      ...buildPayload('rate', p.target_id, p.closest_approach, p.score, p.target_name),
      rating,
      dedupe_key: `${p.target_id}|${p.closest_approach}|rate|${rating}`,
    };
    const rateResult = await postCalib(ratePayload);
    updatePendingSyncBadge();
    showToast(
      rateResult.ok ? `Rated ${rating}★`
        : onRosterProfile() ? `Rated ${rating}★ on this device only. Crew roster profiles do not sync.`
        : `Rating queued (${rating}★)`,
      rateResult.ok ? 'success' : 'warn',
    );
    return;
  }
  const payload = buildPayload(action, p.target_id, p.closest_approach, p.score, p.target_name);
  const result = await postCalib(payload);
  // postCalib may have queued the action (offline / token missing / 5xx);
  // refresh the badge regardless so the user sees the new count immediately.
  updatePendingSyncBadge();
  // Dim the card briefly as before — keep this for visual locality.
  // We iterate + dataset-compare instead of interpolating into a CSS
  // selector. A target_id containing '"' (personal-targets.csv is
  // user-controlled) would otherwise throw SyntaxError out of
  // querySelector and silently swallow the toast — the calibration
  // posted, but the user sees no confirmation and re-clicks.
  let card: HTMLElement | null = null;
  for (const el of document.querySelectorAll<HTMLElement>('.card')) {
    if (el.dataset.targetId === p.target_id && el.dataset.passTime === p.closest_approach) {
      card = el;
      break;
    }
  }
  if (card) {
    card.style.opacity = result.ok ? '0.5' : '0.7';
    setTimeout(() => { card.style.opacity = ''; }, 1500);
  }

  // Toast: explicit confirmation that the click actually did something.
  // The previous silent dim was easy to miss on first-use.
  const verb = action === 'shoot' ? 'Shoot' : 'Skip';
  if (result.ok) {
    showToast(`✓ ${verb} logged: ${p.target_name}`, 'success');
  } else if (result.reason === 'network') {
    showToast(`Offline — ${verb.toLowerCase()} queued for next visit`, 'warn');
  } else if (['server_401', 'server_403', 'sign_in_required'].includes(result.reason)) {
    if (onRosterProfile()) showToast(`${verb} saved on this device only. Crew roster profiles do not sync.`, 'warn');
    else showToast('Saved offline — sign in again to sync', 'error');
  } else if (result.reason?.startsWith('server_4')) {
    showToast(`Server rejected ${verb.toLowerCase()} (${result.reason})`, 'error');
  } else {
    showToast(`${verb} queued — server unreachable`, 'warn');
  }
}

/** v3 — Hide-from-card handler (Anil 2026-05-26). The card emits 'hide';
 *  we mutate the active profile, persist, and pull the card out of the
 *  DOM by data-targetId match. The Profile tab's slot 11
 *  'profile-changed' subscriber re-renders the queue too, so the
 *  operator's persisted change survives the next refresh.
 *
 *  v3.2 — Hide now applies to BOTH curated and personal cards with
 *  different semantics per type:
 *  - curated id → toggleCuratedRemoved (adds to removedCuratedIds;
 *    restorable via the Profile-tab Hidden-curated typeahead)
 *  - personal id (`personal:` prefix) → removePersonalTarget (deletes
 *    the target outright; restorable by re-adding via the Profile-tab
 *    CRUD form). This matches the per-row Delete already in the Profile
 *    tab — Hide-from-card is the queue-side shortcut to the same op.
 *
 *  Defensive no-ops:
 *  - no active profile (shouldn't happen — init() always creates one)
 *  - id already-removed (curated: renderQueue/renderUpcoming already
 *    drop removedCuratedIds, because the daemon still defaults that list
 *    to empty; personal: target already gone from additions) —
 *    we still remove the card from DOM so the operator's tap does
 *    something.
 */
async function handleHideAction(p: PassEntry): Promise<void> {
  // Cupola windows are ephemeral, on-demand cards — NOT profile targets. Hide
  // just removes the card from the panel; never persist a synthetic "cupola:"
  // id into removedCuratedIds (which the daemon multiplex filter would honor).
  if (p.target_id.startsWith('cupola:')) {
    document.querySelectorAll('#cupola-cards [data-target-id]').forEach((el) => {
      if ((el as HTMLElement).dataset.targetId === p.target_id) el.remove();
    });
    return;
  }
  const profile = currentProfile ? loadProfile(currentProfile.name) : null;
  if (!profile) {
    showToast(`Could not hide — profile unavailable`, 'error');
    return;
  }
  const isPersonal = p.target_id.startsWith('personal:');
  if (isPersonal && isRosterProfile(profile.name)) {
    showToast('Crew roster sites come with the app and stay on this profile.', 'warn');
    return;
  }
  const account = getAccountProfile();
  if (isPersonal && (p.target_id.split(':')[1] !== profile.name
    || account && (account.name !== profile.name || account.isVerified === false))) {
    showToast('Reconnect and reload to verify access to the selected profile before deleting a target.', 'error');
    return;
  }
  const removedIndex = profile.additions.findIndex((target) => target.id === p.target_id);
  const removed = profile.additions[removedIndex];
  let next: Profile = profile;
  if (isPersonal) {
    markProfileTargetsChanged(profile.name);
    // removePersonalTarget is idempotent — returns the profile unchanged
    // if the id isn't in additions, so we can call it unconditionally.
    next = removePersonalTarget(profile, p.target_id);
  } else if (!profile.removedCuratedIds.includes(p.target_id)) {
    const updatedAt = new Date().toISOString();
    next = { ...toggleCuratedRemoved(profile, p.target_id), removedCuratedUpdatedAt: updatedAt };
  }
  if (next !== profile) {
    try {
      saveProfile(next);
      currentProfile = next;
    } catch (e) {
      showToast(
        `Could not hide: ${e instanceof Error ? e.message : String(e)}`,
        'error',
      );
      return;
    }
  }
  // Remove the matching card(s) from BOTH containers — the same id can
  // appear in Queue + Upcoming. dataset comparison (not querySelector
  // interpolation) avoids the same quoting hazard onCardAction defends
  // against above.
  for (const el of document.querySelectorAll<HTMLElement>('.card')) {
    if (el.dataset.targetId === p.target_id) {
      el.remove();
    }
  }
  const queueHost = document.getElementById('cards');
  const queueEmpty = document.getElementById('empty');
  if (queueHost && queueEmpty && queueHost.childElementCount === 0) {
    showQueueEmpty(queueEmpty, Date.now());
  }
  if (isPersonal) {
    showToast(`Removing personal target "${p.target_name}"…`, 'warn');
    const result = await deleteProfileTarget(profile.name, p.target_id);
    if (!result.ok) {
      // Restore just this deletion. Other targets/settings may have changed
      // while the request was pending, and must survive the rollback.
      const latest = loadProfile(profile.name);
      let restoredLocally = !!removed && !!latest?.additions.some((target) => target.id === removed.id);
      if (latest && removed && !latest.additions.some((target) => target.id === removed.id)) {
        const additions = latest.additions.slice();
        additions.splice(Math.min(removedIndex, additions.length), 0, removed);
        const restored = { ...latest, additions };
        try {
          saveProfile(restored);
          restoredLocally = true;
          if (currentProfile?.name === profile.name) currentProfile = restored;
        } catch { /* report failure without overwriting other local data */ }
      }
      if (currentProfile?.name === profile.name) renderQueue();
      showToast(`Could not confirm deletion. ${restoredLocally
        ? 'Target restored on this device; retry when connected.'
        : 'Retry when connected.'}`, 'error');
      return;
    }
    // A second tab may have rehydrated the still-server target while DELETE
    // was pending. Reconcile only the now-confirmed deletion against latest
    // local data, never restore or replace unrelated targets/settings.
    markProfileTargetsChanged(profile.name);
    const latest = loadProfile(profile.name);
    if (latest) {
      const confirmed = removePersonalTarget(latest, p.target_id);
      if (confirmed !== latest) {
        try {
          saveProfile(confirmed);
          if (currentProfile?.name === profile.name) currentProfile = confirmed;
        } catch {
          showToast('Deleted on the server, but could not update this device’s saved copy. Reload and retry locally.', 'warn');
          return;
        }
        if (currentProfile?.name === profile.name) renderQueue();
      }
    }
    showToast(
      `Removed personal target "${p.target_name}" — re-add in Profile tab`,
      'success',
    );
  } else {
    showToast(
      `Hidden "${p.target_name}" — restore in Profile tab`,
      'success',
    );
    if (next.removedCuratedUpdatedAt && next.removedCuratedIds !== profile.removedCuratedIds
      && !isRosterProfile(profile.name)) {
      const synced = await putRemovedCuratedIds(
        profile.name,
        next.removedCuratedIds,
        next.removedCuratedUpdatedAt,
      );
      if (!synced.ok) {
        showToast('Saved on this device. Other devices update once the profile syncs.', 'warn');
      }
    }
  }
}

let toastFadeTimer: number | null = null;
let toastHideTimer: number | null = null;

/** Drops toast timers before the test window is torn down. */
export function _clearToastTimersForTests(): void {
  if (toastFadeTimer !== null) window.clearTimeout(toastFadeTimer);
  if (toastHideTimer !== null) window.clearTimeout(toastHideTimer);
  toastFadeTimer = null;
  toastHideTimer = null;
}

function showToast(text: string, kind: 'success' | 'warn' | 'error' = 'success'): void {
  const el = document.getElementById('toast');
  if (!el) return;
  // Cancel BOTH pending timers so a rapid re-show doesn't get yanked
  // into hidden=true by the previous toast's fade-out timer.
  if (toastFadeTimer !== null) window.clearTimeout(toastFadeTimer);
  if (toastHideTimer !== null) window.clearTimeout(toastHideTimer);
  el.className = `toast ${kind} show`;
  el.textContent = text;
  el.hidden = false;
  toastFadeTimer = window.setTimeout(() => {
    el.classList.remove('show');
    toastHideTimer = window.setTimeout(() => { el.hidden = true; }, 250);
  }, 2400);
}

function updateIssNow(follow = true): void {
  const el = document.getElementById('iss-now');
  if (!el || !currentTrack) return;
  const pos = liveIssNow(currentTrack, Date.now());
  if (!pos) {
    el.classList.add('ready');
    el.innerHTML = '<span class="iss-label">ISS</span><span class="iss-region">live track expired</span>';
    return;
  }
  const ns = pos.lat >= 0 ? 'N' : 'S';
  const ew = pos.lon >= 0 ? 'E' : 'W';
  const region = roughRegion(pos.lat, pos.lon);
  el.classList.add('ready');
  let html =
    `<span class="iss-label">ISS</span>` +
    `${Math.abs(pos.lat).toFixed(1)}°${ns}, ${Math.abs(pos.lon).toFixed(1)}°${ew}` +
    `<span class="iss-region">over ${region}</span>`;
  // v1.6.0.2: append compact sub-point readouts for any non-ISS selected
  // satellites. Each in its track color. Empty array when no extras are
  // selected → existing single-ISS layout is unchanged.
  if (mapModule?.getSatelliteTopbarReadouts) {
    for (const r of mapModule.getSatelliteTopbarReadouts()) {
      // r.label and r.text contain only ASCII / formatted numerics (no
      // user-controlled strings) — safe to interpolate. Color is from
      // the curated SatelliteMeta list.
      html += `<span class="sat-sep">|</span>`
        + `<span class="sat-readout" style="color:${r.color}">`
        + `<span class="sat-readout-label">${r.label}</span>${r.text}</span>`;
    }
  }
  el.innerHTML = html;
  // v1.5.2.0 — Chris feedback 2026-05-21. If the map's follow-ISS toggle is
  // on, recenter the map on this fresh sub-point. Only fires when the map
  // module has already been loaded (Map tab opened at least once) — we
  // reuse the existing lazy-loaded `mapModule` cache rather than triggering
  // a dynamic import per tick. Follow-ISS is a map-only feature, so if the
  // operator never opened the Map tab, this is a no-op (and shouldn't
  // force-download MapLibre).
  if (follow && mapModule?.applyFollowISS) mapModule.applyFollowISS(pos);
}

/** Coarse ocean / continent label for an ISS sub-point. Intentionally crude
 *  — the user wants "is it over land or water, roughly which one" not a
 *  precise reverse-geocode. Boundaries are rough lat/lon boxes; near coasts
 *  we may show the wrong one. Good enough for the topbar context. */
function roughRegion(lat: number, lon: number): string {
  // NaN comparisons are all false — without this guard, a NaN lat/lon
  // would fall through every branch and silently render "Pacific Ocean"
  // for a position that's actually unknown.
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 'unknown region';
  // Polar caps first
  if (lat > 66) return 'Arctic';
  if (lat < -60) return 'Antarctica';
  // Continents (rough lat/lon boxes; ocean fall-through below)
  if (lat > 12 && lat < 72 && lon > -170 && lon < -50) return 'North America';
  if (lat > -55 && lat < 12 && lon > -82 && lon < -34) return 'South America';
  if (lat > 35 && lat < 72 && lon > -10 && lon < 60) return 'Europe';
  if (lat > -35 && lat < 37 && lon > -18 && lon < 52) return 'Africa';
  if (lat > -10 && lat < 60 && lon > 25 && lon < 145) return 'Asia';
  if (lat > -45 && lat < -10 && lon > 110 && lon < 155) return 'Australia';
  // Oceans by hemisphere
  if (lon > -30 && lon < 25) return 'Atlantic Ocean';
  if (lon >= 25 && lon < 110) return 'Indian Ocean';
  return 'Pacific Ocean';
}

/** Wire the Time / Score sort toggle on Queue + Upcoming panes.
 *  Single preference applies to both. Click flips the persisted order,
 *  updates the visual active state on BOTH panes (so they stay in sync),
 *  and re-renders the cards via renderQueue() which routes through
 *  sortPassesByOrder. */
function bindSortToggles(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.sort-btn');
  if (buttons.length === 0) return;
  const syncActiveState = (order: SortOrder) => {
    buttons.forEach((b) => {
      b.classList.toggle('active', b.dataset.order === order);
    });
  };
  syncActiveState(getSortOrder());
  buttons.forEach((b) => {
    b.addEventListener('click', () => {
      const order = (b.dataset.order as SortOrder | undefined) ?? 'time';
      setSortOrder(order);
      syncActiveState(order);
      renderQueue();
    });
  });
}

/** Queue All / Mine / Launches is one choice. All and Mine stay the shared
 *  target preference. Queue Launches does not replace it. Map Launches is
 *  the separate map mode and starts off. */
function bindFilterToggles(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.filter-btn[data-filter]');
  const launchButton = document.getElementById('filter-launches-map');
  if (buttons.length === 0 && !launchButton) return;
  const syncActiveState = (filter: TargetFilter) => {
    const launches = getMapLaunchMode();
    const queueFilter = getQueueFilter();
    buttons.forEach((b) => {
      const onQueue = b.closest('#queue-pane') !== null;
      const active = onQueue
        ? b.dataset.filter === queueFilter
        : b.dataset.filter === filter && !(launches && b.closest('#map-pane'));
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    launchButton?.classList.toggle('active', launches);
    launchButton?.setAttribute('aria-pressed', String(launches));
    launchButton?.setAttribute('aria-expanded', String(launches));
    document.getElementById('map-pane')?.classList.toggle('launch-mode', launches);
  };
  syncActiveState(getTargetFilter());
  subscribeMapLaunchMode((enabled) => {
    if (!enabled) pendingLaunchFocus = null;
    syncActiveState(getTargetFilter());
    renderQueue();
  });
  launchButton?.addEventListener('click', () => setMapLaunchMode(!getMapLaunchMode()));
  buttons.forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.filter === 'launches') {
        setQueueFilter('launches');
        syncActiveState(getTargetFilter());
        renderQueue();
        return;
      }
      const filter = (b.dataset.filter as TargetFilter | undefined) ?? 'all';
      const queueLocked = getQueueFilter() === 'launches' && b.closest('#queue-pane') === null;
      if (queueLocked) setTargetFilter(filter);
      else setQueueFilter(filter);
      if (b.closest('#map-pane')) setMapLaunchMode(false);
      syncActiveState(getTargetFilter());
      renderQueue();
      // If the map is loaded, refresh its score-dots so toggling from the
      // Map tab's own All/Mine control updates the dots immediately (the
      // pref is global; the Queue/Upcoming toggles drive this too).
      if (mapModule) void mapModule.applyDistanceThreshold();
    });
  });
}

type IssPaneScene = {
  update(snapshot: { manifestVersion: string; generatedAtMs: number; track: Track }): void;
  dispose(): void;
};

let issTicket = 0;
let issScene: IssPaneScene | null = null;
let insetHost: InsetHost | null = null;

function releaseIssPane(): void {
  issTicket += 1;
  const scene = issScene;
  issScene = null;
  scene?.dispose();
  document.getElementById('iss-host')?.replaceChildren();
}

function publishIssSnapshot(): void {
  if (!issScene || !currentManifest || !currentTrack) return;
  const generatedAtMs = Date.parse(currentManifest.generated_at);
  issScene.update({
    manifestVersion: currentManifest.version,
    generatedAtMs: Number.isFinite(generatedAtMs) ? generatedAtMs : 0,
    track: currentTrack,
  });
}

function openIssPane(): void {
  if (issScene) {
    publishIssSnapshot();
    return;
  }
  const ticket = ++issTicket;
  void attachIssPane(ticket);
}

async function attachIssPane(ticket: number): Promise<void> {
  const host = document.getElementById('iss-host');
  if (!host) return;
  let mod: typeof import('./iss-view');
  try {
    mod = await import('./iss-view');
  } catch (error) {
    if (ticket !== issTicket || document.getElementById('view')?.className !== 'view-iss') return;
    showIssBootError(host);
    console.error('[iss] iss pane failed to load:', error);
    return;
  }
  if (ticket !== issTicket || document.getElementById('view')?.className !== 'view-iss' || issScene) return;
  host.replaceChildren();
  issScene = mod.mountIssScene(host, {
    nowMs: () => Date.now(),
    onMap: () => {
      document.getElementById('tab-map')?.click();
    },
  });
  publishIssSnapshot();
}

function showIssBootError(host: HTMLElement): void {
  host.replaceChildren();
  const note = document.createElement('p');
  note.dataset.issStatus = '';
  note.textContent = 'ISS view needs one online load';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.dataset.issRetry = '';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => openIssPane());
  const mapButton = document.createElement('button');
  mapButton.type = 'button';
  mapButton.dataset.issMap = '';
  mapButton.textContent = 'Map';
  mapButton.addEventListener('click', () => {
    document.getElementById('tab-map')?.click();
  });
  host.append(note, retry, mapButton);
}

function bindTabs(profileEnabled = true): void {
  const view = document.getElementById('view');
  const tabQueue = document.getElementById('tab-queue');
  const tabUpcoming = document.getElementById('tab-upcoming');
  const tabMap = document.getElementById('tab-map');
  const tabIss = document.getElementById('tab-iss');
  const tabProfile = document.getElementById('tab-profile');
  const tabLog = document.getElementById('tab-log');
  if (!view || !tabQueue || !tabUpcoming || !tabMap || !tabLog) return;

  // tabProfile may be missing in older integration-test DOM fixtures; we
  // still want the rest of the dispatcher to wire up cleanly.
  // tab-lookup was removed in v1.6.6.0 — photo lookup now lives INSIDE
  // the Profile pane. Operators reach it via tab-profile.
  const allTabs = [tabQueue, tabUpcoming, tabMap, tabIss, tabProfile, tabLog]
    .filter((t): t is HTMLElement => t !== null);
  const setActive = (className: string, activeTab: HTMLElement) => {
    mapLoadGeneration += 1;
    view.className = className;
    allTabs.forEach((t) => t.classList.toggle('active', t === activeTab));
    const scroller = activeTab.parentElement;
    if (scroller instanceof HTMLElement && scroller.classList.contains('tabs')) {
      const edge = activeTab.offsetLeft + activeTab.offsetWidth - scroller.clientWidth;
      if (activeTab.offsetLeft < scroller.scrollLeft) scroller.scrollLeft = activeTab.offsetLeft;
      else     if (edge > scroller.scrollLeft) scroller.scrollLeft = edge;
    }
    syncHelpButton();
    syncMapLoadError();
  };

  tabQueue.addEventListener('click', () => {
    insetHost?.releaseHorizon();
    insetHost?.releasePlan();
    releaseIssPane();
    setActive('view-queue', tabQueue);
  });
  tabUpcoming.addEventListener('click', () => {
    insetHost?.releaseHorizon();
    insetHost?.releasePlan();
    releaseIssPane();
    setActive('view-upcoming', tabUpcoming);
  });
  tabMap.addEventListener('click', () => {
    insetHost?.releasePlan();
    releaseIssPane();
    setActive('view-map', tabMap);
    loadMapPane().catch((err) => {
      // A failed lazy import (LOS mid-chunk-download) must not be a silent
      // black pane — log it; the next tab click retries the import.
      console.error('[map] map pane failed to load:', err);
    });
    // Hydrate shot counts so a target popup can answer "have I shot it yet"
    // WITHOUT waiting for a Profile-tab visit (the popup reads the shared
    // store; the Profile pane was previously the only thing that filled it).
    // Once per session per profile; offline / no-token → fetchLog returns []
    // → no badges, never an error.
    const pn = getCurrentProfile()?.name;
    if (pn && claimMapShotFetch(pn)) {
      void fetchLog('', 500, pn)
        .then((entries) => publishShotCounts(aggregateShootCounts(entries)))
        .catch(() => { /* leave the store empty — badges stay quiet */ });
    }
  });
  if (tabIss) {
    tabIss.addEventListener('click', () => {
      insetHost?.releaseHorizon();
      setActive('view-iss', tabIss);
      openIssPane();
    });
  }
  if (tabProfile) {
    if (tabProfile instanceof HTMLButtonElement) tabProfile.disabled = !profileEnabled;
    if (profileEnabled) tabProfile.removeAttribute('aria-disabled');
    else tabProfile.setAttribute('aria-disabled', 'true');
  }
  if (tabProfile && profileEnabled) {
    tabProfile.addEventListener('click', () => {
      insetHost?.releaseHorizon();
      insetHost?.releasePlan();
      releaseIssPane();
      setActive('view-profile', tabProfile);
      void loadProfilePane();
      // Photo lookup widget lives inside the Profile pane now. Bind on
      // first Profile-tab visit so the exifr import only fires once and
      // matches the lazy-load convention.
      loadLookupPane();
    });
  }
  tabLog.addEventListener('click', () => {
    insetHost?.releaseHorizon();
    insetHost?.releasePlan();
    releaseIssPane();
    setActive('view-log', tabLog);
    void loadLogPane();
  });

  // Map popup "Edit target" deep-link (Jack 2026-06-23). The map.ts popup
  // dispatches opd-edit-target with the personal-target id; switch to the
  // Profile tab, render the pane, then open the inline edit form. Setting the
  // edit flag is honored by buildPersonalRow even if it lands before the pane
  // finishes rendering, so the ordering is race-safe.
  if (profileEnabled) {
    window.addEventListener(EDIT_TARGET_EVENT, (e) => {
      const detail = (e as CustomEvent<{ targetId?: unknown }>).detail;
      const targetId = detail && typeof detail.targetId === 'string' ? detail.targetId : null;
      if (!targetId) return;
      const profileName = getCurrentProfile()?.name;
      if (!profileName) return;
      releaseIssPane();
      if (tabProfile) setActive('view-profile', tabProfile);
      void loadProfilePane().then(async () => {
        const crud = await import('./profile-crud');
        crud.openEditTargetForm(profileName, targetId);
      }).catch((err) => {
        // A flaky lazy import (LOS mid-chunk) must not leave the operator on a
        // blank Profile pane with no feedback (Codex review). Surface it; they
        // can tap Edit on the row manually once the chunk loads.
        console.error('[edit] deep-link failed to open the edit form:', err);
        const toast = document.getElementById('toast');
        if (toast) {
          toast.className = 'toast error show';
          toast.textContent = 'Could not open the edit form — open Profile › your target › Edit.';
          toast.hidden = false;
          window.setTimeout(() => { toast.classList.remove('show'); toast.hidden = true; }, 3500);
        }
      });
    });
  }
}

/** Lazy-load the Profile tab. Same pattern as loadMapPane / loadLogPane —
 *  the profile-ui module imports nothing heavy, but lazy-importing keeps
 *  it out of the initial boot bundle and matches the "tab modules
 *  initialize on first visit" convention. */
let profilePaneModule: typeof import('./profile-ui') | null = null;
async function loadProfilePane(): Promise<void> {
  if (!profilePaneModule) {
    profilePaneModule = await import('./profile-ui');
  }
  profilePaneModule.renderProfilePane();
}

let lookupPaneBound = false;
function loadLookupPane(): void {
  if (lookupPaneBound) return;
  const pane = document.getElementById('lookup-pane');
  if (!pane) return;
  // Lazy-import the photo-lookup module so the exifr dependency only
  // loads when the operator actually opens the Lookup tab.
  void import('./photo-lookup').then(({ renderLookupTab }) => {
    renderLookupTab(pane, () => currentTrack, async (result) => {
      // Switch to Map tab + drop the lookup pin. Lazy-import map.ts (same
      // pattern as loadMapPane) so the MapLibre bundle stays gated.
      const tabMap = document.getElementById('tab-map') as HTMLElement | null;
      if (tabMap) tabMap.click();
      const generation = mapLoadGeneration;
      const loaded = await ensureMapModule(generation);
      if (!loaded || !currentMapLoad(generation)) return;
      loaded.dropLookupPin?.(result);
    });
    lookupPaneBound = true;
  });
}

let logLoadSequence = 0;
async function loadedTargetNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const remember = (id: string, name: string | undefined) => {
    if (id && name) names.set(id, name);
  };
  let catalog: { id: string; name: string }[] = [];
  try {
    const { ensureCatalogLoaded } = await import('./profile-crud');
    catalog = await ensureCatalogLoaded();
  } catch {
    catalog = [];
  }
  for (const target of catalog) remember(target.id, target.name);
  for (const target of getCurrentProfile()?.additions ?? []) remember(target.id, target.name);
  for (const pass of [...currentTop24h, ...currentTop5]) remember(pass.target_id, pass.target_name);
  return names;
}

async function loadLogPane(): Promise<void> {
  const listEl = document.getElementById('log-list');
  const emptyEl = document.getElementById('log-empty');
  const statsEl = document.getElementById('log-stats');
  const noticeEl = document.getElementById('log-notice');
  if (!listEl || !emptyEl || !statsEl) return;
  // Pass the active profile name so the Log tab shows the current
  // astronaut's records — without this, the Worker's legacy-default
  // filter returns Anil's records to anyone with a token (e.g. Jack).
  const profileName = getAccountProfile()?.name ?? getCurrentProfile()?.name;
  const sequence = ++logLoadSequence;
  const result = await fetchLogResult('', 100, profileName);
  // Reopening Log can overlap an earlier request. An old auth failure must
  // never replace a newer successful read or another profile's state.
  if (sequence !== logLoadSequence
    || profileName !== (getAccountProfile()?.name ?? getCurrentProfile()?.name)) return;
  if (noticeEl) {
    noticeEl.replaceChildren();
    noticeEl.hidden = result.ok;
  }
  if (!result.ok) {
    listEl.replaceChildren();
    statsEl.replaceChildren();
    emptyEl.hidden = true;
    if (noticeEl) {
      if (result.reason === 'authentication') {
        noticeEl.textContent = 'Sign in to reload this profile. Your saved ratings have been kept. ';
        const retry = document.createElement('a');
        retry.href = getAccessRecoveryPath(profileName);
        retry.textContent = 'Sign in and reload';
        noticeEl.appendChild(retry);
      } else if (result.reason === 'offline' && onRosterProfile()) {
        noticeEl.textContent = 'Crew roster profiles keep ratings on this device and have no log.';
      } else {
        noticeEl.textContent = result.reason === 'offline'
          ? 'Could not connect to your log. Your saved ratings are kept; reconnect, then reopen Log.'
          : 'Could not load your log. Your saved ratings are kept; try reopening Log.';
      }
    }
    return;
  }
  const names = await loadedTargetNames();
  if (sequence !== logLoadSequence
    || profileName !== (getAccountProfile()?.name ?? getCurrentProfile()?.name)) return;
  const merged = mergeLogEntries(result.entries, names);
  renderLog(listEl, emptyEl, statsEl, merged, async (row: MergedRow) => {
    if (profileName !== (getAccountProfile()?.name ?? getCurrentProfile()?.name)) return;
    const ok = await openRateModal(row);
    if (ok) {
      await loadLogPane();
    }
  });
}

let mapModule: typeof import('./map') | null = null;

export function _setProfileForTests(profile: { name: string } | null): void {
  currentProfile = profile as Profile | null;
}

export function mountMapForTest(module: typeof import('./map')): void {
  mapModule = module;
}
/** Set when the operator opened the Map tab BEFORE the first manifest
 *  landed (slow uplink / LOS — exactly the station's network). doRefresh
 *  consumes it to render the pane the moment data arrives. Without this,
 *  loadMapPane's early return left a permanently black map until the
 *  operator happened to re-click the tab (found by the iPad QA loop,
 *  2026-06-11: reproduced on live in WebKit + Chromium, desktop + iPad). */
let mapPaneWaitingForManifest = false;
let pendingLaunchFocus: string | null = null;

function resizeVisibleMap(): void {
  if (mapModule && document.getElementById('view')?.className === 'view-map') {
    requestAnimationFrame(() => mapModule?.resizeMap());
  }
}

function showLaunchOnMap(eventId: string): void {
  const now = Date.now();
  const tiers = launchCatalog.read(now);
  const listed = tiers
    ? tiers.mapPins.some((pin) => pin.eventId === eventId)
    : selectLaunches(launchStore.getState(), now, 'map').some(({ item }) => item.event_id === eventId);
  if (!listed) return;
  if (mapModule?.clearLaunchOnMap(eventId)) {
    pendingLaunchFocus = null;
    const brief = document.getElementById('map-launch-coverage');
    if (brief) collapseMapLaunchBrief(brief);
    return;
  }
  setMapLaunchMode(true);
  pendingLaunchFocus = eventId;
  document.getElementById('tab-map')?.click();
  const brief = document.getElementById('map-launch-coverage');
  if (brief) collapseMapLaunchBrief(brief);
}

function isLaunchShownOnMap(eventId: string): boolean {
  return mapModule?.isLaunchShownOnMap(eventId) ?? false;
}

function currentMapLoad(generation: number): boolean {
  return generation === mapLoadGeneration && mapViewActive() && !sessionBannerHeld;
}

async function mapImportAction(error: unknown, generation: number): Promise<MapImportAction> {
  try {
    return await nextMapImportStep(error, sessionStorage, window.location.href, probeMapChunk, () => currentMapLoad(generation));
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
    return { action: 'show-error' };
  }
}

function assetScriptEntries(): PerformanceResourceTiming[] {
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  return entries.filter((entry) => /\/assets\/[^?#]+\.js(?:[?#]|$)/.test(entry.name));
}

const importMap = () => import('./map');

async function readMapModuleUrl(): Promise<string | null> {
  return mapModuleUrl(importMap.toString(), import.meta.url);
}

async function rememberFailedMapChunk(generation: number): Promise<void> {
  const script = await readMapModuleUrl();
  if (!currentMapLoad(generation) || !script) return;
  try {
    sessionStorage.setItem(MAP_IMPORT_URL_KEY, script);
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
  }
}

async function ensureMapLibreStyles(): Promise<void> {
  await loadStylesheet(MAP_STYLESHEET_URL);
}

export async function loadMapModule(): Promise<typeof import('./map')> {
  const nonce = new URL(window.location.href).searchParams.get('map-retry');
  if (!nonce) return importMap();
  const script = await readMapModuleUrl();
  if (!script || !bundledMapRecovery(import.meta.env.DEV, script)) {
    if (import.meta.env.DEV || (script != null && devSourcePath(script))) return importMap();
    throw new Error('map module identity is unavailable');
  }
  await ensureMapLibreStyles();
  return loadFreshMapModule<typeof import('./map')>(script, nonce, import.meta.url);
}

async function probeMapChunk(url: string | null): Promise<number | null> {
  const namedStatus = url ? await readChunkStatus(url) : undefined;
  if (namedStatus !== undefined && namedStatus !== 200) return namedStatus;
  const shell = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.src;
  const candidates = [
    ...assetScriptEntries().map((entry) => entry.name),
    ...[...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"][href]')].map((link) => link.href),
  ].filter((href) => {
    const target = new URL(href);
    return /\/assets\/[^?#]+\.js$/.test(target.pathname)
      && !target.searchParams.has('map-probe')
      && assetPath(href) !== assetPath(shell ?? import.meta.url);
  });
  if (!candidates.length) return namedStatus ?? null;
  // Failed preloads may be absent from Resource Timing. Their build-provided
  // link URLs still identify the failed dependency, not just the healthy entry.
  const statuses = await Promise.all([...new Set(candidates)].map((target) => readChunkStatus(target)));
  if (statuses.includes(404)) return 404;
  if (statuses.includes(null)) return null;
  return statuses.find((status) => status !== 200) ?? 200;
}

function rememberMapImportView(): void {
  const active = document.querySelector('.tabs .tab.active');
  const viewId = rememberedViewId(active?.id ?? null);
  if (!viewId) return;
  try {
    sessionStorage.setItem(MAP_IMPORT_VIEW_KEY, viewId);
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
  }
}

function restoreMapImportView(): void {
  let viewId: string | null = null;
  try {
    viewId = sessionStorage.getItem(MAP_IMPORT_VIEW_KEY);
    sessionStorage.removeItem(MAP_IMPORT_VIEW_KEY);
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
    return;
  }
  if (!rememberedViewId(viewId)) return;
  document.getElementById(viewId ?? '')?.click();
}

function clearMapImportUrlFlags(): void {
  const clean = stripMapImportParams(window.location.href);
  if (clean === window.location.href) return;
  window.history.replaceState({}, '', clean);
}

function restoreStatusBanner(): void {
  if (currentlyOffline) {
    renderOfflineBanner();
    return;
  }
  if (!currentManifest) return;
  setBanner(bannerWithLaunchesOverlay(
    bannerWithTleOverlay(
      bannerFromManifest(currentManifest.generated_at, currentManifest.freshness.ok, Date.now()),
      currentTrack?.tle_age_hours,
    ),
    launchesStaleHours(currentStatus, Date.now()),
  ));
}

function paintMapLoadError(): void {
  const el = document.getElementById('status-banner');
  if (!el) return;
  el.className = 'banner banner-red';
  el.onclick = null;
  el.style.cursor = '';
  const copy = document.createElement('p');
  copy.className = 'banner-copy';
  copy.textContent = "Map couldn't load";
  const actions = document.createElement('div');
  actions.className = 'banner-actions';
  const retry = document.createElement('button');
  retry.className = 'banner-action';
  retry.type = 'button';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => {
    const generation = ++mapLoadGeneration;
    if (!currentMapLoad(generation)) return;
    void rememberFailedMapChunk(generation)
      .catch((error: unknown) => {
        console.error('[map] map pane failed to load:', error);
      })
      .then(() => {
        if (!currentMapLoad(generation)) return;
        rememberMapImportView();
        window.location.replace(retryMapHref(window.location.href, String(Date.now())));
      })
      .catch((error: unknown) => {
        console.error('[map] map pane failed to load:', error);
      });
  });
  actions.append(retry);
  el.replaceChildren(copy, actions);
}

function syncMapLoadError(): void {
  if (!mapLoadErrorHeld || sessionBannerHeld) return;
  if (mapViewActive()) {
    paintMapLoadError();
    return;
  }
  restoreStatusBanner();
}

function showMapLoadError(): void {
  if (sessionBannerHeld) return;
  mapLoadErrorHeld = true;
  syncMapLoadError();
}

function dismissMapLoadError(): void {
  if (!mapLoadErrorHeld) return;
  mapLoadErrorHeld = false;
  restoreStatusBanner();
}

async function presentMapImportFailure(error: unknown, generation: number): Promise<void> {
  if (!currentMapLoad(generation)) return;
  try {
    await rememberFailedMapChunk(generation);
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
  }
  if (!currentMapLoad(generation)) return;
  const action = await mapImportAction(error, generation);
  if (!currentMapLoad(generation)) return;
  if (action.action === 'reload-once') {
    rememberMapImportView();
    window.location.replace(action.href);
    return;
  }
  showMapLoadError();
  console.error('[map] map pane failed to load:', error);
}

let mapModuleLoading: Promise<typeof import('./map')> | null = null;

async function ensureMapModule(generation: number): Promise<typeof import('./map') | null> {
  if (mapModule) return mapModule;
  const loading = mapModuleLoading ??= loadMapModule();
  try {
    const loaded = await loading;
    if (!currentMapLoad(generation)) return null;
    if (typeof loaded.renderMap !== 'function' || typeof loaded.resizeMap !== 'function') {
      throw new Error('map module API is unavailable');
    }
    return loaded;
  } catch (error) {
    if (!currentMapLoad(generation)) return null;
    await presentMapImportFailure(error, generation);
    return null;
  } finally {
    if (mapModuleLoading === loading) mapModuleLoading = null;
  }
}

async function loadMapPane(): Promise<void> {
  const generation = ++mapLoadGeneration;
  if (!currentMapLoad(generation)) return;
  if (!currentManifest) {
    mapPaneWaitingForManifest = true;
    return;
  }
  mapPaneWaitingForManifest = false;
  const loaded = await ensureMapModule(generation);
  if (!loaded || !currentManifest || !currentMapLoad(generation)) return;
  try {
    if (hostKind() === 'ios') mapModule = loaded;
    await loaded.renderMap(currentManifest, hostKind() === 'ios' ? currentIosPasses : undefined);
    if (!currentMapLoad(generation)) return;
  } catch (error) {
    if (!currentMapLoad(generation)) return;
    const live = document.querySelector('#map .maplibregl-canvas');
    mapModule = live ? loaded : null;
    showMapLoadError();
    console.error('[map] map pane failed to load:', error);
    return;
  }
  mapModule = loaded;
  try {
    noteMapImportSuccess(sessionStorage);
  } catch (storageError) {
    console.error('[map] map pane failed to load:', storageError);
  }
  clearMapImportUrlFlags();
  dismissMapLoadError();
  requestAnimationFrame(() => {
    if (!currentMapLoad(generation) || !mapModule) return;
    mapModule.resizeMap();
    if (pendingLaunchFocus) {
      const eventId = pendingLaunchFocus;
      pendingLaunchFocus = null;
      if (mapModule.focusLaunchOnMap(eventId)) {
        document.getElementById('map')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    }
  });
}

/** Render the Map pane that a pre-manifest tab click asked for. Called by
 *  doRefresh after currentManifest is set. Only renders while the Map view
 *  is still active — if the operator navigated away, the flag is cleared
 *  and the normal tab-click path takes over on their next visit. */
function renderPendingMapPane(): void {
  if (!mapPaneWaitingForManifest) return;
  if (document.getElementById('view')?.className !== 'view-map') {
    mapPaneWaitingForManifest = false;
    pendingLaunchFocus = null;
    return;
  }
  loadMapPane().catch((err) => {
    console.error('[map] deferred map pane render failed:', err);
  });
}

/** Selected profile for this page load. Resolved from the URL before any
 *  manifest fetch (per design rev 2, premise 4 — URL is authoritative).
 *  Slot 1 of design rev 2 ships this as foundation; Slot 5 wires
 *  per-profile manifest fetches that consume `currentProfile.name`.
 *
 *  Modules that need to read the active profile import this getter
 *  instead of re-parsing the URL on demand. Initialized in init() before
 *  any UI render so downstream callers can rely on a non-null value. */
let currentProfile: Profile | null = null;
export function getCurrentProfile(): Profile | null {
  return currentProfile;
}

/** Getter for the latest-fetched manifest. v3 — exposed so the
 *  Profile-tab typeahead (Component C, Anil 2026-05-26) can resolve the
 *  curated `targets.json` artifact through the same manifest the queue
 *  is reading from. Snapshot-restored manifests also flow through here,
 *  so the typeahead works offline / on cold boot. Returns null when no
 *  manifest has been loaded yet (first-launch + cold-cache); callers
 *  fall back to the paste-id flow in that case. */
export function getCurrentManifest(): Manifest | null {
  return currentManifest;
}

async function init(): Promise<void> {
  bindMapChrome();
  bindLegendDisclosure();
  bindTopbarPan(document.querySelector('.topbar'));
  bindTopbarPan(document.querySelector('.tabs'));
  bindLiveReadout();
  // Authenticate before loading any personal cache, target or rating queue.
  let sessionFailed = false;
  try {
    const account = await resolveAccountProfile();
    const url = new URL(window.location.href);
    // Recovery is deliberately network-only; return to the normal app URL so
    // this successfully verified tab can reload its saved shell while offline.
    if (url.pathname === '/api/app') url.pathname = '/';
    url.searchParams.set('u', account.name);
    window.history.replaceState({}, '', url.toString());
    currentProfile = loadOrCreateProfileFromURL(window.location.href);
  } catch (e) {
    sessionFailed = true;
    currentProfile = null;
    console.warn('[profile] account initialization failed:', e);
    const text = e instanceof Error ? e.message : 'Could not verify your profile. Please reload.';
    if (getAccountProfile()) setBanner({ level: 'red', text });
    else showSessionRecovery(text);
  }
  bindTabs(!sessionFailed);
  if (sessionFailed) return;
  window.addEventListener('offline', onOffline);
  bindLinkedRosterPageLifecycle();
  // Slot 11 — subscribe via the central event bus (in-tab CustomEvent +
  // cross-tab storage event, debounced 150ms). Re-read currentProfile on
  // each fire so the slot 7 distance filter reflects the just-saved
  // value, then re-render the queue so dropped/restored passes appear.
  subscribeProfileChanged(() => {
    try {
      currentProfile = loadOrCreateProfileFromURL(window.location.href);
    } catch {
      /* keep existing currentProfile on load failure */
    }
    if (currentManifest) renderQueue();
  });
  restoreMapImportView();
  insetHost = bindInsets({
    mounts: async () => mapModule ?? loadMapModule(),
    track: () => currentTrack,
    nowMs: () => Date.now(),
  });
  mountProfileMenu();
  // Map is the default landing tab (view-map is set in HTML). Trigger the lazy
  // load now so mapPaneWaitingForManifest is set; renderPendingMapPane() in
  // doRefresh() will complete the render once the first manifest arrives.
  loadMapPane().catch((err) => {
    console.warn('[map] auto-init pre-manifest call failed:', err);
  });
  // Hydrate shot counts so target popups show "already shot" badges without
  // needing a Profile-tab visit first. Mirrors the Map tab click handler.
  {
    const mapInitProfile = getCurrentProfile()?.name;
    if (mapInitProfile && claimMapShotFetch(mapInitProfile)) {
      void fetchLog('', 500, mapInitProfile)
        .then((entries) => publishShotCounts(aggregateShootCounts(entries)))
        .catch(() => { /* leave store empty — badges stay quiet */ });
    }
  }
  bindSortToggles();
  bindFilterToggles();
  bindHelp();
  // Cupola keepsake-window finder (Loral): on-demand pane that reuses the card
  // + 🔔 reminder machinery; fetches windows from the live manifest on first
  // open. No-ops cleanly if the markup or manifest artifact is absent.
  const cupolaToggle = document.getElementById('cupola-toggle');
  const cupolaPaneEl = document.getElementById('cupola-pane');
  const cupolaCardsEl = document.getElementById('cupola-cards');
  if (cupolaToggle && cupolaPaneEl && cupolaCardsEl) {
    setupCupolaPane({
      button: cupolaToggle,
      pane: cupolaPaneEl,
      cardsContainer: cupolaCardsEl,
      onCardAction,
      loadWindows: () =>
        currentManifest ? fetchCupolaWindows(currentManifest, '') : Promise.resolve([]),
    });
  }
  // Load server-side targets for the map and Profile list on boot. Account
  // profiles hydrate localStorage. Authorized roster links stay in page memory.
  // Dynamic import (boot-slim review 2026-06-11): the static import dragged
  // ~37KB of profile-CRUD machinery (geocode, CSV parse, JSON IO, API) into
  // the boot chunk — 28% of boot JS for a background hydrate that isn't
  // needed to paint the Queue. The lazy profile-ui chunk picks it up too;
  // bundlers dedupe into one shared chunk fetched off the critical path.
  if (currentProfile) {
    const name = currentProfile.name;
    void import('./profile-crud').then(({ hydratePersonalTargets }) => {
      void hydratePersonalTargets(name);
    }).catch(() => { /* hydrate is best-effort; Profile tab retries on open */ });
  }
  // V4-P2 aurora widget: attach the click handler once. Widget content is
  // rendered later by refresh() once /api/kp resolves.
  const kpWidget = document.getElementById('kp-widget');
  if (kpWidget) initKpWidget(kpWidget);
  // V4-P3 sun widget (Pettit feedback 2026-05-19): direct SDO HMI image
  // embed (no worker proxy in v1). Init fires the fetch immediately; if
  // SWPC is reachable the widget reveals itself, otherwise stays hidden.
  const sunWidget = document.getElementById('sun-widget');
  if (sunWidget) initSunWidget(sunWidget);
  // Restore the previous-known-good UI synchronously BEFORE the network call
  // so the user sees their queue + map within ms of the page loading. If the
  // refresh below succeeds, snapshot is overwritten transactionally; if it
  // fails (LOS, bad gateway), the snapshot UI keeps showing.
  //
  // Recovery: bootFromSnapshot can throw if a torn write or hostile browser
  // extension left malformed nested fields in the snapshot (e.g.,
  // manifest.freshness missing). Without this catch, init's promise rejects,
  // the poll scheduler is never created, refresh() never runs, and the page
  // is permanently bricked because reload would just re-read the same poison.
  // On catch we discard the snapshot — staleness is precious, corruption is
  // worse than nothing — and proceed with the loading banner.
  let hadSnapshot = false;
  try {
    hadSnapshot = bootFromSnapshot();
  } catch (e) {
    console.warn('snapshot restore failed, discarding:', e);
    clearSnapshot();
    currentManifest = null;
    currentTop5 = [];
    currentTop24h = [];
    currentIosPasses = null;
    currentTrack = null;
    lastSavedManifestVersion = null;
  }
  if (!hadSnapshot) setBanner(bannerLoading());

  // Drain any queued calibrations from the previous session (network may have failed)
  void drainQueue().then(updatePendingSyncBadge);
  // Initial badge from whatever's already queued, before drain finishes.
  updatePendingSyncBadge();

  subscribeLaunchSlots(renderQueue);
  await launchStore.restore();
  renderQueue();

  // Visibility-aware polling: pause while the tab is hidden, fetch
  // immediately on visible-again. Saves ISS bandwidth on tabs nobody is
  // watching and gives the user fresh data the moment they look at the
  // page after a long pause.
  stopPollScheduler();
  pollScheduler = createPollScheduler({
    intervalMs: REFRESH_MS,
    onPoll: () => void refresh(),
  });
  await refresh();
  // Per-second countdown updates without re-fetching the manifest
  stopCountdown();
  countdownTimer = window.setInterval(rerenderCountdowns, COUNTDOWN_TICK_MS);
}

// Auto-init in the browser. Skipped under vitest so test files can drive
// init() explicitly with seeded localStorage + DOM fixtures + module mocks.
if (typeof document !== 'undefined' && import.meta.env.MODE !== 'test') {
  void init();
}

export {
  isAccessSessionExpired,
  init,
  refresh,
  rerenderCountdowns,
  stopCountdown,
  stopPollScheduler,
  // Test surface — exposed so frontend/test/main-integration.test.ts can
  // exercise the orchestration helpers without going through the full
  // init() / setInterval chain. Production code should use init().
  bootFromSnapshot,
  doRefresh,
  renderOfflineBanner,
  renderQueue,
  updatePendingSyncBadge,
  loadLogPane,
  setAuthBanner,
  // v3 — exposed so the hide-from-card flow can be tested at the
  // handler boundary (DOM removal + profile save + toast) without
  // simulating the full Queue render path. Card-test side covers
  // the button-renders-the-event surface.
  handleHideAction,
  onCardAction,
};
