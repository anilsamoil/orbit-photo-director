/** Profile-tab CRUD UI — Slot 6 of design rev 2 (locked 2026-05-26).
 *
 *  Owns three sub-sections inside the Profile pane:
 *    1. Add-target form (name + lat + lon + priority)
 *    2. Personal-targets list (delete button per row)
 *    3. Removed-curated input + chip list (toggle curated id removed-state)
 *
 *  Each mutation follows the optimistic-UI flow from the design doc:
 *    user click → client-side validate → mutate local profile + save() +
 *    re-render → fire API call → on failure, rollback local mutation +
 *    re-render + toast.
 *
 *  No event-bus emission — saveProfile() already dispatches
 *  `profile-changed` (Slot 11). When slot 11's debounced bus lands, this
 *  module gets the benefit for free.
 *
 *  XSS surface: every operator-provided string flows through textContent
 *  (premise 12 — no new XSS surfaces). The personal-target `name` is the
 *  one wholly operator-controlled string in this module; never interpolated
 *  into innerHTML.
 */

import {
  addPersonalTarget,
  addPersonalTargetsBatch,
  isValidProfileName,
  loadProfile,
  makePersonalTargetId,
  removePersonalTarget,
  saveProfile,
  toggleCuratedRemoved,
  updatePersonalTarget,
  validatePersonalTargetInput,
  type PersonalTarget,
  type Profile,
} from './profile';
import { hostKind } from './host/catalogue';
import { bindFileExport } from './host/file-export';
import {
  deleteProfileTarget,
  getProfileTargets,
  postProfileTarget,
  putRemovedCuratedIds,
  putProfileTargets,
} from './profile-api';
import { parseTargetCsv, type ParsedValidRow, type ParseTargetCsvResult } from './csv-parse';
import {
  downloadProfileJson,
  serializeProfileJson,
  readProfileImportFile,
  type ImportResult,
} from './profile-json-io';
import { fetchLogResult } from './log';
import { aggregateShootCounts, publishShotCounts } from './shot-counts';
import { fetchCuratedTargets } from './manifest';
import type { CuratedTarget, Manifest } from './types';
import { getCurrentManifest } from './main';
import { geocode, type GeocodeResult } from './profile-geocode';
import { getAccountProfile } from './profile-session';
import { isRosterProfile, rosterSites, type RosterName } from './crew-roster';
import { hydrateLinkedRosterTargets, linkedRosterTargets } from './profile-roster-targets';
import { markProfileTargetsChanged, profileTargetsChanged, profileTargetRevision, resetProfileTargetSyncForTests } from './profile-target-sync';

/** App version stamped into export envelopes. Injected by Vite's `define`
 *  at build time from the repo-root VERSION file (see vite.config.ts) so
 *  /ship's automatic version bump flows here without a manual edit. The
 *  `typeof` guard provides a `1.6.x.dev` fallback under vitest, where the
 *  define pass does not run. Tests that assert on the envelope shape
 *  should match either a real four-segment slug or this sentinel. */
const APP_VERSION: string =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.6.x.dev';

/** Per-error-code human-readable message. Mirrors worker validation
 *  codes from validatePersonalTargetInput. */
const ERROR_MESSAGES: Record<string, string> = {
  name_empty: 'Name is required.',
  name_too_long: 'Name is too long (max 200 chars).',
  lat_must_be_finite_number: 'Latitude must be a number.',
  lat_out_of_range: 'Latitude must be between -90 and 90.',
  lon_must_be_finite_number: 'Longitude must be a number.',
  lon_out_of_range: 'Longitude must be between -180 and 180.',
  priority_must_be_integer: 'Priority must be an integer 1-10.',
  priority_out_of_range: 'Priority must be between 1 and 10.',
  invalid_profile_name: 'Active profile name is invalid; reload the page.',
  invalid_id: 'Target id is malformed.',
  id_profile_mismatch: 'Target id does not match the active profile.',
  invalid_createdAt: 'Created-at timestamp is invalid.',
  // CSV-import-specific codes
  wrong_column_count: 'Wrong number of columns (expected name, lat, lon[, priority]).',
  invalid_header: 'CSV must have a header row: name,lat,lon (or name,lat,lon,priority).',
};

/** Show an inline toast (success / error). Reuses the existing #toast
 *  element from index.html so we don't duplicate the toast plumbing
 *  main.ts already owns. Falls back silently when the element isn't
 *  mounted (test envs without DOM fixtures). */
const toastTimers = new Set<number>();

/** Drops toast timers before the test window is torn down. */
export function _clearToastTimersForTests(): void {
  for (const id of toastTimers) window.clearTimeout(id);
  toastTimers.clear();
}

function showToast(text: string, kind: 'success' | 'warn' | 'error' = 'success'): void {
  const el = document.getElementById('toast');
  if (!el) return;
  el.className = `toast ${kind} show`;
  el.textContent = text;
  el.hidden = false;
  const fade = window.setTimeout(() => {
    toastTimers.delete(fade);
    el.classList.remove('show');
    const hide = window.setTimeout(() => {
      toastTimers.delete(hide);
      el.hidden = true;
    }, 250);
    toastTimers.add(hide);
  }, 2400);
  toastTimers.add(fade);
}

function isOpaqueProfileName(name: string): boolean {
  return /^u-[a-f0-9]{28}$/.test(name);
}

/** Re-render the CRUD section for the given profile. Idempotent —
 *  callers (profile-ui after a save, or the optimistic flow after
 *  every mutation) just call this and let it rebuild from scratch.
 *  Returns the rebuilt section so the caller can decide where to mount
 *  it. */
export function buildCrudSection(profileName: string): HTMLElement {
  if (isRosterProfile(profileName)) return buildRosterSection(profileName);
  const section = document.createElement('section');
  section.className = 'profile-section';
  section.id = 'profile-crud-section';

  const heading = document.createElement('h3');
  heading.textContent = 'Personal targets';
  section.appendChild(heading);

  const desc = document.createElement('p');
  desc.textContent = 'Save places to your account, then tap their pins on the Map to see upcoming ISS passes. New personal pins show geometric passes; cloud and obstruction forecasts are not included. Hiding a curated target changes only your view.';
  section.appendChild(desc);

  section.appendChild(buildAddForm(profileName));
  section.appendChild(buildPersonalList(profileName));
  section.appendChild(buildCuratedRemovedSection(profileName));
  section.appendChild(buildCsvImportSection(profileName));
  section.appendChild(buildJsonIoSection(profileName));

  if (!hydratedProfiles.has(profileName)) {
    void hydratePersonalTargets(profileName);
  }

  if (!shotCountsFetched.has(profileName)) {
    shotCountsFetched.add(profileName);
    void hydrateShotCounts(profileName);
  }

  return section;
}

function buildRosterSection(profileName: RosterName): HTMLElement {
  const section = document.createElement('section');
  section.className = 'profile-section';
  section.id = 'profile-crud-section';

  const heading = document.createElement('h3');
  heading.textContent = 'Crew roster sites';

  const desc = document.createElement('p');
  desc.textContent = 'These sites come with the app and cannot be edited here. Tap their pins on the Map to see upcoming ISS passes.';

  section.append(heading, desc, buildRosterList(rosterSites(profileName)), buildLinkedRosterList(profileName),
    buildCuratedRemovedSection(profileName));
  return section;
}

function buildLinkedRosterList(profileName: RosterName): HTMLElement {
  const section = document.createElement('div');
  section.id = 'profile-roster-account-targets';
  const linked = linkedRosterTargets(profileName);
  section.hidden = !linked?.targets.length;
  if (linked?.targets.length) {
    const heading = document.createElement('h3');
    heading.textContent = linked.label;
    section.append(heading, buildRosterList(linked.targets));
  }
  return section;
}

export function refreshLinkedRosterList(profileName: RosterName): void {
  document.getElementById('profile-roster-account-targets')?.replaceWith(buildLinkedRosterList(profileName));
}

function buildRosterList(sites: readonly PersonalTarget[]): HTMLUListElement {
  const ul = document.createElement('ul');
  ul.className = 'profile-crud-ul';
  for (const site of sites) {
    const li = document.createElement('li');
    li.className = 'profile-crud-row';
    li.dataset.targetId = site.id;
    const nameEl = document.createElement('span');
    nameEl.className = 'profile-crud-name';
    nameEl.textContent = site.name;
    const coordEl = document.createElement('span');
    coordEl.className = 'profile-crud-coord';
    coordEl.textContent = `${site.lat.toFixed(3)}, ${site.lon.toFixed(3)} · p${site.priority}`;
    li.append(nameEl, coordEl);
    ul.appendChild(li);
  }

  return ul;
}

const hydratedProfiles = new Set<string>();
const hydrationInFlight = new Map<string, Promise<void>>();

/** v3 — module-scope cache of the curated targets catalog. The Profile-tab
 *  typeahead (Component C, Anil 2026-05-26) consults this on every
 *  keystroke; fetching once per Profile-pane mount keeps the network
 *  cost bounded to one hashed JSON pull per page load. State machine:
 *    null  → never attempted (initial render shows "Loading…")
 *    []    → fetch attempted but returned empty / failed (fall back
 *            to paste-id flow with "catalog unavailable" hint)
 *    [...] → ready for search
 *  Re-mounting the Profile pane refetches; rerenderCrudSection (post
 *  mutation) reuses the cache. */
let cachedCuratedTargets: CuratedTarget[] | null = null;
let curatedFetchInFlight: Promise<CuratedTarget[]> | null = null;
let curatedFetchFailed = false;

/** Slot 8b — session cache of `target_id → shoot count` per profile.
 *  Populated by `hydrateShotCounts` on the FIRST CRUD-section mount per
 *  profile. Re-reads on rerender consult this cache; they do NOT refetch
 *  /api/log (rerenders fire after every add/delete/toggle and would
 *  otherwise spam the worker). */
const shotCountsByProfile = new Map<string, Map<string, number>>();

/** Per-profile guard mirroring `hydratedProfiles` for the shot-count
 *  fetch. Independent from the targets hydrate so a log-fetch failure
 *  cannot prevent targets from hydrating (and vice versa). */
