import fixture from 'virtual:g1-fixture';
import { ACCOUNT_PATH, accountEvidence, accountResponse, createProof, TAB_STORAGE_KEY, waitFor, withDeadline } from './probes.mjs';

const rawFetch = globalThis.fetch.bind(globalThis);
const tile = Uint8Array.from(atob(fixture.tile), (character) => character.charCodeAt(0));
const workers = [];
const localTiles = { map: 0, iss: 0 };
const offline = {
  policy: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null,
  serviceWorkerControlled: null,
  fixtureResponses: 0, deniedFetches: 0, blockedResources: 0,
  accountRequest: null,
};
const local = new URL(location.href);
const renderersEnabled = globalThis.__opdG1RenderersDisabled !== true;
const proof = createProof({ rawFetch, tile, workers, localTiles, offline, fixture, renderersEnabled });
proof.expectsAccountPlan = local.protocol === 'capacitor:' || Boolean(globalThis.Capacitor);
window.__opdG1 = proof;

async function fixtureFetch(input, init) {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : String(input), location.href);
  const method = init?.method ?? request?.method ?? 'GET';
  const sameOrigin = url.protocol === local.protocol && url.host === local.host;
  if (sameOrigin && method === 'GET') {
    const body = fixture.files[url.pathname];
    if (Object.hasOwn(fixture.files, url.pathname)) {
      offline.fixtureResponses++;
      const response = new Response(body, { headers: { 'content-type': 'application/json' } });
      if (url.pathname === ACCOUNT_PATH) offline.accountRequest = await accountResponse(method, url, response);
      return response;
    }
    if (/^\/(assets|fonts|glyphs)\//.test(url.pathname) || url.pathname === '/ne_110m_coastline.geojson') {
      return rawFetch(input, init);
    }
    const match = url.pathname.match(/^\/__g1\/(map|iss)\.png$/);
    if (match) {
      const response = await rawFetch(input, init);
      if (response.ok) localTiles[match[1]]++;
      return response;
    }
  }
  if (method === 'GET' && url.protocol === 'https:' && (
    (url.hostname === 'gibs.earthdata.nasa.gov' && /\/(BlueMarble[^/]*|VIIRS_Black_Marble)\//.test(url.pathname))
    || (url.hostname === 'server.arcgisonline.com' && /\/MapServer\/tile\//.test(url.pathname))
  )) {
    const kind = url.hostname === 'gibs.earthdata.nasa.gov' ? 'iss' : 'map';
    const signal = init?.signal ?? request?.signal;
    return globalThis.fetch(new URL('/__g1/' + kind + '.png', local).href, { signal });
  }
  offline.deniedFetches++;
  throw new TypeError('G1 offline fixture has no local route for this request');
}

const frontend = withDeadline(async () => {
  offline.serviceWorkerControlled = Boolean(navigator.serviceWorker?.controller);
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(target, args) {
      const record = { url: String(args[0]), type: args[1]?.type ?? 'classic' };
      workers.push(record);
      try {
        const worker = Reflect.construct(target, args);
        worker.addEventListener('error', (event) => { record.error = event.message || 'Worker script failed'; });
        return worker;
      } catch (error) {
        record.error = String(error);
        throw error;
      }
    },
  });
  document.addEventListener('securitypolicyviolation', () => { offline.blockedResources++; });

  local.searchParams.set('e2e', '');
  local.searchParams.set('u', 'g1-fixture');
  history.replaceState(null, '', local);
  Date.now = () => fixture.now;
  // The website shell requires an available account/plan transport on its
  // first load. In this build that transport is the offline fixture below.
  Object.defineProperty(navigator, 'onLine', { value: true });
  globalThis.fetch = fixtureFetch;

  let recoveredTab = null;
  if (renderersEnabled) {
    recoveredTab = localStorage.getItem(TAB_STORAGE_KEY);
    if (recoveredTab === 'tab-iss') sessionStorage.setItem('opd-map-import-view', recoveredTab);
    const tabs = document.querySelector('.tabs');
    new MutationObserver(() => {
      const active = tabs.querySelector('.tab.active')?.id;
      if (active === 'tab-map' || active === 'tab-iss') localStorage.setItem(TAB_STORAGE_KEY, active);
    }).observe(tabs, { subtree: true, attributes: true, attributeFilter: ['class'] });
  } else {
    // The frontend otherwise restores ISS or initializes its default Map tab at startup.
    sessionStorage.removeItem('opd-map-import-view');
    const mapTab = document.getElementById('tab-map');
    mapTab.classList.remove('active');
    mapTab.disabled = true;
    document.getElementById('tab-iss').disabled = true;
    document.getElementById('tab-queue').classList.add('active');
    document.getElementById('view').className = 'view-queue';
  }

  return { main: await import('/src/main.ts'), recoveredTab };
}, 20_000, 'Proof frontend startup');
proof.fixtureReady = withDeadline(async () => {
  const { main, recoveredTab } = await frontend;
  const manifest = await waitFor(() => {
    const active = main.getCurrentManifest();
    return active?.version === 'g1-fixture' && active;
  }, 'active fixture plan');
  let accountPlan;
  if (proof.expectsAccountPlan) {
    await waitFor(() => offline.accountRequest, 'private account plan request');
    await waitFor(() => {
      const plan = accountEvidence(offline.accountRequest, manifest, document);
      return plan.queueCard === 'Account proof target' && plan.upcomingCard === 'Account later target';
    }, 'fixture queue and upcoming cards');
    accountPlan = accountEvidence(offline.accountRequest, manifest, document);
    if (accountPlan.laterInQueue) throw new Error('later account row is in Queue');
    if (accountPlan.digest !== accountPlan.expectedDigest) throw new Error('private plan digest does not match the descriptor');
  }
  const queueCard = accountPlan?.queueCard ?? await waitFor(() => {
    const name = document.querySelector('#cards .card-name')?.textContent;
    return name === 'Synthetic proof target' && name;
  }, 'website fixture queue card');
  proof.fixtureEvidence = {
    version: manifest.version,
    generatedAt: manifest.generated_at,
    trackSHA256: manifest.artifacts.track.sha256,
    queueCard, accountPlan,
  };
  if (recoveredTab === 'tab-iss') {
    await waitFor(() => proof.state().tab === recoveredTab, 'restored ISS tab');
  }
}, 45_000, 'Proof fixture startup');
// Check 6 also observes fixture startup failures. Other independent checks can still run.
void proof.fixtureReady.catch(() => {});
