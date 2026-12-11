/**
 * Orbit Photo Director — Cloudflare Worker.
 *
 * Three endpoints:
 *   POST /api/log     — calibration ingest. Validated Access session or legacy key. Appends one
 *                        JSONL record per request to r2:CALIB/log/<yyyymm>/<random>.jsonl.
 *                        Idempotent on a client-supplied dedupe_key.
 *   GET  /api/health  — reads manifest.json from r2:SITE; returns 200 if last_run is
 *                        within STALE_THRESHOLD_SECONDS, else 503. UptimeRobot polls this.
 *   GET  /api/kp      — proxies SWPC's planetary K-index, edge-cached 5min. V4-P2 aurora
 *                        indicator. See worker/src/aurora.ts.
 *
 * Static assets (manifest.json, /v/.../*) are NOT served by this Worker — they're served
 * directly from the R2 bucket bound to the custom domain. The Worker handles /api/* and
 * the device routes under /d. See docs/ios/DEVICE-ACCESS.md.
 */

import { handleKpRequest } from './aurora';
import { handleAuroraRequest } from './ovation';
import { handleCloudRequest } from './cloud';
import { handleWxRequest } from './wx';
import { handleProfilesRequest } from './profiles';
import { privatePlanResponse } from './private-plan';
import { isValidProfileName } from './shared';
import { authenticateCalibration, authenticateHealth } from './calibration-auth';
import { handleBrowserSession, isOpaqueProfileName, resolveBrowserProfile } from './browser-identity';
import { handleDeviceRequest, handleOwnerDeviceRequest, isOwnerDevicePath, isUngatedDevicePath } from './device-auth';
export { DeviceAccount } from './device-account';

export interface Env {
  SITE: R2Bucket;
  CALIB: R2Bucket;
  CALIB_TOKEN: string; // wrangler secret
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_PROFILE_BINDINGS?: string; // private verified-email hash to legacy profile aliases
  ACCESS_PROFILE_GRANTS?: string; // private verified-email hash to explicit additional profiles
  ACCESS_SERVICE_TOKEN_CLIENT_IDS?: string;
  ACCESS_ALLOWED_EMAILS?: string;
  ACCESS_OWNER_SUBJECTS?: string;
  APPLE_CLIENT_SECRET_JWK?: string;
  APPLE_CLIENT_SECRET_KID?: string;
  APPLE_TEAM_ID?: string;
  DEVICE_ACCOUNTS?: DurableObjectNamespace;
  DEVICE_ENROLL_AUD?: string;
  SNAP_APPLE_AUDIENCE?: string;
  SNAP_APP_ID?: string;
  STALE_THRESHOLD_SECONDS: string;
}

interface LogRequest {
  target_id: string;
  pass_time: string; // ISO 8601 Z
  action: 'shoot' | 'skip' | 'rate';
  score_at_time?: number;
  rating?: number; // 1-5, present when action === 'rate'
  observed_obstruction?: 'clear' | 'cloudy' | 'sun-glint' | 'thin cirrus' | 'haze' | 'other';
  dedupe_key?: string;
  target_name?: string;
  /** Slot 8 (design rev 2): per-astronaut log scoping. Missing on legacy
   *  records (pre-v1.6.3.0 frontends) — those are read back as belonging
   *  to the implicit "anil" profile. Same regex as /api/profiles/<name>.
   *  Rejected with 400 if present but malformed. */
  profile?: string;
  score_provenance?: string;
}

/** Default profile assigned to records that lack the `profile` field.
 *  Mirrors `frontend/src/profile.ts:DEFAULT_PROFILE_NAME`. Pre-v1.6.3.0
 *  records were all Anil's calibration data; treat them as `anil` so
 *  per-profile reads return them naturally when filtering for `anil`. */
const LEGACY_DEFAULT_PROFILE = 'anil';