const shotCountsFetched = new Set<string>();

/** Add new server IDs without replacing local values or removing local-only
 * targets. Once-per-load UI callers share one pending GET. Local mutations
 * defer hydration until reload; this is deliberately not bidirectional sync. */
export function hydratePersonalTargets(profileName: string): Promise<void> {
  if (isRosterProfile(profileName)) return hydrateLinkedRosterTargets(profileName);
  const pending = hydrationInFlight.get(profileName);
  if (pending) return pending;
  const task = hydrateUnchangedProfile(profileName).finally(() => { hydrationInFlight.delete(profileName); });
  hydrationInFlight.set(profileName, task);
  return task;
}

async function hydrateUnchangedProfile(profileName: string): Promise<void> {
  const account = getAccountProfile();
  if (account && (account.name !== profileName || account.isVerified === false)) return;
  if (profileTargetsChanged(profileName)) return;
  const current = safeLoadProfile(profileName);
  if (!current) return;
  const before = JSON.stringify([current.additions, current.removedCuratedIds, current.removedCuratedUpdatedAt]);
  const revision = profileTargetRevision(profileName);

  const apiResult = await getProfileTargets(profileName);
  if (!apiResult.ok) {
    console.warn(
      `profile-crud: hydrate failed for "${profileName}" (${apiResult.reason}${
        apiResult.detail ? `: ${apiResult.detail}` : ''
      })`,
    );
    return;
  }

  const freshAccount = getAccountProfile();
  if (freshAccount?.name !== account?.name || freshAccount?.isVerified === false
    || profileTargetsChanged(profileName) || profileTargetRevision(profileName) !== revision) return;
  const fresh = safeLoadProfile(profileName);
  if (!fresh || JSON.stringify([fresh.additions, fresh.removedCuratedIds, fresh.removedCuratedUpdatedAt]) !== before) return;

  const ids = new Set(fresh.additions.map((t) => t.id));
  const missing: PersonalTarget[] = [];
  for (const target of apiResult.data.targets) {
    if (!target || typeof target.id !== 'string' || typeof target.name !== 'string'
      || typeof target.lat !== 'number' || typeof target.lon !== 'number'
      || typeof target.priority !== 'number' || typeof target.createdAt !== 'string') return;
    const checked = validatePersonalTargetInput({ ...target, profileName });
    if (!checked.ok) return; // A wrong-profile or malformed list is never applied.
    if (!ids.has(target.id)) {
      ids.add(target.id);
      missing.push(checked.target);
    }
  }
  let merged: Profile = missing.length > 0
    ? { ...fresh, additions: [...fresh.additions, ...missing] }
    : fresh;
  const serverIds = apiResult.data.removedCuratedIds;
  const serverAt = apiResult.data.removedCuratedUpdatedAt;
  if (serverIds === null && fresh.removedCuratedIds.length > 0) {
    const at = fresh.removedCuratedUpdatedAt ?? new Date().toISOString();
    void putRemovedCuratedIds(profileName, fresh.removedCuratedIds, at);
  } else if (Array.isArray(serverIds)) {
    const localAt = Date.parse(fresh.removedCuratedUpdatedAt ?? '');
    const remoteAt = Date.parse(serverAt ?? '');
    const localNewer = Number.isFinite(localAt) && (!Number.isFinite(remoteAt) || localAt > remoteAt);
    if (localNewer && fresh.removedCuratedUpdatedAt) {
      void putRemovedCuratedIds(profileName, fresh.removedCuratedIds, fresh.removedCuratedUpdatedAt);
    } else if (!sameIds(fresh.removedCuratedIds, serverIds) || fresh.removedCuratedUpdatedAt !== (serverAt ?? undefined)) {
      merged = {
        ...merged,
        removedCuratedIds: serverIds,
        removedCuratedUpdatedAt: serverAt ?? undefined,
      };
    }
  }
  if (merged === fresh) {
    hydratedProfiles.add(profileName);
    return;
  }
  try {
    saveProfile(merged);
  } catch (e) {
    console.warn(
      `profile-crud: hydrate save failed for "${profileName}": ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return;
  }
  hydratedProfiles.add(profileName);
  if (editingTargetId === null) rerenderCrudSection(profileName);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

/** Cache successful shot-count reads; failed reads remain retryable. */
export async function hydrateShotCounts(profileName: string): Promise<void> {
  let result: Awaited<ReturnType<typeof fetchLogResult>>;
  try {
    result = await fetchLogResult('', 500, profileName);
  } catch {
    shotCountsFetched.delete(profileName);
    return;
  }
  if (!result.ok) {
    shotCountsFetched.delete(profileName);
    return;
  }
  const counts = aggregateShootCounts(result.entries);
  shotCountsByProfile.set(profileName, counts);
  // Publish to the shared store so the map popup can show "✓ shot N×" without
  // its own /api/log fetch on tap (review R12, Jack's "have I shot it yet").
  publishShotCounts(counts);
  // Don't clobber an open edit form's in-progress input with a refresh; the
  // badge picks up on the next non-editing render (Jack edit form, 2026-06-23).
  if (editingTargetId === null) rerenderCrudSection(profileName);
}

/** Replace the existing CRUD section in the DOM (if mounted) with a
 *  fresh re-render. Called after every mutation. No-op when the section
 *  isn't mounted (e.g., Profile tab not currently active). */
export function rerenderCrudSection(profileName: string): void {
  const existing = document.getElementById('profile-crud-section');
  if (!existing) return;
  const next = buildCrudSection(profileName);
  existing.replaceWith(next);
}

// ---------------------------------------------------------------------------
// Add-target form
// ---------------------------------------------------------------------------

function buildAddForm(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-crud-add';

  // v3 — mode toggle (Anil 2026-05-26). "Manual lat/lon" (the existing
  // surface) + "Search by name" (Nominatim geocoder). Search-by-name
  // populates the existing lat/lon fields, then auto-switches back to
  // Manual mode so the operator can review/tweak before clicking Add.
  const modeToggle = document.createElement('div');
  modeToggle.className = 'profile-geocode-mode-toggle';
  const modeManualBtn = document.createElement('button');
  modeManualBtn.type = 'button';
  modeManualBtn.id = 'profile-add-mode-manual';
  modeManualBtn.textContent = 'Manual lat/lon';
  modeManualBtn.classList.add('active');
  const modeSearchBtn = document.createElement('button');
  modeSearchBtn.type = 'button';
  modeSearchBtn.id = 'profile-add-mode-search';
  modeSearchBtn.textContent = 'Search by name';
  modeToggle.append(modeManualBtn);
  if (hostKind() !== 'ios') modeToggle.append(modeSearchBtn);
  wrap.appendChild(modeToggle);

  const nameRow = document.createElement('div');
  nameRow.className = 'profile-row';
  const nameLabel = document.createElement('label');
  nameLabel.htmlFor = 'profile-add-name';
  nameLabel.textContent = 'Name:';
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.id = 'profile-add-name';
  nameInput.className = 'profile-input';
  nameInput.placeholder = 'e.g., My favorite reef';
  nameInput.autocomplete = 'off';
  nameInput.maxLength = 200;
  nameRow.append(nameLabel, nameInput);

  // Search-mode panel. Hidden by default; revealed when the operator
  // toggles to "Search by name." Holds its own input + Search button
  // + results pane + attribution caption. Clicking a result autofills
  // the lat/lon row above + switches back to Manual.
  const searchPanel = document.createElement('div');
  searchPanel.className = 'profile-geocode-search-panel';
  searchPanel.id = 'profile-add-search-panel';
  searchPanel.hidden = true;

  const searchRow = document.createElement('div');
  searchRow.className = 'profile-row';
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'profile-add-search-input';
  searchLabel.textContent = 'Search:';
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.id = 'profile-add-search-input';
  searchInput.className = 'profile-input';
  searchInput.placeholder = 'e.g., San Diego, Mount Etna';
  searchInput.autocomplete = 'off';
  const searchBtn = document.createElement('button');
  searchBtn.type = 'button';
  searchBtn.className = 'profile-btn';
  searchBtn.id = 'profile-add-search-btn';
  searchBtn.textContent = '🔎 Search';
  searchRow.append(searchLabel, searchInput, searchBtn);
  searchPanel.appendChild(searchRow);

  const searchStatus = document.createElement('div');
  searchStatus.className = 'profile-geocode-status';
  searchStatus.id = 'profile-add-search-status';
  searchPanel.appendChild(searchStatus);

  const searchResults = document.createElement('div');
  searchResults.className = 'profile-geocode-results';
  searchResults.id = 'profile-add-search-results';
  searchPanel.appendChild(searchResults);

  // Required Nominatim attribution. ToS demands visible attribution
  // wherever results are shown — renders even on empty / error states
  // because the operator may have seen the API logo or the network tab
  // and we want to be unambiguous about the upstream.
  const attribution = document.createElement('div');
  attribution.className = 'profile-geocode-attribution';
  attribution.id = 'profile-add-search-attribution';
  attribution.textContent = 'General place search: © OpenStreetMap contributors via Nominatim. Tuvalu / Funafuti point: Geoscience Australia TUVA station.';
  searchPanel.appendChild(attribution);

  if (hostKind() !== 'ios') wrap.appendChild(searchPanel);

  const latRow = document.createElement('div');
  latRow.className = 'profile-row';
  const latLabel = document.createElement('label');
  latLabel.htmlFor = 'profile-add-lat';
  latLabel.textContent = 'Lat:';
  const latInput = document.createElement('input');
  latInput.type = 'number';
  latInput.id = 'profile-add-lat';
  latInput.className = 'profile-input profile-input-coord';
  latInput.step = 'any';
  latInput.min = '-90';
  latInput.max = '90';
  latInput.placeholder = '-23.5';
  const lonLabel = document.createElement('label');
  lonLabel.htmlFor = 'profile-add-lon';
  lonLabel.textContent = 'Lon:';
  const lonInput = document.createElement('input');
  lonInput.type = 'number';
  lonInput.id = 'profile-add-lon';
  lonInput.className = 'profile-input profile-input-coord';
  lonInput.step = 'any';
  lonInput.min = '-180';
  lonInput.max = '180';
  lonInput.placeholder = '140.0';
  const prioLabel = document.createElement('label');
  prioLabel.htmlFor = 'profile-add-priority';
  prioLabel.textContent = 'Priority:';
  const prioInput = document.createElement('input');
  prioInput.type = 'number';
  prioInput.id = 'profile-add-priority';
  prioInput.className = 'profile-input profile-input-coord';
  prioInput.step = '1';
  prioInput.min = '1';
  prioInput.max = '10';
  prioInput.value = '5';
  latRow.append(latLabel, latInput, lonLabel, lonInput, prioLabel, prioInput);

  const btnRow = document.createElement('div');
  btnRow.className = 'profile-row';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'profile-btn';
  addBtn.id = 'profile-add-btn';
  addBtn.textContent = 'Add target';
  btnRow.appendChild(addBtn);

  const errorEl = document.createElement('div');
  errorEl.className = 'profile-error';
  errorEl.id = 'profile-add-error';
  errorEl.setAttribute('role', 'alert');

  // v3 — mode-toggle handler. Hide/show the search panel; gray out
  // the inactive toggle button. The name + lat/lon row stays visible
  // in BOTH modes so the operator can preview a search result before
  // committing it.
  const setMode = (mode: 'manual' | 'search') => {
    if (mode === 'search') {
      searchPanel.hidden = false;
      modeSearchBtn.classList.add('active');
      modeManualBtn.classList.remove('active');
      searchInput.focus();
    } else {
      searchPanel.hidden = true;
      modeManualBtn.classList.add('active');
      modeSearchBtn.classList.remove('active');
    }
  };
  modeManualBtn.addEventListener('click', () => setMode('manual'));
  if (hostKind() !== 'ios') modeSearchBtn.addEventListener('click', () => setMode('search'));

  // Debounced search trigger — both the Search button click and pressing
  // Enter in the search input route through here. Debounce 1000ms (one
  // request per second per Nominatim ToS); rapid clicks coalesce into
  // one network call.
  let lastSearchAt = 0;
  let pendingSearchHandle: number | null = null;
  const runGeocodeSearch = () => {
    const q = searchInput.value.trim();
    if (q.length === 0) {
      searchStatus.textContent = 'Enter a place name above.';
      searchResults.replaceChildren();
      return;
    }
    const now = Date.now();
    const wait = Math.max(0, 1000 - (now - lastSearchAt));
    if (pendingSearchHandle !== null) window.clearTimeout(pendingSearchHandle);
    if (wait > 0) {
      searchStatus.textContent = 'Searching…';
      pendingSearchHandle = window.setTimeout(() => {
        pendingSearchHandle = null;
        void executeGeocodeSearch();
      }, wait);
    } else {
      void executeGeocodeSearch();
    }
  };

  const executeGeocodeSearch = async () => {
    const q = searchInput.value.trim();
    if (q.length === 0) return;
    lastSearchAt = Date.now();
    searchStatus.textContent = 'Searching…';
    searchResults.replaceChildren();
    searchBtn.disabled = true;
    const result = await geocode(q);
    searchBtn.disabled = false;
    if (!result.ok) {
      searchStatus.textContent = geocodeErrorMessage(result.reason, result.detail, q);
      return;
    }
    if (result.data.length === 0) {
      searchStatus.textContent =
        `No matches found for "${q}" — try a more specific name or use Manual mode.`;
      return;
    }
    searchStatus.textContent = `${result.data.length} match${result.data.length === 1 ? '' : 'es'}.`;
    renderGeocodeResults(searchResults, result.data, (picked) => {
      // Autofill lat/lon + optionally pre-fill name; switch back to
      // Manual so operator reviews before Add.
      latInput.value = picked.lat.toFixed(4);
      lonInput.value = picked.lon.toFixed(4);
      if (nameInput.value.trim().length === 0) {
        nameInput.value = picked.shortName || picked.displayName.slice(0, 80);
      }
      setMode('manual');
      // Subtle visual nudge: focus the priority field so the operator
      // tabs through the autofilled rows naturally.
      prioInput.focus();
    });
  };

  if (hostKind() !== 'ios') {
    searchBtn.addEventListener('click', runGeocodeSearch);
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runGeocodeSearch();
      }
    });
  }

  addBtn.addEventListener('click', () => {
    errorEl.textContent = '';
    const id = makePersonalTargetId(profileName);
    const result = validatePersonalTargetInput({
      id,
      profileName,
      name: nameInput.value,
      lat: Number(latInput.value),
      lon: Number(lonInput.value),
      priority: Number(prioInput.value || '5'),
    });
    if (!result.ok) {
      errorEl.textContent = ERROR_MESSAGES[result.error] ?? `Invalid input (${result.error}).`;
      return;
    }
    void handleAdd(profileName, result.target).then((feedback) => {
      if (feedback === 'ok') {
        nameInput.value = '';
        latInput.value = '';
        lonInput.value = '';
        prioInput.value = '5';
        searchInput.value = '';
        searchStatus.textContent = '';
        searchResults.replaceChildren();
      } else {
        errorEl.textContent = feedback;
      }
    });
  });

  wrap.append(nameRow, latRow, btnRow, errorEl);
  return wrap;
}

/** Render geocode result tiles. Each tile is a button that calls
 *  `onPick` with the chosen result. Operator-controlled strings
 *  (display_name, country) flow through textContent only. */
function renderGeocodeResults(
  host: HTMLElement,
  results: GeocodeResult[],
  onPick: (r: GeocodeResult) => void,
): void {
  host.replaceChildren();
  const ul = document.createElement('ul');
  ul.className = 'profile-geocode-result-list';
  for (const r of results) {
    const li = document.createElement('li');
    li.className = 'profile-geocode-result';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile-geocode-result-btn';
    const nameEl = document.createElement('span');
    nameEl.className = 'profile-geocode-result-name';
    nameEl.textContent = r.displayName.length > 110
      ? r.displayName.slice(0, 107) + '…'
      : r.displayName;
    const metaEl = document.createElement('span');
    metaEl.className = 'profile-geocode-result-meta';
    const metaParts: string[] = [];
    if (r.country) metaParts.push(r.country);
    metaParts.push(`${r.lat.toFixed(3)}, ${r.lon.toFixed(3)}`);
    metaEl.textContent = metaParts.join(' · ');
    btn.append(nameEl, metaEl);
    btn.addEventListener('click', () => onPick(r));
    li.appendChild(btn);
    ul.appendChild(li);
  }
  host.appendChild(ul);
}

function geocodeErrorMessage(
  reason: string,
  detail: string | undefined,
  query: string,
): string {
  if (reason === 'timeout') return `Search timed out for "${query}" — try again or use Manual mode.`;
  if (reason === 'network') return `Geocoding failed: network unreachable. Try again or use Manual mode.`;
  if (reason === 'http') return `Geocoding failed: ${detail ?? 'server error'}. Try again later.`;
  if (reason === 'bad_json') return `Geocoding failed: ${detail ?? 'invalid response'}.`;
  if (reason === 'empty_query') return 'Enter a place name above.';
  return `Geocoding failed: ${detail ?? reason}`;
}

/** Optimistic add: persist locally, re-render, fire API, rollback on
 *  failure. Returns 'ok' on success or a human-readable error message
 *  on rollback. */
/** Exported for the map's pin-popup "Add to my targets" footer (Jack's
 *  ask, 2026-06-11): one add pathway app-wide — optimistic local save,
 *  POST, rollback + error toast on failure (D1=B: a mid-LOS add fails
 *  honestly; the operator retries when the link returns). */
export async function handleAdd(profileName: string, target: PersonalTarget): Promise<'ok' | string> {
  if (isRosterProfile(profileName)) return 'Crew roster profiles are read-only. Add targets on your own profile.';
  const before = safeLoadProfile(profileName);
  if (!before) return 'Could not load active profile.';
  let next: Profile;
  try {
    next = addPersonalTarget(before, target);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  try {
    markProfileTargetsChanged(profileName);
    saveProfile(next);
  } catch (e) {
    return `Could not save locally: ${e instanceof Error ? e.message : String(e)}`;
  }
  rerenderCrudSection(profileName);

  const apiResult = await postProfileTarget(profileName, target);
  if (apiResult.ok) {
    showToast(
      isOpaqueProfileName(profileName)
        ? `Saved "${target.name}" — shows on the map.`
        : `Added "${target.name}" — appears on the map & queue after the next hourly update`,
      'success',
    );
    return 'ok';
  }
  // Rollback: restore the pre-mutation profile + re-render. The toast
  // tells the operator what went wrong.
  try {
    saveProfile(before);
  } catch { /* surface the network error rather than masking it */ }
  rerenderCrudSection(profileName);
  const msg = apiSyncErrorMessage(apiResult.reason, apiResult.detail);
  showToast(`Add failed: ${msg}`, 'error');
  return msg;
}

// ---------------------------------------------------------------------------
// Personal-target list (delete row per entry)
// ---------------------------------------------------------------------------

function buildPersonalList(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-crud-list';

  const h = document.createElement('h4');
  h.className = 'profile-crud-subhead';
  h.textContent = 'Your targets';
  wrap.appendChild(h);

  const profile = safeLoadProfile(profileName);
  const targets = profile?.additions ?? [];
  if (targets.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'profile-crud-empty';
    empty.textContent = 'No personal targets yet. Add one above.';
    wrap.appendChild(empty);
    return wrap;
  }

  const ul = document.createElement('ul');
  ul.className = 'profile-crud-ul';
  // Slot 8b — pull the cached shot-count map (if any) once per render so
  // each row lookup is O(1) without re-checking the outer Map.
  const counts = shotCountsByProfile.get(profileName) ?? null;
  for (const t of targets) {
    const n = counts?.get(t.id) ?? 0;
    ul.appendChild(buildPersonalRow(profileName, t, n));
  }
  wrap.appendChild(ul);
  return wrap;
}

function buildPersonalRow(
  profileName: string,
  target: PersonalTarget,
  shotCount: number,
): HTMLElement {
  // Jack 2026-06-23: when this row is the one being edited, render the inline
  // edit form in its place (the module-scope editingTargetId survives async
  // re-renders so the form stays open across a hydrate/shot-count refresh).
  if (target.id === editingTargetId) {
    return buildEditRow(profileName, target);
  }

  const li = document.createElement('li');
  li.className = 'profile-crud-row';
  li.dataset.targetId = target.id;
  li.dataset.kind = 'personal';

  const nameEl = document.createElement('span');
  nameEl.className = 'profile-crud-name';
  nameEl.textContent = target.name;

  const coordEl = document.createElement('span');
  coordEl.className = 'profile-crud-coord';
  coordEl.textContent = `${target.lat.toFixed(3)}, ${target.lon.toFixed(3)} · p${target.priority}`;

  // Slot 8b — shot-count badge. Only rendered when the operator has
  // actually shot this target at least once (count > 0). Sits between
  // the coord span and the delete button so it reads as part of the
  // target's metadata rather than a control.
  const children: HTMLElement[] = [nameEl, coordEl];
  if (shotCount > 0) {
    const badge = document.createElement('span');
    badge.className = 'profile-crud-shot-badge';
    badge.textContent = `✓ ${shotCount}`;
    badge.title = `Shot ${shotCount} time${shotCount === 1 ? '' : 's'}`;
    children.push(badge);
  }

  // Edit — opens the inline form in place (Jack's "fix a longitude typo" ask).
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'profile-btn profile-crud-btn';
  editBtn.textContent = 'Edit';
  editBtn.addEventListener('click', () => {
    editingTargetId = target.id;
    rerenderCrudSection(profileName);
  });
  children.push(editBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'profile-btn danger profile-crud-btn';
  delBtn.textContent = 'Delete';
  delBtn.addEventListener('click', () => {
    void handleDelete(profileName, target);
  });
  children.push(delBtn);

  li.append(...children);
  return li;
}

// ---------------------------------------------------------------------------
// Inline edit (Jack 2026-06-23). One target id is "open" at a time, tracked at
// module scope so the form survives async re-renders (hydrate / shot-count).
// ---------------------------------------------------------------------------

/** The personal-target id currently open in the inline edit form, or null. */
let editingTargetId: string | null = null;

/** Deep-link entry point from the map popup's Edit button (review R11-edit).
 *  Opens the inline edit form for `targetId`. The caller (main.ts's
 *  opd-edit-target listener) has already switched to the Profile tab + rendered
 *  the pane; if the CRUD section isn't mounted yet, setting the flag is enough
 *  — the next buildPersonalRow honors it. */
export function openEditTargetForm(profileName: string, targetId: string): void {
  editingTargetId = targetId;
  rerenderCrudSection(profileName);
  // Best-effort: scroll the freshly-opened editor into view. Ids are
  // regex-restricted (no quotes), so the quoted selector is injection-safe.
  const row = document.querySelector(`[data-target-id="${targetId}"][data-kind="personal-edit"]`);
  if (row instanceof HTMLElement) row.scrollIntoView({ block: 'center' });
}

/** Build the inline edit form for one personal target. Pre-fills the four
 *  editable fields; id + createdAt are preserved untouched (review R3-edit). */
function buildEditRow(profileName: string, target: PersonalTarget): HTMLElement {
  const li = document.createElement('li');
  // NOT .profile-crud-row (that is horizontal flex and would cram the four
  // fields + Save/Cancel onto one line, pushing the buttons off a narrow iPad).
  // .profile-crud-row-editing stacks vertically with an accent border.
  li.className = 'profile-crud-row-editing';
  li.dataset.targetId = target.id;
  li.dataset.kind = 'personal-edit';

  const sfx = target.id.slice(-8);
  const mkField = (
    labelText: string,
    idAttr: string,
    value: string,
    type: string,
    attrs: Record<string, string | number> = {},
  ): { row: HTMLElement; input: HTMLInputElement } => {
    const row = document.createElement('div');
    row.className = 'profile-row';
    const label = document.createElement('label');
    label.htmlFor = idAttr;
    label.textContent = labelText;
    const input = document.createElement('input');
    input.type = type;
    input.id = idAttr;
    input.className = 'profile-input';
    input.value = value;
    for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, String(v));
    row.append(label, input);
    return { row, input };
  };

  const name = mkField('Name:', `profile-edit-name-${sfx}`, target.name, 'text', { maxlength: 200, autocomplete: 'off' });
  const lat = mkField('Lat:', `profile-edit-lat-${sfx}`, String(target.lat), 'number', { step: 'any', min: -90, max: 90 });
  const lon = mkField('Lon:', `profile-edit-lon-${sfx}`, String(target.lon), 'number', { step: 'any', min: -180, max: 180 });
  const prio = mkField('Priority:', `profile-edit-priority-${sfx}`, String(target.priority), 'number', { step: 1, min: 1, max: 10 });

  const errorEl = document.createElement('div');
  errorEl.className = 'profile-error';
  errorEl.setAttribute('role', 'alert');

  const btnRow = document.createElement('div');
  btnRow.className = 'profile-row';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'profile-btn';
  saveBtn.textContent = 'Save';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'profile-btn profile-crud-btn';
  cancelBtn.textContent = 'Cancel';
  btnRow.append(saveBtn, cancelBtn);

  cancelBtn.addEventListener('click', () => {
    editingTargetId = null;
    rerenderCrudSection(profileName);
  });

  saveBtn.addEventListener('click', () => {
    errorEl.textContent = '';
    // Preserve id + createdAt; only name/lat/lon/priority are editable (R3-edit).
    const result = validatePersonalTargetInput({
      id: target.id,
      profileName,
      name: name.input.value,
      lat: Number(lat.input.value),
      lon: Number(lon.input.value),
      priority: Number(prio.input.value || String(target.priority)),
      createdAt: target.createdAt,
    });
    if (!result.ok) {
      errorEl.textContent = ERROR_MESSAGES[result.error] ?? `Invalid input (${result.error}).`;
      return;
    }
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    void handleEdit(profileName, result.target).then((feedback) => {
      // Early local failures in handleEdit (profile failed to load, id vanished
      // locally) return WITHOUT re-rendering — re-enable the form + surface the
      // reason so it isn't stuck with greyed-out buttons (Codex review). After a
      // network failure handleEdit rebuilds the section, so saveBtn is detached
      // and this is a harmless no-op.
      if (feedback !== 'ok' && saveBtn.isConnected) {
        errorEl.textContent = feedback;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });
  });

  li.append(name.row, lat.row, lon.row, prio.row, errorEl, btnRow);
  return li;
}

/** Optimistic edit (Jack 2026-06-23). The server has no single-target UPDATE
 *  verb — POST 409s on a duplicate id — so we GET the FRESH server list, swap
 *  the one target by id, and PUT the whole list back. Fetching fresh first
 *  means a concurrent add/edit from ANOTHER device survives our write rather
 *  than being clobbered by a stale local snapshot (review R1-edit). Local is
 *  updated optimistically and rolled back surgically on any failure.
 *
 *  KNOWN LIMIT (accepted for v1): the Worker PUT is an unconditional replace
 *  (no ETag/If-Match), so two devices editing the SAME profile within the
 *  ~tens-of-ms GET→PUT window can still last-write-wins each other. With a
 *  4-person crew each on their own profile this is rare, and it is no weaker
 *  than the existing add/delete surface. Full optimistic-concurrency control
 *  would need server-side CAS — out of scope for "fix a longitude typo". */
export async function handleEdit(profileName: string, edited: PersonalTarget): Promise<'ok' | string> {
  const before = safeLoadProfile(profileName);
  if (!before) return 'Could not load active profile.';

  let next: Profile;
  try {
    next = updatePersonalTarget(before, edited); // throws if id vanished locally (R2-edit)
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  try {
    markProfileTargetsChanged(profileName);
    saveProfile(next);
  } catch (e) {
    return `Could not save locally: ${e instanceof Error ? e.message : String(e)}`;
  }
  editingTargetId = null;
  rerenderCrudSection(profileName);

  // Fresh-GET → apply by id → PUT whole list (review R1-edit).
  const serverList = await getProfileTargets(profileName);
  if (!serverList.ok) {
    return rollbackEdit(profileName, before, edited, apiSyncErrorMessage(serverList.reason, serverList.detail));
  }
  const idx = serverList.data.targets.findIndex((t) => t.id === edited.id);
  if (idx === -1) {
    // Deleted on another device — honest failure, not a silent re-create.
    return rollbackEdit(profileName, before, edited, 'target no longer on the server (deleted on another device?)');
  }
  const mergedList = serverList.data.targets.slice();
  mergedList[idx] = edited;
  const put = await putProfileTargets(profileName, mergedList);
  if (put.ok) {
    showToast(
      isOpaqueProfileName(profileName)
        ? `Saved "${edited.name}" — shows on the map.`
        : `Updated "${edited.name}" — map & queue refresh on the next hourly update`,
      'success',
    );
    return 'ok';
  }
  return rollbackEdit(profileName, before, edited, apiSyncErrorMessage(put.reason, put.detail));
}

/** Surgical rollback: restore ONLY the edited target to its pre-edit state
 *  (Codex review). We reload the CURRENT profile — it may have changed locally
 *  while the request was in flight (a concurrent add/delete) — and revert just
 *  that one target, leaving everything else untouched. If the target was
 *  deleted meanwhile, we leave it deleted. Then re-render + toast. */
function rollbackEdit(profileName: string, before: Profile, edited: PersonalTarget, msg: string): string {
  const original = before.additions.find((t) => t.id === edited.id);
  const current = safeLoadProfile(profileName);
  if (current && original) {
    const idx = current.additions.findIndex((t) => t.id === edited.id);
    if (idx !== -1) {
      const restored = current.additions.slice();
      restored[idx] = original;
      try {
        saveProfile({ ...current, additions: restored });
      } catch {
        /* surface the network error, not the save failure */
      }
    }
  }
  rerenderCrudSection(profileName);
  showToast(`Edit failed: ${msg}`, 'error');
  return msg;
}

/** Optimistic delete: persist locally, re-render, fire API, rollback on
 *  failure. The Worker's DELETE is idempotent (missing id → 200) so a
 *  successful return after a stale-cache miss is benign. */
async function handleDelete(profileName: string, target: PersonalTarget): Promise<void> {
  const before = safeLoadProfile(profileName);
  if (!before) return;
  const next = removePersonalTarget(before, target.id);
  if (next === before) return; // already absent locally
  try {
    markProfileTargetsChanged(profileName);
    saveProfile(next);
  } catch (e) {
    showToast(`Delete failed locally: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return;
  }
  rerenderCrudSection(profileName);

  const apiResult = await deleteProfileTarget(profileName, target.id);
  if (apiResult.ok) {
    markProfileTargetsChanged(profileName);
    // Another tab can hydrate the old server list while this DELETE waits.
    // The receipt confirms this ID is gone; remove only that ID again from
    // the latest local profile, preserving every unrelated intervening edit.
    const latest = safeLoadProfile(profileName);
    if (latest) {
      const confirmed = removePersonalTarget(latest, target.id);
      if (confirmed !== latest) {
        try { saveProfile(confirmed); }
        catch {
          showToast('Deleted on the server, but could not update this device’s saved copy. Reload and retry locally.', 'warn');
          return;
        }
        if (editingTargetId === null) rerenderCrudSection(profileName);
      }
    }
    showToast(`Deleted "${target.name}"`, 'success');
    return;
  }
  // Rollback
  try {
    saveProfile(before);
  } catch { /* swallow — surface the network error */ }
  rerenderCrudSection(profileName);
  showToast(`Delete failed: ${apiSyncErrorMessage(apiResult.reason, apiResult.detail)}`, 'error');
}

// ---------------------------------------------------------------------------
// Curated-removed toggle. v1 surface: an input box + chip list. We don't
// know the curated catalog client-side (the frontend only sees scored
// passes), so we expose the raw id-string interface rather than a per-row
// toggle UI. Slot 5's manifest dual-source will eventually expose a curated
// list the operator can click; for v1, this is a power-user surface that
// matches what the daemon multiplexer (slot 4) already consumes.
// ---------------------------------------------------------------------------

function buildCuratedRemovedSection(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-crud-curated';

  const h = document.createElement('h4');
  h.className = 'profile-crud-subhead';
  h.textContent = 'Hidden curated targets';
  wrap.appendChild(h);

  const desc = document.createElement('p');
  desc.className = 'profile-crud-empty';
  desc.textContent = isRosterProfile(profileName)
    ? 'Exclude curated targets from your scored view. Type to search by name and pick a match to hide it. A crew roster profile keeps the hide on this device only. Restore brings it back.'
    : 'Exclude curated targets from your scored view. Type to search by name and pick a match to hide it. The hide is saved to your profile, so every signed-in device drops it, and the generator removes it from the published queue the next time it runs. Restore brings it back everywhere.';
  wrap.appendChild(desc);

  // v3 — typeahead UI (Anil 2026-05-26). Replaces the paste-exact-id
  // input as the primary surface; the paste-id flow stays below as a
  // fallback for catalog-fetch failures.
  wrap.appendChild(buildCuratedTypeahead(profileName));

  // Chip list of currently-hidden ids + summary count.
  const profile = safeLoadProfile(profileName);
  const removed = profile?.removedCuratedIds ?? [];

  const count = document.createElement('p');
  count.className = 'profile-crud-count';
  count.id = 'profile-curated-count';
  count.textContent = `${removed.length} curated target${removed.length === 1 ? '' : 's'} hidden`;
  wrap.appendChild(count);

  if (removed.length > 0) {
    const list = document.createElement('ul');
    list.className = 'profile-crud-ul profile-crud-chiplist';
    for (const id of removed) {
      list.appendChild(buildRemovedChip(profileName, id));
    }
    wrap.appendChild(list);
  }

  // Paste-exact-id fallback. Kept (spec preference) so an operator
  // isn't stuck if a NASA tile flake takes down the catalog fetch — the
  // daemon multiplexer reads removedCuratedIds regardless of how the
  // id got in there, so this path stays correct.
  wrap.appendChild(buildPasteIdFallback(profileName));

  return wrap;
}

/** v3 — Component C: curated-catalog typeahead. Input + results dropdown
 *  populated on each keystroke (debounced 200ms). Click a result → adds
 *  to removedCuratedIds + rerenders the CRUD section. Result tiles show
 *  name, id pill, region/category, and an "(already hidden)" indicator
 *  for ids already in removedCuratedIds (click is a no-op in that case).
 *  Substring + case-insensitive match against `target.name` AND
 *  `target.id` so operators can keep using partial ids if they prefer.
 *
 *  Fetch lifecycle:
 *    - first call kicks off ensureCatalogLoaded() (async, non-blocking)
 *    - while pending, results pane shows "Loading curated catalog…"
 *    - on success, cachedCuratedTargets populates + results render
 *    - on failure, the paste-id fallback below the chip list stays the
 *      operator's escape hatch; the typeahead shows
 *      "Curated catalog unavailable — use Or paste an exact id below."
 */
function buildCuratedTypeahead(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-curated-typeahead';
  wrap.id = 'profile-curated-typeahead';

  const inputRow = document.createElement('div');
  inputRow.className = 'profile-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'profile-curated-search';
  input.className = 'profile-input';
  input.placeholder = 'Search curated targets (e.g., aurora, etna)';
  input.autocomplete = 'off';
  input.spellcheck = false;
  inputRow.appendChild(input);
  wrap.appendChild(inputRow);

  const results = document.createElement('div');
  results.className = 'profile-curated-results';
  results.id = 'profile-curated-results';
  wrap.appendChild(results);

  // Initial empty-state hint.
  renderTypeaheadEmpty(results);

  // Wire the search. Debounce keystrokes at 200ms — fast enough that
  // the operator's intent ("they typed all 4 letters") gets reflected,
  // slow enough that holding down Backspace doesn't shred the result
  // pane mid-render. Cache-only after the first fetch resolves; no
  // network beyond ensureCatalogLoaded().
  let debounceHandle: number | null = null;
  const runSearch = () => {
    const q = input.value.trim();
    if (q.length === 0) {
      renderTypeaheadEmpty(results);
      return;
    }
    if (cachedCuratedTargets === null) {
      renderTypeaheadLoading(results);
      return;
    }
    if (curatedFetchFailed && cachedCuratedTargets.length === 0) {
      renderTypeaheadFetchFailed(results);
      return;
    }
    const matches = searchCuratedTargets(cachedCuratedTargets, q, 8);
    renderTypeaheadResults(results, matches, q, profileName);
  };

  input.addEventListener('input', () => {
    if (debounceHandle !== null) window.clearTimeout(debounceHandle);
    debounceHandle = window.setTimeout(runSearch, 200);
  });

  // Kick off the catalog fetch on first mount per session. ensureCatalog
  // returns the cached array if already loaded; otherwise it fetches once,
  // memoizes, and re-runs the current search so the operator's
  // already-typed query immediately reflects the just-arrived catalog.
  void ensureCatalogLoaded().then(() => {
    // If the operator typed before the fetch resolved, re-run the search
    // now that we have data.
    if (input.value.trim().length > 0) runSearch();
    else if (curatedFetchFailed && cachedCuratedTargets?.length === 0) {
      renderTypeaheadFetchFailed(results);
    }
  });

  return wrap;
}

/** Pure: filter curated targets by substring + return up to `limit`
 *  matches. Match priority: name-match before id-match; within each,
 *  preserve catalog order (curated tier ordering already prioritizes
 *  the high-value targets). Case-insensitive. Operator-controlled `q`
 *  is never interpolated into a selector or regex. */
export function searchCuratedTargets(
  catalog: CuratedTarget[],
  q: string,
  limit: number,
): CuratedTarget[] {
  const needle = q.toLowerCase();
  if (needle.length === 0) return [];
  const nameMatches: CuratedTarget[] = [];
  const idMatches: CuratedTarget[] = [];
  for (const t of catalog) {
    if (t.name.toLowerCase().includes(needle)) {
      nameMatches.push(t);
    } else if (t.id.toLowerCase().includes(needle)) {
      idMatches.push(t);
    }
    if (nameMatches.length + idMatches.length >= limit * 2) break;
  }
  return [...nameMatches, ...idMatches].slice(0, limit);
}

function renderTypeaheadEmpty(host: HTMLElement): void {
  host.replaceChildren();
  const p = document.createElement('p');
  p.className = 'profile-crud-empty';
  p.textContent = 'Type to search curated targets.';
  host.appendChild(p);
}

function renderTypeaheadLoading(host: HTMLElement): void {
  host.replaceChildren();
  const p = document.createElement('p');
  p.className = 'profile-crud-empty';
  p.textContent = 'Loading curated catalog…';
  host.appendChild(p);
}

function renderTypeaheadFetchFailed(host: HTMLElement): void {
  host.replaceChildren();
  const p = document.createElement('p');
  p.className = 'profile-error';
  p.textContent = 'Curated catalog unavailable — use "Or paste an exact id" below.';
  host.appendChild(p);
}

function renderTypeaheadResults(
  host: HTMLElement,
  matches: CuratedTarget[],
  query: string,
  profileName: string,
): void {
  host.replaceChildren();
  if (matches.length === 0) {
    const p = document.createElement('p');
    p.className = 'profile-crud-empty';
    p.textContent = `No curated targets match "${query}".`;
    host.appendChild(p);
    return;
  }
  const profile = safeLoadProfile(profileName);
  const alreadyHidden = new Set(profile?.removedCuratedIds ?? []);
  const ul = document.createElement('ul');
  ul.className = 'profile-curated-result-list';
  for (const t of matches) {
    ul.appendChild(buildTypeaheadResult(profileName, t, alreadyHidden.has(t.id)));
  }
  host.appendChild(ul);
}

function buildTypeaheadResult(
  profileName: string,
  target: CuratedTarget,
  alreadyHidden: boolean,
): HTMLElement {
  const li = document.createElement('li');
  li.className = 'profile-curated-result';
  li.dataset.curatedId = target.id;
  if (alreadyHidden) li.classList.add('already-hidden');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'profile-curated-result-btn';
  btn.disabled = alreadyHidden;

  const nameEl = document.createElement('span');
  nameEl.className = 'profile-curated-result-name';
  nameEl.textContent = target.name;

  const idEl = document.createElement('code');
  idEl.className = 'profile-curated-result-id';
  idEl.textContent = target.id;

  // Region/category subtext (best-effort — both fields are optional in
  // the schema; older targets.json snapshots may not include them).
  const meta = document.createElement('span');
  meta.className = 'profile-curated-result-meta';
  const parts: string[] = [];
  if (target.category) parts.push(target.category);
  if (target.notes) parts.push(target.notes.slice(0, 80));
  if (parts.length > 0) meta.textContent = parts.join(' · ');

  const indicator = document.createElement('span');
  indicator.className = 'profile-curated-result-indicator';
  indicator.textContent = alreadyHidden ? '(already hidden)' : 'Hide';

  btn.append(nameEl, idEl, meta, indicator);

  if (!alreadyHidden) {
    btn.addEventListener('click', () => {
      void handleToggleCurated(profileName, target.id, true);
    });
  }

  li.appendChild(btn);
  return li;
}

/** Paste-exact-id fallback. Kept (spec preference) so an operator isn't
 *  stuck if the catalog fetch fails. Compact: collapsed-by-default
 *  details block so it doesn't visually compete with the typeahead. */
function buildPasteIdFallback(profileName: string): HTMLElement {
  const details = document.createElement('details');
  details.className = 'profile-curated-paste-fallback';
  details.id = 'profile-curated-paste-fallback';

  const summary = document.createElement('summary');
  summary.textContent = 'Or paste an exact id';
  details.appendChild(summary);

  const row = document.createElement('div');
  row.className = 'profile-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'profile-curated-input';
  input.className = 'profile-input';
  input.placeholder = 'curated target id (e.g., aurora-scandinavia)';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'profile-btn';
  btn.id = 'profile-curated-hide-btn';
  btn.textContent = 'Hide';
  row.append(input, btn);
  details.appendChild(row);

  const errEl = document.createElement('div');
  errEl.className = 'profile-error';
  errEl.id = 'profile-curated-error';
  errEl.setAttribute('role', 'alert');
  details.appendChild(errEl);

  btn.addEventListener('click', () => {
    errEl.textContent = '';
    const id = (input.value || '').trim();
    if (!id) {
      errEl.textContent = 'Enter a curated target id.';
      return;
    }
    if (id.length > 64 || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      errEl.textContent = 'Curated id must be lowercase a-z, 0-9, hyphen.';
      return;
    }
    void handleToggleCurated(profileName, id, true);
    input.value = '';
  });

  return details;
}

/** Lazy-load the curated catalog. Memoizes the in-flight Promise so
 *  concurrent calls from multiple typeahead instances (multi-tab during
 *  testing) share a single fetch. On failure, sets `curatedFetchFailed`
 *  + leaves the cache as [] so the next caller short-circuits to the
 *  fallback UI. */
export async function ensureCatalogLoaded(
  manifestOverride?: Manifest | null,
): Promise<CuratedTarget[]> {
  if (cachedCuratedTargets !== null) return cachedCuratedTargets;
  if (curatedFetchInFlight) return curatedFetchInFlight;
  const manifest = manifestOverride ?? getCurrentManifest();
  if (!manifest) {
    // No manifest available yet — cold boot / first launch with no
    // snapshot. Defer: leave cache null so the next call (typically
    // after refresh() resolves) tries again.
    return [];
  }
  curatedFetchInFlight = fetchCuratedTargets(manifest)
    .then((targets) => {
      cachedCuratedTargets = targets;
      curatedFetchFailed = targets.length === 0;
      return targets;
    })
    .catch((e) => {
      console.warn('profile-crud: curated catalog fetch failed:', e);
      cachedCuratedTargets = [];
      curatedFetchFailed = true;
      return [];
    })
    .finally(() => {
      curatedFetchInFlight = null;
    });
  return curatedFetchInFlight;
}

function buildRemovedChip(profileName: string, id: string): HTMLElement {
  const li = document.createElement('li');
  li.className = 'profile-crud-row profile-crud-chip';
  li.dataset.curatedId = id;
  li.dataset.kind = 'curated';

  const idEl = document.createElement('code');
  idEl.className = 'profile-crud-name';
  idEl.textContent = id;

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'profile-btn profile-crud-btn';
  restoreBtn.textContent = 'Restore';
  restoreBtn.addEventListener('click', () => {
    void handleToggleCurated(profileName, id, false);
  });

  li.append(idEl, restoreBtn);
  return li;
}

/** Toggle a curated id's removed-state. `intendedHide=true` means
 *  the operator just clicked Hide; `false` means Restore. The local
 *  list changes immediately. The same list is PUT to the profile API
 *  so the generator and other devices pick it up. A failed PUT keeps
 *  the local list. The next hydrate retries when this device's stamp
 *  is newer than the server copy. */
async function handleToggleCurated(
  profileName: string,
  curatedId: string,
  intendedHide: boolean,
): Promise<void> {
  const before = safeLoadProfile(profileName);
  if (!before) return;
  const currentlyRemoved = before.removedCuratedIds.includes(curatedId);
  if (intendedHide && currentlyRemoved) {
    rerenderCrudSection(profileName);
    return;
  }
  if (!intendedHide && !currentlyRemoved) {
    rerenderCrudSection(profileName);
    return;
  }
  const updatedAt = new Date().toISOString();
  const next = { ...toggleCuratedRemoved(before, curatedId), removedCuratedUpdatedAt: updatedAt };
  try {
    saveProfile(next);
  } catch (e) {
    showToast(`Save failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return;
  }
  rerenderCrudSection(profileName);
  const settled = isRosterProfile(profileName)
    || (await putRemovedCuratedIds(profileName, next.removedCuratedIds, updatedAt)).ok;
  showToast(
    settled
      ? (intendedHide ? `Hid curated "${curatedId}"` : `Restored curated "${curatedId}"`)
      : 'Saved on this device. Other devices update once the profile syncs.',
    settled ? 'success' : 'warn',
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeLoadProfile(name: string): Profile | null {
  if (!isValidProfileName(name)) return null;
  try {
    return loadProfile(name);
  } catch {
    return null;
  }
}

function apiSyncErrorMessage(reason: string, detail?: string): string {
  if (reason === 'authentication') return 'Google sign-in expired; reload and sign in again';
  if (reason === 'network') return 'network unreachable; try again when connected';
  if (reason === 'validation') return `server rejected (${detail ?? 'invalid'})`;
  if (reason === 'http') return `server error (${detail ?? 'http'})`;
  return detail ?? reason;
}

// ---------------------------------------------------------------------------
// Slot 9 — CSV import. File picker + paste textarea + preview + bulk POST.
// ---------------------------------------------------------------------------

/** Build the CSV import section. Layout:
 *    - File input (.csv) + paste textarea
 *    - Preview button
 *    - Preview area: "N valid, M errors" + scrollable error list
 *    - Import / Cancel buttons (Import disabled when valid.length === 0)
 *
 *  No fancy table virtualisation — operators rarely paste 5000+ rows,
 *  and a scrollable container handles the rare big paste.
 */
export function buildCsvImportSection(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-crud-csv';
  wrap.id = 'profile-csv-import';

  const h = document.createElement('h4');
  h.className = 'profile-crud-subhead';
  h.textContent = 'Bulk import from CSV';
  wrap.appendChild(h);

  const desc = document.createElement('p');
  desc.className = 'profile-crud-empty';
  desc.textContent = 'Paste a CSV (name,lat,lon[,priority]) or choose a .csv file. Preview shows which rows will import.';
  wrap.appendChild(desc);

  // File picker
  const fileRow = document.createElement('div');
  fileRow.className = 'profile-row';
  const fileLabel = document.createElement('label');
  fileLabel.htmlFor = 'profile-csv-file';
  fileLabel.textContent = 'CSV file:';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.id = 'profile-csv-file';
  fileInput.accept = '.csv,text/csv';
  fileRow.append(fileLabel, fileInput);
  wrap.appendChild(fileRow);

  // Paste textarea
  const taRow = document.createElement('div');
  taRow.className = 'profile-row';
  const taLabel = document.createElement('label');
  taLabel.htmlFor = 'profile-csv-paste';
  taLabel.textContent = 'Or paste:';
  const ta = document.createElement('textarea');
  ta.id = 'profile-csv-paste';
  ta.className = 'profile-input';
  ta.rows = 6;
  ta.placeholder = 'name,lat,lon,priority\nBoston Aerial,42.3601,-71.0589,8';
  ta.spellcheck = false;
  taRow.append(taLabel, ta);
  wrap.appendChild(taRow);

  // Preview button + import / cancel buttons (Import disabled by default)
  const btnRow = document.createElement('div');
  btnRow.className = 'profile-row';
  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'profile-btn';
  previewBtn.id = 'profile-csv-preview-btn';
  previewBtn.textContent = 'Preview';
  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.className = 'profile-btn';
  importBtn.id = 'profile-csv-import-btn';
  importBtn.textContent = 'Import';
  importBtn.disabled = true;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'profile-btn';
  cancelBtn.id = 'profile-csv-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.disabled = true;
  btnRow.append(previewBtn, importBtn, cancelBtn);
  wrap.appendChild(btnRow);

  // Preview area — populated lazily after Preview click
  const previewArea = document.createElement('div');
  previewArea.className = 'profile-csv-preview';
  previewArea.id = 'profile-csv-preview-area';
  wrap.appendChild(previewArea);

  // Mutable closure-state: the most recent parse result (set on Preview,
  // consumed on Import). Reset on Cancel and after a successful import.
  let lastParse: ParseTargetCsvResult | null = null;

  const resetPreview = () => {
    lastParse = null;
    previewArea.replaceChildren();
    importBtn.disabled = true;
    cancelBtn.disabled = true;
    importBtn.textContent = 'Import';
  };

  // File reader: when the operator picks a file, slurp its text into the
  // textarea so they can still see / edit before previewing.
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      ta.value = typeof reader.result === 'string' ? reader.result : '';
      resetPreview();
    };
    reader.onerror = () => {
      showToast(`Could not read file: ${reader.error?.message ?? 'unknown'}`, 'error');
    };
    reader.readAsText(file);
  });

  previewBtn.addEventListener('click', () => {
    const parsed = parseTargetCsv(ta.value);
    lastParse = parsed;
    renderPreview(previewArea, parsed);
    const hasValid = parsed.valid.length > 0 && !parsed.topLevelError;
    importBtn.disabled = !hasValid;
    cancelBtn.disabled = false;
    if (hasValid) {
      importBtn.textContent = `Import ${parsed.valid.length} valid`;
    } else {
      importBtn.textContent = 'Import';
    }
  });

  cancelBtn.addEventListener('click', () => {
    resetPreview();
  });

  importBtn.addEventListener('click', () => {
    if (!lastParse || lastParse.valid.length === 0) return;
    importBtn.disabled = true;
    cancelBtn.disabled = true;
    void handleCsvImport(profileName, lastParse.valid).then(() => {
      ta.value = '';
      fileInput.value = '';
      resetPreview();
    });
  });

  return wrap;
}

/** Render the parse result into the preview area. Shows "N valid, M
 *  errors" + the error rows in a scrollable container. The valid rows
 *  are summarised (count) — we trust the operator paste matches their
 *  spreadsheet; surfacing the errors is what they actually need to triage.
 *
 *  All operator-controlled strings (raw row content, error codes) go
 *  through textContent — never innerHTML. */
function renderPreview(host: HTMLElement, parsed: ParseTargetCsvResult): void {
  host.replaceChildren();

  if (parsed.topLevelError) {
    const err = document.createElement('div');
    err.className = 'profile-error';
    err.textContent = ERROR_MESSAGES[parsed.topLevelError.code]
      ?? `CSV header is invalid (${parsed.topLevelError.code}).`;
    host.appendChild(err);
    return;
  }

  const summary = document.createElement('p');
  summary.className = 'profile-csv-summary';
  summary.textContent = `${parsed.valid.length} valid, ${parsed.errors.length} errors`;
  host.appendChild(summary);

  if (parsed.valid.length === 0 && parsed.errors.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'profile-crud-empty';
    empty.textContent = 'No rows found. Paste a CSV with a header row.';
    host.appendChild(empty);
    return;
  }

  if (parsed.valid.length === 0) {
    const hint = document.createElement('p');
    hint.className = 'profile-error';
    hint.textContent = 'Fix the errors and re-paste.';
    host.appendChild(hint);
  }

  if (parsed.errors.length > 0) {
    const errH = document.createElement('h5');
    errH.className = 'profile-crud-subhead';
    errH.textContent = 'Errors';
    host.appendChild(errH);

    const errList = document.createElement('ul');
    errList.className = 'profile-csv-errors';
    for (const e of parsed.errors) {
      const li = document.createElement('li');
      li.className = 'profile-csv-error-row';
      const lineEl = document.createElement('span');
      lineEl.className = 'profile-csv-error-line';
      lineEl.textContent = `Line ${e.line}: `;
      const codeEl = document.createElement('span');
      codeEl.className = 'profile-csv-error-code';
      codeEl.textContent = ERROR_MESSAGES[e.code] ?? e.code;
      const rawEl = document.createElement('code');
      rawEl.className = 'profile-csv-error-raw';
      rawEl.textContent = e.raw;
      li.append(lineEl, codeEl, document.createElement('br'), rawEl);
      errList.appendChild(li);
    }
    host.appendChild(errList);
  }
}

/** Optimistic bulk-import flow. Builds PersonalTarget objects from the
 *  parsed valid rows, adds them all to local profile, then fires
 *  per-row POSTs in parallel via Promise.allSettled. Per-row failures
 *  roll back ONLY the failed rows — successful rows stay persisted.
 *
 *  This is the slot 9 "transactional preview" flow with partial-success
 *  semantics: operator sees one summary toast at the end, but the
 *  on-disk state matches what the server actually accepted. */
async function handleCsvImport(profileName: string, valid: ParsedValidRow[]): Promise<void> {
  const before = safeLoadProfile(profileName);
  if (!before) {
    showToast('Could not load active profile.', 'error');
    return;
  }

  // Mint id + createdAt for each row. We do this once here so the local
  // copy and the POST body carry the same identifiers (no drift).
  const stamp = new Date().toISOString();
  const targets: PersonalTarget[] = [];
  for (const row of valid) {
    const id = makePersonalTargetId(profileName);
    const validated = validatePersonalTargetInput({
      id,
      profileName,
      name: row.name,
      lat: row.lat,
      lon: row.lon,
      priority: row.priority,
      createdAt: stamp,
    });
    if (!validated.ok) {
      // Shouldn't happen — the parser already ran the same validator. But
      // guard defensively rather than POSTing a malformed row.
      showToast(`Skipped a row that re-failed validation (${validated.error}).`, 'warn');
      continue;
    }
    targets.push(validated.target);
  }

  if (targets.length === 0) {
    showToast('No importable rows after re-validation.', 'warn');
    return;
  }

  // Optimistic local apply
  let optimistic: Profile;
  try {
    optimistic = addPersonalTargetsBatch(before, targets);
    markProfileTargetsChanged(profileName);
    saveProfile(optimistic);
  } catch (e) {
    showToast(`Could not save locally: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return;
  }
  rerenderCrudSection(profileName);

  // Fire all POSTs in parallel.
  const settled = await Promise.allSettled(
    targets.map((t) => postProfileTarget(profileName, t)),
  );

  // Tally outcomes
  const failedIds: string[] = [];
  let okCount = 0;
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i]!;
    const t = targets[i]!;
    if (s.status === 'fulfilled' && s.value.ok) {
      okCount += 1;
      continue;
    }
    failedIds.push(t.id);
  }

  if (failedIds.length === 0) {
    const summary = `Imported ${okCount} target${okCount === 1 ? '' : 's'}`;
    showToast(
      isOpaqueProfileName(profileName)
        ? `${summary} — saved and shown on the map.`
        : `${summary} — they appear on the map & queue after the next hourly update.`,
      'success',
    );
    return;
  }

  // Roll back ONLY the failed rows. Re-load (don't reuse `optimistic`)
  // in case another tab mutated the profile mid-flight.
  const current = safeLoadProfile(profileName);
  if (!current) {
    showToast(
      `Imported ${okCount}, ${failedIds.length} failed (could not reload profile to roll back).`,
      'error',
    );
    return;
  }
  const failedSet = new Set(failedIds);
  const reconciled: Profile = {
    ...current,
    additions: current.additions.filter((t) => !failedSet.has(t.id)),
  };
  try {
    saveProfile(reconciled);
  } catch {
    // Surface the network failure, not the save failure.
  }
  rerenderCrudSection(profileName);
  showToast(
    `Imported ${okCount}, ${failedIds.length} failed.`,
    okCount > 0 ? 'warn' : 'error',
  );
}

