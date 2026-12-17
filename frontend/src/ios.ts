import { bannerWithTleOverlay, isTleStale } from './banner';
import { installedHost } from './host/facade';
import { installPublicHost } from './host/ios';
import { liveIssNow } from './iss';
import type { OfflineMap } from 'virtual:opd-basemap';
import './ios-map.css';
import { fetchCatalog } from './iss-view/catalog-load';
import { readCatalog } from './iss-view/catalog-read';
import { nearCatalogUrl, townCatalogUrl } from './iss-view/catalog-urls';
import { bindLiveReadout } from './live-readout';
import { fetchArtifact, fetchCuratedTargets, fetchManifest, fetchTop24h, fetchTop5, fetchTrack } from './manifest';
import { publicPlan } from './plan-extend/public-plan';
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
  if (passes.length || top5.length || upcoming.length || track.tle_epoch !== snapshot.track.tle_epoch ||
      !readCatalog(near).length || !readCatalog(towns).length) throw new Error();
  const epoch = Date.parse(manifest.tle_epoch);
  const orbit = snapshot.track;
  const readout = document.getElementById('iss-now')!;
  const plan = publicPlan(view, track, targets);
  let map: OfflineMap | undefined;
  let disposed = false;
  let opening = false;
  const pane = document.createElement('section');
  pane.id = 'offline-map';
  pane.setAttribute('aria-label', 'Offline map');
  async function openMap() {
    if (map) {
      map.resize();
      map.position(liveIssNow(orbit, Date.now()));
      return;
    }
    if (opening || disposed) return;
    opening = true;
    pane.textContent = 'Loading offline map…';
    try {
      const { createOfflineMap } = await import('virtual:opd-basemap');
      if (disposed || !view.classList.contains('view-basemap')) return;
      map = createOfflineMap(pane, host);
      map.position(liveIssNow(orbit, Date.now()));
    } catch {
      pane.textContent = 'Map unavailable. Select Map to retry.';
    } finally {
      opening = false;
    }
  }
  if (host.capabilities.has('baseline-map.v1')) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = 'tab-map';
    tab.className = 'tab';
    tab.textContent = 'Map';
    document.querySelector('.tabs')!.append(tab);
    view.append(pane);
  }
  const tick = () => {
    const now = Date.now();
    plan.tick(now);
    const position = liveIssNow(orbit, now);
    if (view.classList.contains('view-basemap')) map?.position(position);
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
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const showMap = tab.id === 'tab-map';
      selectShellTab(view, tabs, showMap ? 'view-basemap' : tab.id.replace('tab-', 'view-'), tab);
      if (showMap) void openMap();
      view.scrollTop = 0;
    });
  }
  selectShellTab(view, tabs, 'view-queue', document.getElementById('tab-queue')!);
  for (const button of document.querySelectorAll<HTMLButtonElement>('.topbar button')) button.disabled = false;
  view.hidden = false;
  const timer = window.setInterval(tick, 1000);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    window.clearInterval(timer);
    plan.detach();
    disposed = true;
    map?.remove();
  });
}

void boot().catch(() => {
  view.hidden = true;
  banner.className = 'banner banner-red';
  banner.textContent = 'Public snapshot unavailable. Reopen SNAP to try again.';
});