interface ManifestFreshness {
  tle_hours: number;
  cloud_hours: number;
  ok: boolean;
}

interface Manifest {
  version: string;
  generated_at: string;
  freshness: ManifestFreshness;
}

// PUT + DELETE added in Slot 3 for /api/profiles/<name>/targets CRUD.
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']);

const ALLOWED_ORIGINS = new Set([
  'https://map.astroanil.dev',
  'https://map.expedition75.com',
  'http://localhost:5173', // vite dev server
  'http://127.0.0.1:5173',
]);

const MAX_BODY_BYTES = 8 * 1024; // 8 KB cap on /api/log payloads
const MAX_FIELD_LEN = 200;
// Bound abuse if the calibration token is ever leaked. Personal use is
// ~3-5 POSTs/day; 200/day is ~50× headroom, then 429 + retry-after.
// TOCTOU on the counter object is acceptable for an abuse cap (off by
// at most the concurrency).
const RATE_LIMIT_PER_DAY = 200;
const VALID_OBSTRUCTIONS = new Set([
  'clear',
  'cloudy',
  'sun-glint',
  'thin cirrus',
  'haze',
  'other',
]);

/** Machine clients reach profile targets with x-calib-token. Every other path needs the map Access JWT. */
function isMachineProfilePath(pathname: string): boolean {
  return pathname === '/api/profiles' || pathname.startsWith('/api/profiles/');
}

function corsHeaders(origin: string | null): HeadersInit {
  // Only echo trusted origins; otherwise omit ACAO entirely (browser blocks).
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : null;
  const headers: Record<string, string> = {
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, x-calib-token',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
  if (allowed) {
    headers['access-control-allow-origin'] = allowed;
  }
  return headers;
}

function withCors(response: Response, origin: string | null): Response {
  const merged = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin))) {
    merged.set(k, v as string);
  }
  return new Response(response.body, { status: response.status, headers: merged });
}

/** Day's rate-limit counter: read-only check, used BEFORE the conditional
 *  put to gate over-limit traffic. The bump happens AFTER a successful
 *  first-time write — duplicate-dedupe retries (which return a no-op
 *  204-equivalent) don't consume budget. This matters because the
 *  frontend's drainQueue replays offline writes on every visit; a flaky
 *  network would otherwise burn the daily 200 cap on dedupe-no-ops.
 *
 *  Counter key: `_meta/ratelimit/YYYYMMDD.json` with `{count: N}`.
 *  Resets at next UTC midnight by virtue of the new key.
 */
function rateLimitKey(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `_meta/ratelimit/${y}${m}${d}.json`;
}

async function readRateLimitCount(env: Env, now: Date): Promise<number> {
  try {
    const obj = await env.CALIB.get(rateLimitKey(now));
    if (!obj) return 0;
    const data = (await obj.json()) as { count?: number };
    return typeof data.count === 'number' && Number.isFinite(data.count) ? data.count : 0;
  } catch (e) {
    // Read failure → fail open for availability; the cap is best-effort.
    console.error('rate limit read failed', e);
    return 0;
  }
}

async function checkRateLimit(
  env: Env, now: Date
): Promise<{ ok: true; count: number } | { ok: false; resetAt: string }> {
  const count = await readRateLimitCount(env, now);
  if (count >= RATE_LIMIT_PER_DAY) {
    const reset = new Date(now);
    reset.setUTCDate(reset.getUTCDate() + 1);
    reset.setUTCHours(0, 0, 0, 0);
    return { ok: false, resetAt: reset.toISOString() };
  }
  return { ok: true, count };
}