// ---------------------------------------------------------------------------
// Slot 10 — JSON export / import section.
//
// Operator gets two buttons + a file picker:
//   - Export → downloads `{profileName}-profile.json`
//   - Import → file picker → preview (target count + warnings) →
//     Replace personal targets / Cancel
//
// The Replace path calls `putProfileTargets` (slot 6's API client) to
// REPLACE the entire server-side list. Local profile gets the imported
// `additions`, `removedCuratedIds`, `distanceThresholdKm` adopted but
// keeps the current profile's `name` (cross-profile imports merge by
// design — operator can copy Jack's targets into Anil's profile).
// ---------------------------------------------------------------------------

/** Per-import-error human-readable copy. Keyed by `ImportResult.code`. */
const IMPORT_ERROR_MESSAGES: Record<string, string> = {
  malformed_json: 'File is not valid JSON',
  wrong_format: 'Not an orbit-photo-director profile export',
  future_schema: 'This export was made by a newer app version',
  missing_schema_version: 'Export envelope is missing schemaVersion',
  missing_profile: 'Export envelope is missing the profile object',
  invalid_profile_name: 'Imported profile name is invalid',
  migration_failed: 'Could not migrate older schema to current version',
};

/** Build the JSON IO section. Layout:
 *    - Export button
 *    - Import file input (.json,application/json)
 *    - Preview area (target count, warnings, validation errors)
 *    - Replace personal targets / Cancel buttons
 */
