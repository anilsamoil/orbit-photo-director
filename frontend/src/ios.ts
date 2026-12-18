import { bannerWithTleOverlay, isTleStale } from './banner';
import { installedHost } from './host/facade';
import { installPublicHost } from './host/ios';
import { liveIssNow } from './iss';
import type { OfflineMap, createOfflineIss } from 'virtual:opd-basemap';
import './ios-map.css';
import { fetchCatalog } from './iss-view/catalog-load';
import { readCatalog } from './iss-view/catalog-read';
import { nearCatalogUrl, townCatalogUrl } from './iss-view/catalog-urls';
import { bindLiveReadout } from './live-readout';
import { fetchArtifact, fetchCuratedTargets, fetchManifest, fetchTop24h, fetchTop5, fetchTrack } from './manifest';
import { publicPlan, type LocatePass } from './plan-extend/public-plan';
import './plan-extend/public.css';
import { issReadout, selectShellTab } from './shell';
import { bindTopbarPan } from './topbar-pan';

const banner = document.getElementById('status-banner')!;
const view = document.getElementById('view')!;

async function boot() {
  await installPublicHost();
  const host = installedHost();
  const startup = await host.startup?.();
  const snapshot = host.snapshot.read();
  const manifest = await fetchManifest();
  if (startup?.kind !== 'public' || startup.snapshotVersion !== manifest.version ||
      !snapshot || snapshot.manifest.version !== manifest.version) throw new Error();
  const [targets, track, passes, top5, upcoming, near, towns] = await Promise.all([
    fetchCuratedTargets(manifest), fetchTrack(manifest), fetchArtifact<unknown[]>(manifest, 'passes'),
    fetchTop5(manifest), fetchTop24h(manifest), fetchCatalog(nearCatalogUrl), fetchCatalog(townCatalogUrl),
  ]);
  const labels = { near: readCatalog(near), towns: readCatalog(towns) };
  if (passes.length || top5.length || upcoming.length || track.tle_epoch !== snapshot.track.tle_epoch ||
      !labels.near.length || !labels.towns.length) throw new Error();
  const epoch = Date.parse(manifest.tle_epoch);
  const orbit = snapshot.track;
  const readout = document.getElementById('iss-now')!;
  const hasMap = host.capabilities.has('baseline-map.v1');
  const preview = document.createElement('section');
  preview.className = 'atlas-preview';
  preview.hidden = true;
  let selected: { lat: number; lon: number; name: string } | null = null;
  let pendingReturn: (() => void) | undefined;
  const locate: LocatePass = (pass, target, button) => {
    const source = document.querySelector<HTMLElement>('.tabs .tab.active')!;
    const offset = button.getBoundingClientRect().top - view.getBoundingClientRect().top;
    const back = document.createElement('button');
    back.type = 'button';
    back.textContent = 'Back to ' + source.textContent;
    back.onclick = () => {
      activateTab(source);
      // The queue can roll forward or be rebuilt during a map visit.
      const restore = () => {
        const key = '[data-closest-approach="' + CSS.escape(pass.closest_approach) + '"]';
        const id = '[data-target-id="' + CSS.escape(target.id) + '"]';
        const current = view.querySelector<HTMLButtonElement>(key + ' ' + id);
        if (!current?.getClientRects().length) {
          source.focus({ preventScroll: true });
          return;
        }
        view.scrollTop += current.getBoundingClientRect().top - view.getBoundingClientRect().top - offset;
        current.focus({ preventScroll: true });
      };
      if (view.dataset.predictionState === 'loading') pendingReturn = restore;
      else restore();
    };
    const details = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = target.name;
    const time = document.createElement('time');
    time.dateTime = pass.closest_approach;
    time.textContent = (pass.approximate ? 'Approx. ' : '') + pass.closest_approach.slice(0, 16).replace('T', ' ') + ' UTC';
    details.append(title, time);
    preview.replaceChildren(back, details);
    preview.hidden = false;
    selected = { lat: target.geom.lat, lon: target.geom.lon, name: target.name };
    activateTab(document.getElementById('tab-map')!);
    back.focus({ preventScroll: true });
  };
  const plan = publicPlan(view, track, targets, undefined, hasMap ? locate : undefined);
  let map: OfflineMap | undefined;
  let disposed = false;
  let opening = false;
  const pane = document.createElement('section');
  pane.id = 'offline-map';
  pane.setAttribute('aria-label', 'Offline map');
  let releaseTiles: (() => void) | undefined;
  async function loadRenderer() {
    const renderer = await import('virtual:opd-basemap');
    if (!disposed) releaseTiles ??= renderer.installOfflineTiles(host);
    return renderer;
  }
  async function openMap() {
    if (map) {
      map.resize();
      map.target(selected);
      map.position(liveIssNow(orbit, Date.now()));
      return;
    }
    if (opening || disposed) return;
    opening = true;
    pane.textContent = 'Loading offline map…';
    try {
      const { createOfflineMap } = await loadRenderer();
      if (disposed || !view.classList.contains('view-basemap')) return;
      map = createOfflineMap(pane, host);
      map.target(selected);
      map.position(liveIssNow(orbit, Date.now()));
    } catch {
      pane.textContent = 'Map unavailable. Select Map to retry.';
    } finally {
      opening = false;
    }
  }
  const earth = document.createElement('section');
  earth.id = 'offline-iss';
  earth.setAttribute('aria-label', 'Earth from the ISS');
  let iss: ReturnType<typeof createOfflineIss> | undefined;
  async function openIss() {
    if (earth.dataset.state === 'error') {
      iss?.remove();
      iss = undefined;
    }
    try {
      const renderer = await loadRenderer();
      if (disposed || !view.classList.contains('view-iss') || iss) return;
      iss = renderer.createOfflineIss(earth, host, orbit, labels, Date.now());
    } catch {
      earth.dataset.state = 'error';
      earth.textContent = 'Earth view unavailable. Select ISS to retry.';
    }
  }
  if (hasMap) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = 'tab-map';
    tab.className = 'tab';
    tab.textContent = 'Map';
    const station = tab.cloneNode(false) as HTMLButtonElement;
    station.id = 'tab-iss';
    station.textContent = 'ISS';
    document.querySelector('.tabs')!.append(tab, station);
    view.append(preview, pane, earth);
  }
  const tick = () => {
    const now = Date.now();
    plan.tick(now);
    if (pendingReturn && view.dataset.predictionState !== 'loading') {
      pendingReturn();
      pendingReturn = undefined;
    }
    const position = liveIssNow(orbit, now);
    if (view.classList.contains('view-basemap')) map?.position(position);
    iss?.tick(now);
    readout.innerHTML = position ? issReadout(position) : 'ISS track unavailable';
    readout.classList.add('ready');
    const age = (now - epoch) / 3_600_000;
    const ageLabel = age < 0 ? 'Check device time' : age.toFixed(1) + ' h old';
    const text = 'Signed out · ' + targets.length + ' public targets · Orbit epoch ' + manifest.tle_epoch
      + (isTleStale(age) ? '' : ' · ' + ageLabel);
    const state = bannerWithTleOverlay({ level: age < 0 ? 'yellow' : 'green', text }, age);
    if (banner.textContent !== state.text) banner.textContent = state.text;
    banner.className = 'banner banner-' + state.level;
  };
  tick();
  bindTopbarPan(document.querySelector('.topbar'));
  bindTopbarPan(document.querySelector('.tabs'));
  bindLiveReadout();
  const tabs = [...document.querySelectorAll<HTMLElement>('.tabs .tab')];
  function activateTab(tab: HTMLElement) {
    pendingReturn = undefined;
    const showMap = tab.id === 'tab-map';
    selectShellTab(view, tabs, showMap ? 'view-basemap' : tab.id.replace('tab-', 'view-'), tab);
    if (tab.id === 'tab-iss') void openIss();
    else {
      iss?.remove();
      iss = undefined;
      delete earth.dataset.state;
      earth.removeAttribute('aria-busy');
    }
    if (showMap) void openMap();
    else if (selected) {
      selected = null;
      map?.target(null);
      preview.hidden = true;
      preview.replaceChildren();
    }
    view.scrollTop = 0;
  }
  for (const tab of tabs) tab.addEventListener('click', () => activateTab(tab));
  selectShellTab(view, tabs, 'view-queue', document.getElementById('tab-queue')!);
  for (const button of document.querySelectorAll<HTMLButtonElement>('.topbar button')) button.disabled = false;
  view.hidden = false;
  const timer = window.setInterval(tick, 1000);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    window.clearInterval(timer);
    plan.detach();
    disposed = true;
    iss?.remove();
    map?.remove();
    releaseTiles?.();
  });
}

void boot().catch(() => {
  view.hidden = true;
  banner.className = 'banner banner-red';
  banner.textContent = 'Public snapshot unavailable. Reopen SNAP to try again.';
});