async function bumpRateLimit(env: Env, now: Date): Promise<void> {
  // Read-modify-write is racy under concurrency; that's acceptable for an
  // abuse cap. Cloudflare Rate Limiting binding (paid) or KV with TTL
  // would be strict, but this is sufficient for a single-user mission.
  const count = await readRateLimitCount(env, now);
  try {
    await env.CALIB.put(rateLimitKey(now), JSON.stringify({ count: count + 1 }), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch (e) {
    console.error('rate limit write failed', e);
  }
}

/** Strip dedupe_key down to URL- and bucket-safe characters; cap length.
 *  Excludes `.` so a key like `../../../foo` cannot survive as `....foo` and
 *  produce path-like substrings in the R2 object key.
 */
function sanitizeDedupeKey(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-|]/g, '').slice(0, 128);
  return cleaned || crypto.randomUUID();
}

function jsonResponse(body: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

// Strict ISO 8601 UTC matcher: 2024-10-17T12:00:00Z or 2024-10-17T12:00:00.123Z.
// The prior check (endsWith('Z') + length cap) accepted "AAAAAAAAZ" — the
// frontend would later show "Invalid Date" for those rows.
const PASS_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function isLogRequest(value: unknown): value is LogRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.target_id !== 'string' || v.target_id.length === 0) return false;
  if (v.target_id.length > MAX_FIELD_LEN) return false;
  if (typeof v.pass_time !== 'string' || !PASS_TIME_RE.test(v.pass_time)) return false;
  if (v.pass_time.length > MAX_FIELD_LEN) return false;
  if (v.action !== 'shoot' && v.action !== 'skip' && v.action !== 'rate') return false;
  if (v.action === 'rate') {
    if (typeof v.rating !== 'number' || v.rating < 1 || v.rating > 5) return false;
  }
  if (v.observed_obstruction !== undefined) {
    if (typeof v.observed_obstruction !== 'string') return false;
    if (!VALID_OBSTRUCTIONS.has(v.observed_obstruction)) return false;
  }
  if (v.dedupe_key !== undefined) {
    if (typeof v.dedupe_key !== 'string' || v.dedupe_key.length > MAX_FIELD_LEN) return false;
  }
  if (v.target_name !== undefined) {
    if (typeof v.target_name !== 'string' || v.target_name.length === 0 || v.target_name.length > MAX_FIELD_LEN) return false;
  }
  if (v.profile !== undefined) {
    // Slot 8: optional per-astronaut tag. Reuses the same regex as profile
    // identifiers everywhere else so the namespace stays consistent.
    if (typeof v.profile !== 'string' || !isValidProfileName(v.profile)) return false;
  }
  return true;
}