export function buildJsonIoSection(profileName: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'profile-crud-jsonio';
  wrap.id = 'profile-json-io';

  const h = document.createElement('h4');
  h.className = 'profile-crud-subhead';
  h.textContent = 'Backup / Restore (JSON)';
  wrap.appendChild(h);

  const desc = document.createElement('p');
  desc.className = 'profile-crud-empty';
  desc.textContent = 'Export your profile as JSON for backup or transfer. Import replaces all personal targets on this profile.';
  wrap.appendChild(desc);

  // Export row
  const exportRow = document.createElement('div');
  exportRow.className = 'profile-row';
  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'profile-btn';
  exportBtn.id = 'profile-export-btn';
  exportBtn.textContent = 'Export profile';
  exportRow.appendChild(exportBtn);
  wrap.appendChild(exportRow);

  // Import row
  const importRow = document.createElement('div');
  importRow.className = 'profile-row';
  const importLabel = document.createElement('label');
  importLabel.htmlFor = 'profile-import-file';
  importLabel.textContent = 'Import file:';
  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.id = 'profile-import-file';
  importInput.accept = '.json,application/json';
  importRow.append(importLabel, importInput);
  wrap.appendChild(importRow);

  // Preview area
  const previewArea = document.createElement('div');
  previewArea.className = 'profile-json-preview';
  previewArea.id = 'profile-json-preview-area';
  wrap.appendChild(previewArea);

  // Replace / Cancel row (hidden until a successful parse)
  const actionRow = document.createElement('div');
  actionRow.className = 'profile-row';
  actionRow.style.display = 'none';
  const replaceBtn = document.createElement('button');
  replaceBtn.type = 'button';
  replaceBtn.className = 'profile-btn';
  replaceBtn.id = 'profile-json-replace-btn';
  replaceBtn.textContent = 'Replace personal targets';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'profile-btn';
  cancelBtn.id = 'profile-json-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  actionRow.append(replaceBtn, cancelBtn);
  wrap.appendChild(actionRow);

  let lastParse: ImportResult | null = null;

  const resetPreview = () => {
    lastParse = null;
    previewArea.replaceChildren();
    actionRow.style.display = 'none';
  };

  bindFileExport(exportBtn, () => {
    try {
      downloadProfileJson(profileName, APP_VERSION);
      showToast(`Exported ${profileName}-profile.json`, 'success');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Export failed: ${msg}`, 'error');
    }
  }, scope => {
    if (scope.kind !== 'account' || !scope.revision.trim() ||
        !isValidProfileName(profileName) || scope.profile.name !== profileName) throw new Error();
    return {
      kind: 'profile-json', suggestedBasename: 'snap-profile.json',
      contents: serializeProfileJson(scope.profile, APP_VERSION),
    };
  });

  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (!file) {
      resetPreview();
      return;
    }
    void readProfileImportFile(file).then((result) => {
      lastParse = result;
      renderImportPreview(previewArea, profileName, result);
      // Show the Replace / Cancel buttons only when there's something to
      // import (at least the envelope parsed; per-target errors are
      // surfaced but the operator can still click Replace).
      if (result.ok) {
        actionRow.style.display = '';
        replaceBtn.disabled = result.profile.additions.length === 0;
        replaceBtn.textContent =
          result.targetErrors.length > 0
            ? `Import only valid (${result.profile.additions.length} of ${result.profile.additions.length + result.targetErrors.length})`
            : 'Replace personal targets';
      } else {
        actionRow.style.display = 'none';
      }
    });
  });

  cancelBtn.addEventListener('click', () => {
    importInput.value = '';
    resetPreview();
  });

  replaceBtn.addEventListener('click', () => {
    if (!lastParse || !lastParse.ok) return;
    replaceBtn.disabled = true;
    cancelBtn.disabled = true;
    void handleJsonImportReplace(profileName, lastParse).then(() => {
      importInput.value = '';
      resetPreview();
      cancelBtn.disabled = false;
    });
  });

  return wrap;
}

/** Render the import preview. Surfaces:
 *  - Source schema version + exportedAt + appVersion
 *  - Target count (valid + invalid breakdown)
 *  - Cross-profile name warning (imported profile.name !== current)
 *  - Per-target validation errors (if any)
 *  - Top-level error code + detail (if !ok)
 *
 *  All operator-controlled strings (profile name, raw target name) flow
 *  through textContent — no innerHTML. */
function renderImportPreview(
  host: HTMLElement,
  currentProfileName: string,
  result: ImportResult,
): void {
  host.replaceChildren();

  if (!result.ok) {
    const err = document.createElement('div');
    err.className = 'profile-error';
    const head = IMPORT_ERROR_MESSAGES[result.code] ?? 'Import failed';
    err.textContent = `${head}: ${result.detail}`;
    host.appendChild(err);
    return;
  }

  // Summary
  const summary = document.createElement('p');
  summary.className = 'profile-json-summary';
  const total = result.profile.additions.length + result.targetErrors.length;
  summary.textContent =
    `${result.profile.additions.length} valid target${result.profile.additions.length === 1 ? '' : 's'}` +
    (result.targetErrors.length > 0 ? `, ${result.targetErrors.length} invalid` : '') +
    ` (${total} total in file).`;
  host.appendChild(summary);

  // Meta line
  const meta = document.createElement('p');
  meta.className = 'profile-crud-empty';
  const metaParts: string[] = [];
  if (result.appVersion) metaParts.push(`from app v${result.appVersion}`);
  if (result.exportedAt) metaParts.push(`exported ${result.exportedAt}`);
  metaParts.push(`schema v${result.sourceSchemaVersion}`);
  meta.textContent = metaParts.join(' · ');
  host.appendChild(meta);

  // Cross-profile name warning
  if (result.profile.name !== currentProfileName) {
    const warn = document.createElement('p');
    warn.className = 'profile-error';
    // Use textContent to defang the imported name (operator-controlled).
    const span = document.createElement('span');
    span.textContent = `File is from "${result.profile.name}" profile. Import into "${currentProfileName}"?`;
    warn.appendChild(span);
    host.appendChild(warn);
  }

  // Item 4 — wipe warning. Surfaces BEFORE the generic "REPLACES all"
  // notice when the import would *reduce* the personal-target count
  // (e.g., importing an empty profile or one with fewer targets than
  // currently saved). Strict-less-than: an equal count might still
  // churn rows but isn't a net wipe. Empty current means nothing to
  // lose, so no warning regardless of import size.
  const currentProfile = safeLoadProfile(currentProfileName);
  const currentCount = currentProfile?.additions.length ?? 0;
  const importCount = result.profile.additions.length;
  if (currentCount > 0 && importCount < currentCount) {
    const wipeWarn = document.createElement('p');
    wipeWarn.className = 'profile-error profile-json-wipe-warn';
    const lost = currentCount - importCount;
    wipeWarn.textContent =
      `⚠ This import will delete ${lost} existing personal target${lost === 1 ? '' : 's'} ` +
      `(your current: ${currentCount} → after import: ${importCount}).`;
    host.appendChild(wipeWarn);
  }

  // Replacement warning (always shown — Replace REPLACES all)
  const replaceWarn = document.createElement('p');
  replaceWarn.className = 'profile-error';
  replaceWarn.textContent = 'This REPLACES all personal targets on this profile, both locally and on the server.';
  host.appendChild(replaceWarn);

  // Per-target validation errors
  if (result.targetErrors.length > 0) {
    const errH = document.createElement('h5');
    errH.className = 'profile-crud-subhead';
    errH.textContent = 'Skipped targets';
    host.appendChild(errH);
    const errList = document.createElement('ul');
    errList.className = 'profile-json-errors';
    for (const e of result.targetErrors) {
      const li = document.createElement('li');
      li.className = 'profile-json-error-row';
      const idxEl = document.createElement('span');
      idxEl.className = 'profile-json-error-idx';
      idxEl.textContent = `Target ${e.index + 1}: `;
      const codeEl = document.createElement('span');
      codeEl.className = 'profile-json-error-code';
      codeEl.textContent = ERROR_MESSAGES[e.code] ?? e.code;
      const nameEl = document.createElement('code');
      nameEl.className = 'profile-json-error-name';
      nameEl.textContent = e.rawName || '(unnamed)';
      li.append(idxEl, codeEl, document.createElement('br'), nameEl);
      errList.appendChild(li);
    }
    host.appendChild(errList);
  }
}

/** Optimistic Replace: write the imported profile locally, fire
 *  `putProfileTargets` to REPLACE the server list, roll back local
 *  state on API failure. Surfaces a toast either way. */
async function handleJsonImportReplace(
  currentProfileName: string,
  parse: Extract<ImportResult, { ok: true }>,
): Promise<void> {
  const before = safeLoadProfile(currentProfileName);
  if (!before) {
    showToast('Could not load active profile.', 'error');
    return;
  }

  // Build the merged Profile: keep current name (operator imports INTO this
  // profile), adopt imported additions / removedCuratedIds /
  // distanceThresholdKm. `instantBuffer` stays empty (slot 5b territory).
  const updatedAt = new Date().toISOString();
  const merged: Profile = {
    version: parse.profile.version,
    name: currentProfileName,
    additions: parse.profile.additions,
    removedCuratedIds: parse.profile.removedCuratedIds,
    removedCuratedUpdatedAt: updatedAt,
    distanceThresholdKm: parse.profile.distanceThresholdKm,
    instantBuffer: [],
  };

  try {
    markProfileTargetsChanged(currentProfileName);
    saveProfile(merged);
  } catch (e) {
    showToast(`Could not save locally: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return;
  }
  rerenderCrudSection(currentProfileName);

  // Server-side replace via PUT
  const apiResult = await putProfileTargets(currentProfileName, merged.additions);
  if (apiResult.ok) {
    const hidden = await putRemovedCuratedIds(currentProfileName, merged.removedCuratedIds, updatedAt);
    showToast(
      hidden.ok
        ? `Imported ${merged.additions.length} target${merged.additions.length === 1 ? '' : 's'}.`
        : 'Imported targets. Hidden curated targets stay on this device until the profile syncs.',
      hidden.ok ? 'success' : 'warn',
    );
    return;
  }

  // Rollback locally so the operator's view matches what the server has.
  try {
    saveProfile(before);
  } catch { /* surface the API failure instead */ }
  rerenderCrudSection(currentProfileName);
  showToast(
    `Import failed (server): ${apiSyncErrorMessage(apiResult.reason, apiResult.detail)}`,
    'error',
  );
}

/** Test-only handles. Exported so unit tests can drive the optimistic
 *  + rollback flow directly without going through DOM-click simulation. */
export const _test = {
  handleAdd,
  handleDelete,
  handleEdit,
  handleToggleCurated,
  handleCsvImport,
  handleJsonImportReplace,
  hydratePersonalTargets,
  hydrateShotCounts,
  openEditTargetForm,
  /** Get / set the module-scope edit-mode flag from tests. */
  getEditingTargetId: (): string | null => editingTargetId,
  setEditingTargetId: (id: string | null): void => { editingTargetId = id; },
  /** Reset the per-session hydrated-profiles set. Tests use this to
   *  simulate "fresh page load" between assertions. */
  resetHydrationState: (): void => {
    hydratedProfiles.clear();
    hydrationInFlight.clear();
    resetProfileTargetSyncForTests();
    shotCountsFetched.clear();
    shotCountsByProfile.clear();
    editingTargetId = null;
  },
  /** v3 — reset curated-catalog cache between tests so a stub catalog
   *  from one test doesn't leak into the next. Production code never
   *  calls this — the cache naturally invalidates on page reload. */
  resetCuratedCatalog: (): void => {
    cachedCuratedTargets = null;
    curatedFetchInFlight = null;
    curatedFetchFailed = false;
  },
  /** v3 — seed the curated cache directly. Used by tests to skip the
   *  ensureCatalogLoaded()/fetchCuratedTargets() path. */
  seedCuratedCatalog: (targets: CuratedTarget[]): void => {
    cachedCuratedTargets = targets;
    curatedFetchFailed = false;
  },
};