async function handleLog(request: Request, env: Env): Promise<Response> {
  const auth = await authenticateCalibration(request, env);
  if ('denied' in auth) return auth.denied;

  // Reject oversized bodies BEFORE buffering. Cloudflare's body parser will also
  // refuse very large requests, but Content-Length lets us short-circuit cheaply.
  const lengthHeader = request.headers.get('content-length');
  if (lengthHeader) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'payload_too_large' }, 413);
    }
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'invalid_json' }, 400);
  }
  if (!isLogRequest(body)) {
    return jsonResponse({ error: 'invalid_payload' }, 400);
  }
  const payload = body as LogRequest;
  if (auth.principal.kind === 'access') {
    const resolved = await resolveBrowserProfile(auth.principal, env);
    if ('denied' in resolved) return resolved.denied;
    const requestedProfile = payload.profile ?? resolved.profile.name;
    if (!resolved.profiles.some((profile) => profile.name === requestedProfile)) {
      return jsonResponse({ error: 'profile_forbidden' }, 403);
    }
    payload.profile = requestedProfile;
  }

  // Rate-limit CHECK runs after auth + payload validation. The BUMP happens
  // after a successful first-time write below, so dedupe-no-op retries
  // (drainQueue replays on flaky network) don't consume budget.
  const now = new Date();
  const rate = await checkRateLimit(env, now);
  if (!rate.ok) {
    return jsonResponse(
      { error: 'rate_limited', reset_at: rate.resetAt, limit: RATE_LIMIT_PER_DAY },
      429,
    );
  }

  // Object key: log/YYYYMM/<sanitized-dedupe_key or uuid>.json
  const yyyymm = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const key = payload.dedupe_key ? sanitizeDedupeKey(payload.dedupe_key) : crypto.randomUUID();
  // Preserve Anil's existing retry keys. Other signed accounts need separate
  // dedupe keys even when both photographed the same target/pass/action.
  const namespace = auth.principal.kind === 'access' && payload.profile !== LEGACY_DEFAULT_PROFILE
    ? `${payload.profile}-` : '';
  const objectKey = `log/${yyyymm}/${namespace}${key}.json`;

  try {
    // Atomic dedupe via R2 conditional put — `onlyIf: { etagDoesNotMatch: '*' }`
    // means "only put if the key does NOT already exist." Replaces the prior
    // HEAD-then-PUT pattern which had a TOCTOU race: two concurrent requests
    // with the same dedupe_key could both pass HEAD-not-found and the second
    // PUT would silently overwrite the first.
    //
    // R2 returns null on conditional-put miss (key already exists with any
    // etag); we surface that as `deduped: true` to the client.
    // Slot 8: stamp every stored record with a profile name. Frontends
    // pre-v1.6.3.0 didn't send the field — we default to LEGACY_DEFAULT_PROFILE
    // ("anil") so historical reads return naturally when scoped to that
    // profile. Per-profile reads filter on this field; multi-tenant
    // isolation depends on it being on every record.
    const { score_provenance: _droppedProvenance, ...storedPayload } = payload;
    const record = {
      ...storedPayload,
      profile: payload.profile ?? LEGACY_DEFAULT_PROFILE,
      received_at: now.toISOString().replace(/\.\d+Z$/, 'Z'),
    };
    const result = await env.CALIB.put(objectKey, JSON.stringify(record), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (result === null) {
      // Key already exists — duplicate. The first writer's record stands.
      // Do NOT bump the rate-limit counter for dedupes.
      return jsonResponse({ ok: true, deduped: true, key: objectKey });
    }
    // First-time write succeeded — count it toward the daily cap.
    await bumpRateLimit(env, now);
    return jsonResponse({ ok: true, deduped: false, key: objectKey });
  } catch (e) {
    // R2 transient failures: surface 503 (frontend will queue + retry) instead of
    // a generic 500 (which the frontend would also queue, but with worse signal).
    console.error('R2 write failed', e);
    return jsonResponse({ error: 'storage_unavailable' }, 503);
  }
}

/** Map a request path to its R2 object key. `/` becomes `index.html`; trailing `/` adds it. */
function pathToKey(pathname: string): string {
  let p = pathname.replace(/^\/+/, ''); // strip leading slashes
  if (p === '' || p.endsWith('/')) {
    p = `${p}index.html`;
  }
  return p;
}

const CACHE_BY_EXT: Record<string, string> = {
  html: 'no-cache, max-age=0, must-revalidate',
  json: 'public, max-age=10',
  css: 'public, max-age=31536000, immutable',
  js: 'public, max-age=31536000, immutable',
  map: 'public, max-age=31536000, immutable',
  png: 'public, max-age=86400',
  svg: 'public, max-age=86400',
  woff: 'public, max-age=31536000, immutable',
  woff2: 'public, max-age=31536000, immutable',
  webmanifest: 'no-cache, max-age=0, must-revalidate',
};

/** Unhashed files Safari must revalidate. A year-long immutable response for sw.js lets an already-registered worker keep its precached shell until website data is cleared. */
const REVALIDATE = 'no-cache, max-age=0, must-revalidate';
const SHELL_FILENAMES = new Set(['sw.js', 'registerSW.js', 'sw-shell.js', 'manifest.webmanifest']);

function cacheControlFor(key: string, stored: string | undefined): string {
  const base = key.split('/').pop() ?? key;
  if (key.endsWith('.html') || SHELL_FILENAMES.has(base)) return REVALIDATE;
  if (stored) return stored;
  const ext = base.includes('.') ? (base.split('.').pop()?.toLowerCase() ?? '') : '';
  return CACHE_BY_EXT[ext] ?? 'public, max-age=300';
}

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  json: 'application/json',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  webmanifest: 'application/manifest+json',
  map: 'application/json',
  png: 'image/png',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

function stripPrivatePlanDescriptors(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { artifacts?: { profiles?: Record<string, Record<string, { path?: string }>> } };
    const profiles = parsed.artifacts?.profiles;
    if (!profiles || typeof profiles !== 'object') return raw;
    for (const block of Object.values(profiles)) {
      if (!block || typeof block !== 'object') continue;
      for (const [name, entry] of Object.entries(block)) {
        if (name === 'ios_passes' || (entry && typeof entry.path === 'string' && entry.path.includes('/private/'))) {
          delete block[name];
        }
      }
    }
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

async function projectedEtag(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `"${hex}"`;
}

async function handleStatic(pathname: string, env: Env): Promise<Response> {
  const key = pathToKey(pathname);
  // Defense-in-depth: never serve internal calibration prefixes from the SITE bucket
  // (the bucket doesn't host them anyway, but a future misconfig shouldn't expose them).
  if (key.startsWith('log/') || key.startsWith('private/') || key.startsWith('protected/') || key.includes('/private/') || key.includes('ios_passes_')) {
    return jsonResponse({ error: 'not_found' }, 404);
  }
  let obj: R2ObjectBody | null;
  try {
    obj = await env.SITE.get(key);
  } catch (e) {
    console.error('R2 get failed', e);
    return jsonResponse({ error: 'storage_unavailable' }, 503);
  }
  if (!obj) {
    return jsonResponse({ error: 'not_found' }, 404);
  }
  if (key === 'manifest.json') {
    const text = stripPrivatePlanDescriptors(await obj.text());
    return new Response(text, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': cacheControlFor(key, obj.httpMetadata?.cacheControl),
        etag: await projectedEtag(text),
      },
    });
  }
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  const ct = obj.httpMetadata?.contentType ?? CONTENT_TYPE_BY_EXT[ext] ?? 'application/octet-stream';
  const cc = cacheControlFor(key, obj.httpMetadata?.cacheControl);
  return new Response(obj.body, {
    status: 200,
    headers: {
      'content-type': ct,
      'cache-control': cc,
      etag: obj.httpEtag,
    },
  });
}

/** GET /api/log — list recent calibration log entries.
 *
 *  Reads from r2:CALIB. Token-gated (same X-Calib-Token as POST). Returns up to
 *  `limit` (default 50, max 50) entries from the current month, ordered by
 *  received_at descending. If the current month has fewer entries than limit,
 *  also reads from the previous month.
 *
 *  Each entry is the JSON object exactly as written by handleLog.
 *
 *  The 50-cap is the Workers Free subrequest budget per invocation. Each
 *  entry costs 1 R2 .get() = 1 subrequest, plus 1-2 .list() calls. Returning
 *  more than 50 would force users on the free tier into silent truncation
 *  partway through. A V3 fix is to denormalize: store entries inline in the
 *  list response or include customMetadata so the per-key get isn't needed.
 */
async function handleLogList(request: Request, env: Env): Promise<Response> {
  const auth = await authenticateCalibration(request, env);
  if ('denied' in auth) return auth.denied;
  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? '50');
  const limit = Math.min(50, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50));

  // Slot 8: optional ?profile=<name> filter for per-astronaut log scoping.
  //   - When present: validate the name + filter to records whose profile
  //     field matches exactly.
  //   - When absent: return entries with profile === LEGACY_DEFAULT_PROFILE
  //     OR missing (legacy pre-v1.6.3.0 records). This preserves the v1.6.x
  //     reader contract — when Anil opens the calib panel without a profile
  //     query he sees his own data, not Jack's.
  let profileFilter = url.searchParams.get('profile');
  if (profileFilter !== null && !isValidProfileName(profileFilter)) {
    return jsonResponse({ error: 'invalid_profile' }, 400);
  }

  let accountNamespace = '';
  if (auth.principal.kind === 'access') {
    const resolved = await resolveBrowserProfile(auth.principal, env);
    if ('denied' in resolved) return resolved.denied;
    const requestedProfile = profileFilter ?? resolved.profile.name;
    if (!resolved.profiles.some((profile) => profile.name === requestedProfile)) {
      return jsonResponse({ error: 'profile_forbidden' }, 403);
    }
    profileFilter = requestedProfile;
    // New opaque profiles have no older global records. Query their prefix
    // directly so another user's busy log cannot crowd this account out.
    // Scope according to the selected profile, not the caller's default:
    // a granted legacy profile may still have records in the global namespace.
    if (isOpaqueProfileName(requestedProfile)) accountNamespace = `${requestedProfile}-`;
  }

  const now = new Date();
  const monthKeys = [
    `log/${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}/${accountNamespace}`,
  ];
  // Include previous month so user opening the page on the 1st still sees data.
  const prev = new Date(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  monthKeys.push(
    `log/${prev.getUTCFullYear()}${String(prev.getUTCMonth() + 1).padStart(2, '0')}/${accountNamespace}`,
  );

  /** Profile match — applied after read but before pushing to the result.
   *  When the operator passes ?profile=jack we return only records with
   *  profile === "jack". When the operator omits it, legacy reader
   *  contract returns LEGACY_DEFAULT_PROFILE-or-missing. */
  const matchesProfileFilter = (entry: Record<string, unknown>): boolean => {
    const p = typeof entry.profile === 'string' ? entry.profile : undefined;
    if (profileFilter === null) {
      // No filter → default-or-missing for backward compat with pre-v1.6.3.0
      // reads. Records written under Slot 8 default to LEGACY_DEFAULT_PROFILE
      // server-side, so both branches collapse to one match in practice; the
      // explicit `undefined` check keeps us safe if a future code path ever
      // writes a record without stamping the profile field.
      return p === undefined || p === LEGACY_DEFAULT_PROFILE;
    }
    return (p ?? LEGACY_DEFAULT_PROFILE) === profileFilter;
  };

  const entries: Array<Record<string, unknown>> = [];
  try {
    for (const prefix of monthKeys) {
      if (entries.length >= limit) break;
      const list = await env.CALIB.list({
        prefix,
        limit: Math.min(50, limit - entries.length + 10),
      });
      for (const obj of list.objects) {
        if (entries.length >= limit) break;
        const body = await env.CALIB.get(obj.key);
        if (!body) continue;
        try {
          const json = (await body.json()) as Record<string, unknown>;
          if (!matchesProfileFilter(json)) continue;
          entries.push(json);
        } catch {
          // skip unparseable entries
        }
      }
    }
  } catch (e) {
    console.error('R2 list failed', e);
    return jsonResponse({ error: 'storage_unavailable' }, 503);
  }

  // Sort by received_at desc; missing received_at sinks to the bottom.
  entries.sort((a, b) => {
    const ar = typeof a.received_at === 'string' ? a.received_at : '';
    const br = typeof b.received_at === 'string' ? b.received_at : '';
    return br.localeCompare(ar);
  });

  return jsonResponse({ entries: entries.slice(0, limit), count: entries.length });
}


async function handleHealth(env: Env): Promise<Response> {
  let obj: R2ObjectBody | null;
  try {
    obj = await env.SITE.get('manifest.json');
  } catch (e) {
    console.error('R2 read failed', e);
    return jsonResponse({ ok: false, reason: 'storage_unavailable' }, 503);
  }
  if (!obj) {
    return jsonResponse(
      { ok: false, reason: 'manifest_not_found' },
      503,
      { 'cache-control': 'no-store' }
    );
  }
  let manifest: Manifest;
  try {
    manifest = (await obj.json()) as Manifest;
  } catch {
    return jsonResponse({ ok: false, reason: 'manifest_unparseable' }, 503);
  }

  const generatedAt = Date.parse(manifest.generated_at);
  if (Number.isNaN(generatedAt)) {
    return jsonResponse({ ok: false, reason: 'manifest_invalid_timestamp' }, 503);
  }
  const ageSeconds = (Date.now() - generatedAt) / 1000;
  const threshold = Number(env.STALE_THRESHOLD_SECONDS) || 1800;
  const fresh = ageSeconds < threshold && manifest.freshness.ok;
  return jsonResponse(
    {
      ok: fresh,
      last_run: manifest.generated_at,
      age_seconds: Math.round(ageSeconds),
      threshold_seconds: threshold,
      version: manifest.version,
      freshness: manifest.freshness,
    },
    fresh ? 200 : 503
  );
}

/** Max .ics size accepted on /api/cal (URL query). Keeps us well under
 *  browser/CF URL limits; the client falls back to a file download past this. */
const MAX_ICS_BYTES = 32 * 1024;

/** GET /api/cal?d=<ics> — echo a client-built .ics back with the text/calendar
 *  content-type so iOS opens it into "Add All to Calendar". A shared or
 *  downloaded .ics FILE does NOT trigger that flow on iOS (the share sheet
 *  offers document apps, not Calendar — observed 2026-06-07); a URL served as
 *  text/calendar does. Stateless: the .ics rides in the query (URL-decoded by
 *  searchParams). We require it to look like a VCALENDAR so this endpoint can
 *  only ever serve a calendar, never arbitrary content under that type. */
function handleCalendar(url: URL): Response {
  const ics = url.searchParams.get('d');
  if (!ics || !ics.startsWith('BEGIN:VCALENDAR')) {
    return new Response('invalid calendar', { status: 400 });
  }
  if (new TextEncoder().encode(ics).length > MAX_ICS_BYTES) {
    return new Response('calendar too large', { status: 413 });
  }
  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="orbit-shots.ics"',
      'Cache-Control': 'no-store',
      // The body is echoed user input — pin the type so no browser sniffs it
      // as HTML and a crafted payload can't execute.
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!ALLOWED_METHODS.has(request.method)) {
      return new Response('method not allowed', { status: 405 });
    }
    const url = new URL(request.url);
    const origin = request.headers.get('origin');

    if (isUngatedDevicePath(url.pathname)) {
      return handleDeviceRequest(request, env);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (!isMachineProfilePath(url.pathname)) {
      const healthRead = url.pathname === '/api/health' && (request.method === 'GET' || request.method === 'HEAD');
      const auth = healthRead
        ? await authenticateHealth(request, env)
        : await authenticateCalibration(request, env, true);
      if ('denied' in auth) return withCors(auth.denied, origin);
    }

    let response: Response;
    if (url.pathname === '/api/browser/session' && (request.method === 'GET' || request.method === 'HEAD')) {
      response = await handleBrowserSession(request, env);
      if (request.method === 'HEAD') response = new Response(null, { status: response.status, headers: response.headers });
    } else if (url.pathname === '/api/app' && (request.method === 'GET' || request.method === 'HEAD')) {
      // /api/ has always bypassed the offline navigation shell. This entry
      // opens the latest app without clearing unsynced browser data.
      const app = await handleStatic('/', env);
      const headers = new Headers(app.headers);
      headers.set('cache-control', 'no-store');
      response = new Response(request.method === 'HEAD' ? null : app.body, { status: app.status, headers });
    } else if (url.pathname === '/api/log' && request.method === 'POST') {
      response = await handleLog(request, env);
    } else if (
      url.pathname === '/api/log' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      response = await handleLogList(request, env);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/health' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      response = await handleHealth(env);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/kp' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      // V4-P2 aurora indicator: SWPC Kp-index proxy with edge cache.
      response = await handleKpRequest(request, env, ctx);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/aurora' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      // Aurora v1.1: downsampled OVATION grid (edge cache + R2 last-good).
      response = await handleAuroraRequest(request, env, ctx);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/wx' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      // Cloud-confidence: nearest-station METAR + plain-language TAF for the
      // CEO zoom panel (edge cache + R2 last-good; honest-quiet over ocean).
      response = await handleWxRequest(request, env, ctx);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/cloud' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      // Live current cloud-cover for the map target popup (Open-Meteo proxy,
      // edge-cached; 0-100% integer, same scale as the at-pass cloud number).
      response = await handleCloudRequest(request, env, ctx);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/cal' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      // Serve a client-built .ics as text/calendar so iOS offers "Add to Calendar".
      response = handleCalendar(url);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (/^\/api\/profiles\/[^/]+\/ios-passes$/.test(url.pathname) && (request.method === 'GET' || request.method === 'HEAD')) {
      const requested = url.pathname.split('/')[3] ?? '';
      const auth = await authenticateCalibration(request, env);
      if ('denied' in auth) {
        response = auth.denied;
      } else if (auth.principal.kind === 'access') {
        const resolved = await resolveBrowserProfile(auth.principal, env);
        response = 'denied' in resolved
          ? resolved.denied
          : await privatePlanResponse(
            resolved.profiles.some((profile) => profile.name === requested) ? requested : resolved.profiles[0]?.name ?? null,
            requested,
            async (name) => {
              const version = url.searchParams.get('version');
              const key = version
                ? `v/${version}/private/${name}/ios_passes.json`
                : `private/${name}/ios_passes.json`;
              const object = await env.SITE.get(key);
              return object ? await object.text() : null;
            },
          );
      } else {
        response = jsonResponse({ error: 'profile_forbidden' }, 403);
      }
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (
      url.pathname === '/api/profiles' ||
      url.pathname.startsWith('/api/profiles/') ||
      url.pathname.startsWith('/api/browser/profiles/')
    ) {
      // Slot 3: per-astronaut profile target CRUD. Auth + per-method routing
      // lives inside handleProfilesRequest so this dispatcher stays thin.
      response = await handleProfilesRequest(request, env);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else if (isOwnerDevicePath(url.pathname)) {
      response = await handleOwnerDeviceRequest(request, env);
    } else if (
      // Known /api/* paths returning 405 on unsupported verbs. PUT + DELETE
      // were added to ALLOWED_METHODS for /api/profiles in Slot 3; the
      // legacy /api/log + /api/health + /api/kp endpoints must still
      // surface "405 method not allowed" rather than fall through to the
      // static R2 handler (which would 404). Preserves the existing
      // contract verified by routing tests.
      url.pathname === '/api/browser/session' ||
      url.pathname === '/api/log' ||
      url.pathname === '/api/health' ||
      url.pathname === '/api/kp' ||
      url.pathname === '/api/aurora' ||
      url.pathname === '/api/wx' ||
      url.pathname === '/api/cloud'
    ) {
      response = new Response('method not allowed', { status: 405 });
    } else if (request.method === 'GET' || request.method === 'HEAD') {
      // Static fallback: serve any non-/api GET from the SITE bucket. Maps
      // `/` to `index.html`. Returns 404 if the object doesn't exist in R2.
      response = await handleStatic(url.pathname, env);
      if (request.method === 'HEAD') {
        response = new Response(null, { status: response.status, headers: response.headers });
      }
    } else {
      response = jsonResponse({ error: 'not_found' }, 404);
    }
    return withCors(response, origin);
  },
} satisfies ExportedHandler<Env>;
