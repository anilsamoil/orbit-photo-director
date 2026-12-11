import { createRemoteJWKSet, errors, importJWK, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { authenticateCalibration, type CalibrationAuthEnv } from './calibration-auth';
import { constantTimeEqual, isValidProfileName, jsonResponse } from './shared';
import type { AccountInstallation, AccountView } from './device-account';

export interface DeviceEnv extends CalibrationAuthEnv {
  SITE: R2Bucket;
  CALIB: R2Bucket;
  DEVICE_ENROLL_AUD?: string;
  SNAP_APPLE_AUDIENCE?: string;
  SNAP_APP_ID?: string;
  ACCESS_OWNER_SUBJECTS?: string;
  APPLE_CLIENT_SECRET_JWK?: string;
  APPLE_CLIENT_SECRET_KID?: string;
  APPLE_TEAM_ID?: string;
  DEVICE_ACCOUNTS?: DurableObjectNamespace;
  realm?: 'production' | 'fixture';
}

export const FIXTURE_ACCESS_ISSUER = 'https://fixture.cloudflareaccess.com';
export const FIXTURE_ENROLL_AUDIENCE = 'fixture-enroll';
export const FIXTURE_APPLE_AUDIENCE = 'fixture-apple';

const APPLE_ISS = 'https://appleid.apple.com';
const APPLE_KEYS = 'https://appleid.apple.com/auth/keys';
const APPLE_TOKEN = 'https://appleid.apple.com/auth/token';
const CODE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_TTL_MS = 60 * 1000;
const CONSENT_SKEW_MS = 1000;
const MAX_BODY = 64 * 1024;
const DAILY_CODES = 20;
const HOURLY_APPLE_SESSIONS = 5;
const HOURLY_CHALLENGES = 30;
const MAX_INSTALLATIONS = 8;
const MAX_TARGETS = 200;
const MAX_LOGS = 500;
const MAX_INDEX = 256;

type Provider = 'google' | 'apple';

interface ProfileRef { name: string; displayName: string }

interface TargetRow { id: string; name: string; lat: number; lon: number }

interface AccountRow {
  account_id: string;
  generation: number;
  provider: Provider;
  issuer: string;
  subject_hash: string;
  profile: ProfileRef;
  deleted: boolean;
  deletion_verifier: string;
  spare_verifier: string;
  installation_count: number;
  log_count: number;
  targets_by_profile: Record<string, TargetRow[]>;
  credential_issued_at: number;
  realm: 'production' | 'fixture';
  epoch?: number;
}

interface SubjectRow {
  account_id: string | null;
  generation: number;
  apple_deleted: boolean;
  consent_cutoff?: number | null;
}

interface CodeBinding { accountId: string | null; generation: number }

interface InstallationRow {
  device_id: string;
  account_id: string;
  public_key: string;
  counter: number;
  revoked: boolean;
  provider_revoked: boolean;
  realm: 'production' | 'fixture';
  build: string | null;
  token_hash: string;
  issued_at: number;
}

interface CodeRow {
  challenge: string;
  subject_hash: string;
  issuer: string;
  subject: string;
  provider: 'google';
  display_name: string;
  generation: number;
  bound_account: string | null;
  exp: number;
  used: boolean;
  state: 'open' | 'staging' | 'used';
}

interface AppleSessionRow { nonce: string; exp: number; used: boolean; issued_at: number }

interface ExchangeRow { state: 'unresolved' | 'settled'; at: number }

interface ChallengeRow {
  device_id: string;
  token_hash: string;
  exp: number;
  used: boolean;
  purpose: 'access' | 'delete';
  generation: number;
}

interface DeletionJob {
  attempt_digest: string;
  account_id: string;
  generation: number;
  device_id: string;
  status: 'claimed' | 'retired';
  accepted_at?: number;
}

interface NoticeRow { event: string }

interface RouteRow { accountId: string; deviceId: string }

interface LiveDevice { account: AccountRow; installation: InstallationRow; tokenHash: string }

type Stop<R extends string> = { kind: 'stop'; reason: R };
type Store<T, R extends string> = { kind: 'store'; value: T; reason: R };
type Decision<T, R extends string> = Stop<R> | Store<T, R>;
type MutateResult<T, R extends string> = { ok: true; reason: R; value: T } | { ok: false; reason: R | 'conflict' };

let enrollmentKeys: ReturnType<typeof createRemoteJWKSet> | undefined;
let enrollmentIssuer = '';
let appleKeys: ReturnType<typeof createRemoteJWKSet> | undefined;

export function isUngatedDevicePath(pathname: string): boolean {
  return pathname === '/api/device/enroll' || pathname === '/d' || pathname.startsWith('/d/');
}

export function isOwnerDevicePath(pathname: string): boolean {
  return pathname === '/api/owner/devices' || pathname.startsWith('/api/owner/devices/') || pathname === '/api/owner/grants';
}

function rememberSubject(current: SubjectRow | null | undefined, next: { account_id: string | null; generation: number; apple_deleted: boolean }, cutoff?: number | null): SubjectRow {
  return { ...next, consent_cutoff: cutoff === undefined ? current?.consent_cutoff ?? null : cutoff };
}

function bindingHolds(row: SubjectRow | null | undefined, bound: CodeBinding): boolean {
  return (row?.generation ?? 0) === bound.generation && (row?.account_id ?? null) === bound.accountId;
}

function consentCovers(authorizedAt: number | null, cutoff: number | null | undefined): boolean {
  return authorizedAt !== null && (cutoff ?? 0) > 0 && authorizedAt <= (cutoff ?? 0);
}

function prefix(env: DeviceEnv): string {
  return env.realm === 'fixture' ? '_fx' : '_device';
}

function realmOf(env: DeviceEnv): 'production' | 'fixture' {
  return env.realm === 'fixture' ? 'fixture' : 'production';
}

function indexKey(env: DeviceEnv): string {
  return `${prefix(env)}/index/installations`;
}

function accountName(env: DeviceEnv, accountId: string): string {
  return `${prefix(env)}:${accountId}`;
}

function accounts(env: DeviceEnv): DurableObjectNamespace {
  if (!env.DEVICE_ACCOUNTS) throw new Error('device accounts unavailable');
  return env.DEVICE_ACCOUNTS;
}

async function accountOp<T>(env: DeviceEnv, accountId: string, body: Record<string, unknown>): Promise<T> {
  const id = accounts(env).idFromName(accountName(env, accountId));
  const response = await accounts(env).get(id).fetch('https://account.internal/', { method: 'POST', body: JSON.stringify(body) });
  return response.json() as Promise<T>;
}

async function accountRelease(env: DeviceEnv, accountId: string, body: Record<string, unknown>): Promise<Response> {
  const id = accounts(env).idFromName(accountName(env, accountId));
  return accounts(env).get(id).fetch('https://account.internal/', { method: 'POST', body: JSON.stringify({ op: 'release', realm: realmOf(env), ...body }) });
}

function enrollmentOpen(env: DeviceEnv): boolean {
  return env.realm === 'fixture';
}

function empty(status: number): Response {
  return new Response(null, { status, headers: { 'cache-control': 'private, no-store' } });
}

function sharingUnavailable(): Response {
  return new Response(new TextEncoder().encode('sharing not available yet'), { status: 403, headers: { 'cache-control': 'private, no-store' } });
}

const PUBLIC_ORIGINS = new Set(['https://map.astroanil.dev', 'https://map.expedition75.com', 'http://localhost:5173', 'http://127.0.0.1:5173']);

function reply(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return jsonResponse(body, status, { 'cache-control': 'private, no-store', ...extra });
}

function storageFailed(): Response {
  console.error('device_auth storage_failed');
  return reply({ error: 'storage_unavailable' }, 503);
}

function closed(error: 'enrollment_closed' | 'provider_notifications_closed'): Response {
  return reply({ error }, 503);
}

async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomHex(size = 16): string {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomToken(size = 32): string {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function bytesFromB64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 2048) return null;
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function fixedEqual(left: string, right: string): Promise<boolean> {
  const a = await sha256Hex(left);
  const b = await sha256Hex(right);
  return constantTimeEqual(a, b);
}

function hex64(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function labelFrom(value: unknown): string {
  if (typeof value !== 'string') return 'Your profile';
  const clean = value.replace(/[@\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
  return clean || 'Your profile';
}

async function profileName(issuer: string, subject: string, generation: number): Promise<string> {
  return `u-${(await sha256Hex(`${issuer}\0${subject}\0${generation}`)).slice(0, 28)}`;
}

async function subjectKey(env: DeviceEnv, provider: Provider, issuer: string, subject: string): Promise<{ key: string; hash: string }> {
  const hash = await sha256Hex(`${provider}\0${issuer}\0${subject}`);
  return { key: `${prefix(env)}/subject/${hash}`, hash };
}

async function readRaw(bucket: R2Bucket, key: string): Promise<{ etag: string; text: string } | null> {
  try {
    const obj = await bucket.get(key);
    if (!obj) return null;
    return { etag: obj.etag, text: await obj.text() };
  } catch {
    throw new Error('storage');
  }
}

async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const hit = await readRaw(bucket, key);
  if (!hit) return null;
  try {
    return JSON.parse(hit.text) as T;
  } catch {
    throw new Error('storage');
  }
}

async function mutate<T, R extends string>(
  bucket: R2Bucket, key: string, update: (current: T | null) => Decision<T, R>,
): Promise<MutateResult<T, R>> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const hit = await readRaw(bucket, key);
    let current: T | null = null;
    if (hit) {
      try {
        current = JSON.parse(hit.text) as T;
      } catch {
        throw new Error('storage');
      }
    }
    const decision = update(current);
    if (decision.kind === 'stop') return { ok: false, reason: decision.reason };
    try {
      const onlyIf = hit ? { etagMatches: hit.etag } : { etagDoesNotMatch: '*' };
      const written = await bucket.put(key, JSON.stringify(decision.value), { onlyIf });
      if (written) return { ok: true, reason: decision.reason, value: decision.value };
    } catch {
      throw new Error('storage');
    }
  }
  return { ok: false, reason: 'conflict' };
}

function stop<T, R extends string>(reason: R): Decision<T, R> {
  return { kind: 'stop', reason };
}

function store<T, R extends string>(value: T, reason: R): Decision<T, R> {
  return { kind: 'store', value, reason };
}

async function readBody(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function clientAddress(request: Request): string {
  return request.headers.get('cf-connecting-ip') ?? 'unknown';
}

function dayWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function hourWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

async function takeRate(bucket: R2Bucket, key: string, limit: number): Promise<'ok' | 'limited' | 'unavailable'> {
  const result = await mutate<{ count: number }, 'ok' | 'limited'>(bucket, key, (current) => {
    const count = current?.count ?? 0;
    if (count >= limit) return stop('limited');
    return store({ count: count + 1 }, 'ok');
  });
  if (result.ok) return 'ok';
  if (result.reason === 'limited') return 'limited';
  return 'unavailable';
}

function retryAfter(seconds: number): Response {
  return reply({ error: 'rate_limited' }, 429, { 'retry-after': String(seconds) });
}

async function verifyP256(publicKey: string, message: string, signature: string): Promise<boolean> {
  const keyBytes = bytesFromB64Url(publicKey);
  const sigBytes = bytesFromB64Url(signature);
  if (!keyBytes || !sigBytes) return false;
  try {
    const key = await crypto.subtle.importKey('spki', keyBytes, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const data = new TextEncoder().encode(message);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, data);
  } catch {
    return false;
  }
}

function proofFields(body: Record<string, unknown>, env: DeviceEnv): { publicKey: string; signature: string } | null {
  const proof = body.installation;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return null;
  const record = proof as Record<string, unknown>;
  if (record.app_id !== env.SNAP_APP_ID || typeof record.public_key !== 'string' || typeof record.signature !== 'string') return null;
  if (record.public_key.length > 512 || record.signature.length > 256) return null;
  return { publicKey: record.public_key, signature: record.signature };
}

function deletionVerifiers(body: Record<string, unknown>): { primary: string; spare: string } | null {
  if (!hex64(body.deletion_verifier) || !hex64(body.spare_verifier)) return null;
  if (body.deletion_verifier === body.spare_verifier) return null;
  return { primary: body.deletion_verifier, spare: body.spare_verifier };
}

async function verifyEnrollmentJwt(request: Request, env: DeviceEnv): Promise<{ subject: string; issuer: string; displayName: string } | Response> {
  if (env.realm !== 'fixture') return closed('enrollment_closed');
  const issuer = FIXTURE_ACCESS_ISSUER;
  const audience = FIXTURE_ENROLL_AUDIENCE;
  const assertion = request.headers.get('cf-access-jwt-assertion');
  if (!assertion) return reply({ error: 'unauthorized' }, 401);
  try {
    if (!enrollmentKeys || enrollmentIssuer !== issuer) {
      enrollmentIssuer = issuer;
      enrollmentKeys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), { timeoutDuration: 5000 });
    }
    const { payload } = await jwtVerify(assertion, enrollmentKeys, {
      issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'email'],
    });
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string' || !payload.email.includes('@')) {
      return reply({ error: 'unauthorized' }, 401);
    }
    return { subject: payload.sub, issuer, displayName: labelFrom(payload.name) };
  } catch (error) {
    const invalid = error instanceof errors.JOSEError && !(error instanceof errors.JWKSTimeout);
    return reply({ error: invalid ? 'unauthorized' : 'authentication_unavailable' }, invalid ? 401 : 503);
  }
}

async function verifyAppleIdentity(token: string, env: DeviceEnv): Promise<{ sub: string; nonce: string } | null> {
  const audience = env.realm === 'fixture' ? FIXTURE_APPLE_AUDIENCE : undefined;
  if (!audience || token.length > 8192) return null;
  try {
    if (!appleKeys) appleKeys = createRemoteJWKSet(new URL(APPLE_KEYS), { timeoutDuration: 5000 });
    const { payload } = await jwtVerify(token, appleKeys, {
      issuer: APPLE_ISS, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
    });
    if (typeof payload.sub !== 'string' || typeof payload.nonce !== 'string' || payload.nonce.length > 256) return null;
    return { sub: payload.sub, nonce: payload.nonce };
  } catch {
    return null;
  }
}

async function appendIndex(bucket: R2Bucket, key: string, id: string): Promise<boolean> {
  const result = await mutate<string[], 'ok' | 'full'>(bucket, key, (current) => {
    const ids = current ?? [];
    if (ids.includes(id)) return store(ids, 'ok');
    if (ids.length >= MAX_INDEX) return stop('full');
    return store([...ids, id], 'ok');
  });
  return result.ok;
}

async function ownerRoute(env: DeviceEnv, name: string): Promise<string | null> {
  return readJson<string>(env.CALIB, `${prefix(env)}/profile/${name}`);
}

async function issueInstallation(
  env: DeviceEnv, account: AccountRow, publicKey: string, issuedAt: number,
  verifiers: { primary: string; spare: string }, authorizedAt: number | null,
): Promise<Response> {
  if (await ownerRoute(env, account.profile.name) !== account.account_id) return storageFailed();
  const token = randomToken();
  const revokeProof = randomToken();
  const tokenHash = await sha256Hex(token);
  const deviceId = randomHex();
  const installation: AccountInstallation = {
    device_id: deviceId, account_id: account.account_id, public_key: publicKey, counter: 0,
    revoked: false, provider_revoked: false, realm: realmOf(env),
    build: null, token_hash: tokenHash, issued_at: authorizedAt ?? issuedAt, committed: false, attempt: tokenHash,
  };
  const pointer = await accountOp<{ ok: boolean; profileOwner?: string | null }>(env, account.account_id, { op: 'read', realm: realmOf(env) });
  if (!pointer.ok || pointer.profileOwner !== account.profile.name) return storageFailed();
  const prepared = await accountOp<{ ok: boolean }>(env, account.account_id, { op: 'issue', phase: 'prepare', realm: realmOf(env) });
  if (!prepared.ok) return storageFailed();
  const subject = await readJson<SubjectRow>(env.CALIB, `${prefix(env)}/subject/${account.subject_hash}`);
  let issued: { ok: boolean; reason?: string };
  try {
    issued = await accountOp<{ ok: boolean; reason?: string }>(env, account.account_id, {
      op: 'issue', phase: 'commit', realm: realmOf(env), installation, limit: MAX_INSTALLATIONS, deviceId,
      primary: verifiers.primary, spare: verifiers.spare, issuedAt, attempt: tokenHash,
      consentCutoff: subject?.consent_cutoff ?? null, authorizedAt: account.provider === 'apple' ? authorizedAt : null,
    });
  } catch {
    return storageFailed();
  }
  if (!issued.ok) {
    if (issued.reason === 'reauthorization') return reply({ error: 'reauthorization' }, 401);
    if (issued.reason === 'stale') return reply({ error: 'rejected' }, 401);
    return reply({ error: issued.reason === 'quota' ? 'quota' : 'rejected' }, issued.reason === 'quota' ? 429 : 401);
  }
  const routed = await mutate<RouteRow, 'ok'>(env.CALIB, `${prefix(env)}/route/${tokenHash}`, (current) => current ? stop('ok') : store({ accountId: account.account_id, deviceId }, 'ok'));
  const revokeRow = await mutate<RouteRow, 'ok'>(env.CALIB, `${prefix(env)}/revoke/${await sha256Hex(revokeProof)}`, (current) => current ? stop('ok') : store({ accountId: account.account_id, deviceId }, 'ok'));
  if (!routed.ok || !revokeRow.ok) return storageFailed();
  if (!await appendIndex(env.CALIB, indexKey(env), `${account.account_id}:${deviceId}`)) return reply({ error: 'quota' }, 429);
  return reply({ token, revoke_proof: revokeProof, device_id: deviceId, profile: account.profile });
}

async function createAccount(
  env: DeviceEnv, provider: Provider, issuer: string, subject: string, displayName: string,
  verifiers: { primary: string; spare: string }, publicKey: string, issuedAt: number,
  notBefore: number | null, bound: CodeBinding | null, authorizedAt: number | null,
): Promise<Response> {
  const located = await subjectKey(env, provider, issuer, subject);
  const key = located.key;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const subjectRow = await readJson<SubjectRow>(env.CALIB, key);
    if (subjectRow?.apple_deleted) return reply({ error: 'enrollment_fenced' }, 403);
    if (bound && !bindingHolds(subjectRow, bound)) return reply({ error: 'rejected' }, 401);
    if (!subjectRow?.account_id && consentCovers(authorizedAt, subjectRow?.consent_cutoff)) return reply({ error: 'reauthorization' }, 401);
    if (subjectRow?.account_id) {
      const loaded = await accountOp<{ ok: boolean; account?: AccountView }>(env, subjectRow.account_id, { op: 'read', realm: realmOf(env) });
      if (loaded.account?.deleted && loaded.account.account_id === subjectRow.account_id && loaded.account.generation === subjectRow.generation && loaded.account.realm === realmOf(env)) {
        if (bound?.accountId) return reply({ error: 'rejected' }, 401);
        const settled = await mutate<SubjectRow, 'ok' | 'kept'>(env.CALIB, key, (current) => {
          if (current?.account_id !== subjectRow.account_id || current.generation !== subjectRow.generation) return stop('kept');
          const apple = current.apple_deleted === true || loaded.account?.apple_deleted === true;
          return store(rememberSubject(current, { account_id: null, generation: current.generation, apple_deleted: apple }), 'ok');
        });
        if (!settled.ok) {
          const again = await readJson<SubjectRow>(env.CALIB, key);
          if (again?.apple_deleted) return reply({ error: 'enrollment_fenced' }, 403);
          continue;
        }
        continue;
      }
      if (!loaded.ok || !loaded.account || loaded.account.deleted || loaded.account.realm !== realmOf(env)) return reply({ error: 'rejected' }, 401);
      if (loaded.account.account_id !== subjectRow.account_id || loaded.account.generation !== subjectRow.generation) return reply({ error: 'rejected' }, 401);
      if (bound && (loaded.account.account_id !== bound.accountId || loaded.account.generation !== bound.generation)) return reply({ error: 'rejected' }, 401);
      if (notBefore !== null && notBefore < loaded.account.credential_issued_at) return reply({ error: 'rejected' }, 401);
      return issueInstallation(env, loaded.account, publicKey, issuedAt, verifiers, authorizedAt);
    }
    const generation = bound ? bound.generation + 1 : (subjectRow?.generation ?? 0) + 1;
    const name = await profileName(issuer, subject, generation);
    const resumed = await ownerRoute(env, name);
    if (resumed) {
      const loaded = await accountOp<{ ok: boolean; account?: AccountView }>(env, resumed, { op: 'read', realm: realmOf(env) });
      if (loaded.account && !loaded.account.deleted && loaded.account.generation === generation && loaded.account.subject_hash === located.hash && loaded.account.realm === realmOf(env)) {
        const linked = await mutate<SubjectRow, 'ok' | 'lost' | 'covered'>(env.CALIB, key, (current) => {
          if (current?.apple_deleted) return stop('lost');
          if (consentCovers(authorizedAt, current?.consent_cutoff)) return stop('covered');
          if (bound && !bindingHolds(current, bound)) return stop('lost');
          if (current?.account_id && current.account_id !== resumed) return stop('lost');
          if ((current?.generation ?? 0) !== generation - 1 && current?.account_id !== resumed) return stop('lost');
          if (current?.account_id === resumed && current.generation !== generation) return stop('lost');
          return store(rememberSubject(current, { account_id: resumed, generation, apple_deleted: false }), 'ok');
        });
        if (!linked.ok) {
          if (linked.reason === 'covered') return reply({ error: 'reauthorization' }, 401);
          const again = await readJson<SubjectRow>(env.CALIB, key);
          if (again && again.account_id == null && again.generation === generation) return storageFailed();
          continue;
        }
        return issueInstallation(env, loaded.account, publicKey, issuedAt, verifiers, authorizedAt);
      }
    }
    const accountId = randomHex();
    const view: AccountView = {
      account_id: accountId, generation, provider, issuer, subject_hash: located.hash,
      profile: { name, displayName }, deleted: false, deletion_verifier: '',
      spare_verifier: '', installation_count: 0, log_count: 0, targets_by_profile: { [name]: [] },
      credential_issued_at: 0, realm: realmOf(env), epoch: 0, apple_deleted: false, target_revision: 0,
      consent_cutoff: subjectRow?.consent_cutoff ?? null,
    };
    const created = await accountOp<{ ok: boolean; reason?: string; account?: AccountView }>(env, accountId, { op: 'create', realm: realmOf(env), view });
    if (!created.ok || !created.account) continue;
    const indexed = await mutate<string, 'ok'>(env.CALIB, `${prefix(env)}/profile/${name}`, (current) => current ? stop('ok') : store(accountId, 'ok'));
    if (!indexed.ok) continue;
    const linked = await mutate<SubjectRow, 'ok' | 'lost' | 'covered'>(env.CALIB, key, (current) => {
      if (current?.apple_deleted) return stop('lost');
      if (consentCovers(authorizedAt, current?.consent_cutoff)) return stop('covered');
      if (bound && !bindingHolds(current, bound)) return stop('lost');
      if (!bound && current?.account_id) return stop('lost');
      if (!bound && (current?.generation ?? 0) + 1 !== generation) return stop('lost');
      return store(rememberSubject(current, { account_id: accountId, generation, apple_deleted: false }), 'ok');
    });
    if (!linked.ok) {
      if (linked.reason === 'covered') return reply({ error: 'reauthorization' }, 401);
      continue;
    }
    return issueInstallation(env, created.account, publicKey, issuedAt, verifiers, authorizedAt);
  }
  return storageFailed();
}

function googleConfigured(env: DeviceEnv): boolean {
  if (env.realm === 'fixture') return Boolean(env.SNAP_APP_ID);
  return Boolean(env.SNAP_APP_ID && env.DEVICE_ENROLL_AUD && env.ACCESS_TEAM_DOMAIN);
}

function appleConfigured(env: DeviceEnv): boolean {
  return googleConfigured(env) && (env.realm === 'fixture' || Boolean(env.SNAP_APPLE_AUDIENCE));
}

async function reconcileRetired(env: DeviceEnv, provider: Provider, issuer: string, subject: string): Promise<SubjectRow | null | Response> {
  const located = await subjectKey(env, provider, issuer, subject);
  const row = await readJson<SubjectRow>(env.CALIB, located.key);
  if (!row?.account_id) return row;
  const loaded = await accountOp<{ ok: boolean; account?: AccountView }>(env, row.account_id, { op: 'read', realm: realmOf(env) });
  if (!(loaded.account?.deleted && loaded.account.account_id === row.account_id && loaded.account.generation === row.generation && loaded.account.realm === realmOf(env))) return row;
  const settled = await mutate<SubjectRow, 'ok' | 'kept'>(env.CALIB, located.key, (current) => {
    if (current?.account_id !== row.account_id || current.generation !== row.generation) return stop('kept');
    const apple = current.apple_deleted === true || loaded.account?.apple_deleted === true;
    return store(rememberSubject(current, { account_id: null, generation: current.generation, apple_deleted: apple }), 'ok');
  });
  if (!settled.ok) return storageFailed();
  return readJson<SubjectRow>(env.CALIB, located.key);
}

async function handleGoogleEnrollGet(request: Request, env: DeviceEnv): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('enrollment_closed');
  if (!googleConfigured(env)) return reply({ error: 'service_misconfigured' }, 503);
  const url = new URL(request.url);
  const challenge = url.searchParams.get('challenge');
  if (!hex64(challenge) || [...url.searchParams.keys()].some((key) => key !== 'challenge')) return reply({ error: 'malformed' }, 400);
  const identity = await verifyEnrollmentJwt(request, env);
  if (identity instanceof Response) return identity;
  const hash = await sha256Hex(`${identity.issuer}\0${identity.subject}`);
  const reconciled = await reconcileRetired(env, 'google', identity.issuer, identity.subject);
  if (reconciled instanceof Response) return reconciled;
  const subject = reconciled;
  const now = Date.now();
  const rate = await takeRate(env.CALIB, `${prefix(env)}/rate/enroll/${hash}/${dayWindow(now)}`, DAILY_CODES);
  if (rate === 'limited') return retryAfter(86_400);
  if (rate === 'unavailable') return storageFailed();
  const code = randomToken();
  const row: CodeRow = {
    challenge, subject_hash: hash, issuer: identity.issuer, subject: identity.subject, provider: 'google',
    display_name: identity.displayName, generation: subject?.generation ?? 0, bound_account: subject?.account_id ?? null,
    exp: now + CODE_TTL_MS, used: false, state: 'open',
  };
  const saved = await mutate<CodeRow, 'ok'>(env.CALIB, `${prefix(env)}/code/${await sha256Hex(code)}`, (current) => current ? stop('ok') : store(row, 'ok'));
  if (!saved.ok) return storageFailed();
  return new Response(null, {
    status: 302,
    headers: { location: `snap-enroll://done?code=${code}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

async function finishGooglePost(request: Request, env: DeviceEnv, bytes: Uint8Array): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('enrollment_closed');
  const body = jsonObject(bytes);
  if (!body) return reply({ error: 'malformed' }, 400);
  const verifiers = deletionVerifiers(body);
  const proof = proofFields(body, env);
  if (!verifiers || !proof || typeof body.code !== 'string' || typeof body.verifier !== 'string') return reply({ error: 'malformed' }, 400);
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(body.verifier) || !/^[A-Za-z0-9_-]{43}$/.test(body.code)) return reply({ error: 'malformed' }, 400);
  const verifierHash = await sha256Hex(body.verifier);
  if (!await verifyP256(proof.publicKey, verifierHash, proof.signature)) return reply({ error: 'rejected' }, 401);
  let subject = '';
  let issuer = '';
  let displayName = 'Your profile';
  let generation = 0;
  let boundAccount: string | null = null;
  const consumed = await mutate<CodeRow, 'taken' | 'expired' | 'rejected'>(env.CALIB, `${prefix(env)}/code/${await sha256Hex(body.code)}`, (current) => {
    if (!current || current.used || current.state === 'used' || !constantTimeEqual(verifierHash, current.challenge)) return stop('rejected');
    if (Date.now() >= current.exp) return stop('expired');
    subject = current.subject;
    issuer = current.issuer;
    displayName = current.display_name;
    generation = current.generation;
    boundAccount = current.bound_account;
    return store({ ...current, used: true, state: 'used', subject: '' }, 'taken');
  });
  if (!consumed.ok || !subject) return reply({ error: consumed.ok ? 'rejected' : consumed.reason === 'expired' ? 'expired' : 'rejected' }, 401);
  return createAccount(env, 'google', issuer, subject, displayName, verifiers, proof.publicKey, Date.now(), null, { accountId: boundAccount, generation }, null);
}

async function handleAppleSession(request: Request, env: DeviceEnv): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('enrollment_closed');
  if (!appleConfigured(env)) return reply({ error: 'service_misconfigured' }, 503);
  const now = Date.now();
  const rate = await takeRate(env.CALIB, `${prefix(env)}/rate/apple-session/${await sha256Hex(clientAddress(request))}/${hourWindow(now)}`, HOURLY_APPLE_SESSIONS);
  if (rate === 'limited') return retryAfter(3600);
  if (rate === 'unavailable') return storageFailed();
  const sessionId = randomToken();
  const nonce = randomToken();
  const row: AppleSessionRow = { nonce, exp: now + SESSION_TTL_MS, used: false, issued_at: now };
  const saved = await mutate<AppleSessionRow, 'ok'>(env.CALIB, `${prefix(env)}/apple/${await sha256Hex(sessionId)}`, (current) => current ? stop('ok') : store(row, 'ok'));
  if (!saved.ok) return storageFailed();
  return reply({ session_id: sessionId, nonce });
}

async function handleAppleEnroll(env: DeviceEnv, bytes: Uint8Array): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('enrollment_closed');
  if (!appleConfigured(env)) return reply({ error: 'service_misconfigured' }, 503);
  const body = jsonObject(bytes);
  if (!body) return reply({ error: 'malformed' }, 400);
  const verifiers = deletionVerifiers(body);
  const proof = proofFields(body, env);
  if (!verifiers || !proof || typeof body.session_id !== 'string' || typeof body.identity_token !== 'string' || typeof body.authorization_code !== 'string') {
    return reply({ error: 'malformed' }, 400);
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(body.session_id) || !/^[A-Za-z0-9._-]{8,512}$/.test(body.authorization_code)) {
    return reply({ error: 'malformed' }, 400);
  }
  const secret = await appleClientSecret(env);
  if (!secret) return reply({ error: 'service_misconfigured' }, 503);
  const incoming = await verifyAppleIdentity(body.identity_token, env);
  if (!incoming) return reply({ error: 'rejected' }, 401);
  const sessionKey = `${prefix(env)}/apple/${await sha256Hex(body.session_id)}`;
  const session = await readJson<AppleSessionRow>(env.CALIB, sessionKey);
  if (!session || session.used) return reply({ error: 'rejected' }, 401);
  if (Date.now() >= session.exp) return reply({ error: 'expired' }, 401);
  if (!await fixedEqual(session.nonce, incoming.nonce)) return reply({ error: 'rejected' }, 401);
  if (!await verifyP256(proof.publicKey, incoming.nonce, proof.signature)) return reply({ error: 'rejected' }, 401);
  const subjectState = await readJson<SubjectRow>(env.CALIB, (await subjectKey(env, 'apple', APPLE_ISS, incoming.sub)).key);
  if (subjectState?.apple_deleted) return reply({ error: 'enrollment_fenced' }, 403);
  const subjectHash = await sha256Hex(`apple\0${APPLE_ISS}\0${incoming.sub}`);
  const exchangeKey = `${prefix(env)}/exchange/${subjectHash}`;
  const existingExchange = await readJson<ExchangeRow>(env.CALIB, exchangeKey);
  if (existingExchange?.state === 'unresolved') return reply({ error: 'exchange_unresolved' }, 503);
  const consumed = await mutate<AppleSessionRow, 'taken' | 'rejected'>(env.CALIB, sessionKey, (current) => {
    if (!current || current.used || Date.now() >= current.exp) return stop('rejected');
    return store({ ...current, used: true, nonce: '' }, 'taken');
  });
  if (!consumed.ok) return reply({ error: 'rejected' }, 401);
  const opened = await mutate<ExchangeRow, 'opened' | 'blocked'>(env.CALIB, exchangeKey, (current) => {
    if (current?.state === 'unresolved') return stop('blocked');
    return store({ state: 'unresolved', at: Date.now() }, 'opened');
  });
  if (!opened.ok) return reply({ error: 'exchange_unresolved' }, 503);
  let returned: { sub: string; nonce: string } | null = null;
  try {
    const response = await fetch(APPLE_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: body.authorization_code, client_id: env.SNAP_APP_ID ?? '', client_secret: secret,
      }),
    });
    if (!response.ok) return reply({ error: 'rejected' }, 401);
    const payload = await response.json() as { id_token?: unknown };
    if (typeof payload.id_token !== 'string') return reply({ error: 'rejected' }, 401);
    returned = await verifyAppleIdentity(payload.id_token, env);
  } catch {
    return reply({ error: 'rejected' }, 401);
  }
  if (!returned || returned.sub !== incoming.sub || !await fixedEqual(session.nonce, returned.nonce)) {
    return reply({ error: 'rejected' }, 401);
  }
  const stillFenced = await readJson<SubjectRow>(env.CALIB, (await subjectKey(env, 'apple', APPLE_ISS, incoming.sub)).key);
  if (stillFenced?.apple_deleted) return reply({ error: 'enrollment_fenced' }, 403);
  await mutate<ExchangeRow, 'settled'>(env.CALIB, exchangeKey, () => store({ state: 'settled', at: Date.now() }, 'settled'));
  return createAccount(env, 'apple', APPLE_ISS, incoming.sub, 'Your profile', verifiers, proof.publicKey, Date.now(), session.issued_at, null, session.issued_at);
}

async function appleClientSecret(env: DeviceEnv): Promise<string | null> {
  if (env.realm !== 'fixture' || !env.APPLE_CLIENT_SECRET_JWK || !env.APPLE_CLIENT_SECRET_KID || !env.APPLE_TEAM_ID || !env.SNAP_APP_ID) return null;
  try {
    const parsed: unknown = JSON.parse(env.APPLE_CLIENT_SECRET_JWK);
    if (!parsed || typeof parsed !== 'object') return null;
    const key = await importJWK(parsed as JsonWebKey, 'ES256');
    return await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: env.APPLE_CLIENT_SECRET_KID })
      .setIssuer(env.APPLE_TEAM_ID)
      .setSubject(env.SNAP_APP_ID)
      .setAudience(APPLE_ISS)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
  } catch {
    return null;
  }
}

function requiredPurpose(pathname: string): 'access' | 'delete' {
  return pathname === '/d/account/delete' ? 'delete' : 'access';
}

function bearer(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
  return match?.[1] ?? null;
}

async function loadLive(env: DeviceEnv, token: string): Promise<{ kind: 'live' | 'provider'; device: LiveDevice } | { kind: 'deleted' } | { kind: 'none' }> {
  const tokenHash = await sha256Hex(token);
  const route = await readJson<RouteRow>(env.CALIB, `${prefix(env)}/route/${tokenHash}`);
  if (!route) return { kind: 'none' };
  const loaded = await accountOp<{ kind: 'live' | 'provider' | 'deleted' | 'none'; account?: AccountView; installation?: AccountInstallation }>(env, route.accountId, { op: 'load', deviceId: route.deviceId, realm: realmOf(env) });
  if (!loaded.account || !loaded.installation || loaded.kind === 'none') return { kind: 'none' };
  if (loaded.account.deleted) return { kind: 'deleted' };
  if (loaded.installation.revoked) return { kind: 'none' };
  const device = { account: loaded.account, installation: loaded.installation, tokenHash };
  return loaded.kind === 'provider' || loaded.installation.provider_revoked ? { kind: 'provider', device } : { kind: 'live', device };
}

function sessionDenied(kind: 'deleted' | 'none', pathname: string): Response {
  if (pathname === '/d/session' && kind === 'deleted') return reply({ code: 'account_deleted' }, 410);
  return empty(401);
}

async function assertInstallation(request: Request, env: DeviceEnv, device: LiveDevice, body: Uint8Array): Promise<Response | 'provider' | null> {
  const raw = request.headers.get('x-opd-assertion');
  if (!raw || raw.length > 4096) return empty(401);
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return empty(401);
    parsed = value as Record<string, unknown>;
  } catch {
    return empty(401);
  }
  if (typeof parsed.challenge_id !== 'string' || typeof parsed.signature !== 'string' || typeof parsed.counter !== 'number') return empty(401);
  if ((parsed.purpose !== 'access' && parsed.purpose !== 'delete') || !Number.isSafeInteger(parsed.counter) || parsed.signature.length > 256) return empty(401);
  const url = new URL(request.url);
  const purpose = parsed.purpose;
  if (purpose !== requiredPurpose(url.pathname)) return empty(401);
  const message = [parsed.challenge_id, device.tokenHash, request.method, `${url.pathname}${url.search}`, await sha256Hex(body), String(parsed.counter), purpose].join('\n');
  if (!await verifyP256(device.installation.public_key, message, parsed.signature)) return empty(401);
  const challengeKey = `${prefix(env)}/challenge/${await sha256Hex(parsed.challenge_id)}`;
  const consumed = await mutate<ChallengeRow, 'ok' | 'reject'>(env.CALIB, challengeKey, (current) => {
    if (!current || current.used || Date.now() >= current.exp || current.purpose !== purpose) return stop('reject');
    if (purpose === 'delete' && current.generation !== device.account.generation) return stop('reject');
    if (current.device_id !== device.installation.device_id || !constantTimeEqual(current.token_hash, device.tokenHash)) return stop('reject');
    return store({ ...current, used: true }, 'ok');
  });
  if (!consumed.ok) return empty(401);
  const build = request.headers.get('x-opd-build');
  if (build && !/^[0-9A-Za-z._-]{1,40}$/.test(build)) return reply({ error: 'malformed' }, 400);
  const advanced = await accountOp<{ kind: string; account?: AccountView; installation?: AccountInstallation }>(env, device.account.account_id, {
    op: 'advance', realm: realmOf(env), deviceId: device.installation.device_id, counter: parsed.counter, build: build ?? null,
  });
  if (advanced.kind === 'provider') return 'provider';
  if (advanced.kind !== 'live' || !advanced.account || !advanced.installation) return advanced.kind === 'deleted' ? sessionDenied('deleted', new URL(request.url).pathname) : empty(401);
  device.account = advanced.account;
  device.installation = advanced.installation;
  return null;
}

async function gate(request: Request, env: DeviceEnv, body: Uint8Array, mode: 'token' | 'assertion'): Promise<{ device: LiveDevice } | { response: Response }> {
  const token = bearer(request);
  if (!token) return { response: empty(401) };
  const loaded = await loadLive(env, token);
  if (loaded.kind === 'deleted' || loaded.kind === 'none') return { response: sessionDenied(loaded.kind, new URL(request.url).pathname) };
  if (loaded.kind === 'provider' && mode === 'token') return { device: loaded.device };
  if (mode === 'assertion') {
    const failed = await assertInstallation(request, env, loaded.device, body);
    if (failed && failed !== 'provider') return { response: failed };
    if (failed === 'provider' || loaded.kind === 'provider') {
      if (new URL(request.url).pathname === '/d/session') return { response: reply({ code: 'provider_revoked' }, 401) };
      return { response: empty(401) };
    }
  } else if (loaded.kind === 'provider') {
    return { device: loaded.device };
  }
  return { device: loaded.device };
}

function scopedProfile(siteKey: string): string | null {
  const priv = /\/private\/([a-z0-9][a-z0-9-]{0,31})\//.exec(siteKey);
  if (priv?.[1]) return priv[1];
  const directory = /\/profiles\/([a-z0-9][a-z0-9-]{0,31})\//.exec(siteKey);
  if (directory?.[1]) return directory[1];
  const file = siteKey.split('/').pop() ?? '';
  const flat = /^(?:passes|top5|top_24h|status)_([a-z0-9][a-z0-9-]{0,31})\.json$/.exec(file);
  return flat?.[1] ?? null;
}

async function handleManifest(env: DeviceEnv, device: LiveDevice, head: boolean): Promise<Response> {
  return accountRelease(env, device.account.account_id, { op: 'emit-manifest', deviceId: device.installation.device_id, head });
}

async function handleArtifact(request: Request, env: DeviceEnv, device: LiveDevice, head: boolean): Promise<Response> {
  const url = new URL(request.url);
  if (url.search) return empty(404);
  const match = /^\/d\/v\/([A-Za-z0-9._-]{1,64})\/(.+)$/.exec(url.pathname);
  if (!match?.[1] || !match[2] || match[2].includes('..') || match[2].includes('//') || match[2].includes('\\')) return empty(404);
  const siteKey = `v/${match[1]}/${match[2]}`;
  const scoped = scopedProfile(siteKey);
  if (scoped && scoped !== device.account.profile.name) return empty(404);
  const headers: Record<string, string> = {};
  const matchHeader = request.headers.get('if-none-match');
  const modifiedSince = request.headers.get('if-modified-since');
  if (matchHeader !== null) headers['if-none-match'] = matchHeader;
  if (modifiedSince !== null) headers['if-modified-since'] = modifiedSince;
  return accountRelease(env, device.account.account_id, {
    deviceId: device.installation.device_id, profile: device.account.profile.name, key: siteKey, version: match[1], head, headers,
  });
}

function parseTargets(value: unknown): TargetRow[] | null {
  if (!Array.isArray(value) || value.length > MAX_TARGETS) return null;
  const rows: TargetRow[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).length !== 4 || typeof record.id !== 'string' || !/^[a-z0-9:_-]{1,64}$/.test(record.id)) return null;
    if (typeof record.name !== 'string' || record.name.length < 1 || record.name.length > 80 || /[\u0000-\u001f\u007f]/.test(record.name)) return null;
    if (typeof record.lat !== 'number' || typeof record.lon !== 'number' || !Number.isFinite(record.lat) || !Number.isFinite(record.lon)) return null;
    if (record.lat < -90 || record.lat > 90 || record.lon < -180 || record.lon > 180) return null;
    rows.push({ id: record.id, name: record.name, lat: record.lat, lon: record.lon });
  }
  return rows;
}

async function handleTargets(request: Request, env: DeviceEnv, device: LiveDevice, name: string, bytes: Uint8Array): Promise<Response> {
  if (!isValidProfileName(name)) return empty(404);
  if (name !== device.account.profile.name) return sharingUnavailable();
  if (request.method === 'GET' || request.method === 'HEAD') {
    return accountRelease(env, device.account.account_id, {
      op: 'emit-targets', deviceId: device.installation.device_id, profile: name, head: request.method === 'HEAD',
    });
  }
  if (request.method !== 'PUT') return new Response('method not allowed', { status: 405 });
  const body = jsonObject(bytes);
  if (!body || Object.keys(body).length !== 1) return reply({ error: 'malformed' }, 400);
  if (Array.isArray(body.targets) && body.targets.length > MAX_TARGETS) return reply({ error: 'quota' }, 429);
  const nextTargets = parseTargets(body.targets);
  if (!nextTargets) return reply({ error: 'malformed' }, 400);
  const saved = await accountOp<{ ok: boolean; status?: number; targets?: TargetRow[]; revision?: number }>(env, device.account.account_id, {
    op: 'targets', method: 'PUT', realm: realmOf(env), deviceId: device.installation.device_id, profile: name,
    targets: nextTargets, ifMatch: request.headers.get('if-match'),
  });
  if (!saved.ok) {
    if (saved.status === 428 || saved.status === 412) return new Response(null, { status: saved.status, headers: { 'cache-control': 'private, no-store' } });
    return empty(401);
  }
  return reply({ ok: true, targets: saved.targets ?? nextTargets, revision: saved.revision }, 200, { etag: `"${saved.revision}"` });
}

async function handleLog(env: DeviceEnv, device: LiveDevice, bytes: Uint8Array): Promise<Response> {
  const body = jsonObject(bytes);
  if (!body || !Array.isArray(body.actions) || Object.keys(body).length !== 1) return reply({ error: 'malformed' }, 400);
  if (body.actions.length < 1) return reply({ error: 'malformed' }, 400);
  if (body.actions.some((action) => action !== 'shoot' && action !== 'skip' && action !== 'rate')) return reply({ error: 'malformed' }, 400);
  const admitted = body.actions.length;
  const saved = await accountOp<{ ok: boolean; reason?: string }>(env, device.account.account_id, {
    op: 'log', deviceId: device.installation.device_id, count: admitted,
  });
  if (!saved.ok) return reply({ error: saved.reason === 'quota' ? 'quota' : 'rejected' }, saved.reason === 'quota' ? 429 : 401);
  return reply({ error: 'log_settlement_closed' }, 503);
}

async function handleDelete(env: DeviceEnv, device: LiveDevice, bytes: Uint8Array): Promise<Response> {
  const body = jsonObject(bytes);
  if (!body || typeof body.key !== 'string' || typeof body.receipt !== 'string' || typeof body.attempt_id !== 'string' || Object.keys(body).length !== 3) {
    return reply({ error: 'malformed' }, 400);
  }
  if (body.key.length < 32 || body.key.length > 128 || !/^[A-Za-z0-9_-]{43}$/.test(body.receipt) || !/^[A-Za-z0-9_-]{16,128}$/.test(body.attempt_id)) {
    return reply({ error: 'rejected' }, 401);
  }
  const digest = await sha256Hex(body.key);
  if (!constantTimeEqual(digest, device.account.deletion_verifier)) return reply({ error: 'rejected' }, 401);
  const attemptDigest = await sha256Hex(body.attempt_id);
  const receiptHash = await sha256Hex(body.receipt);
  const jobKey = `${prefix(env)}/job/${receiptHash}`;
  const existing = await readJson<DeletionJob>(env.CALIB, jobKey);
  if (existing) {
    if (!constantTimeEqual(existing.attempt_digest, attemptDigest) || existing.account_id !== device.account.account_id || existing.generation !== device.account.generation) {
      return reply({ error: 'receipt_conflict' }, 409);
    }
    return continueDeletion(env, existing, jobKey, digest);
  }
  const claimed = await mutate<DeletionJob, 'ok' | 'conflict'>(env.CALIB, jobKey, (current) => {
    if (current) return stop('conflict');
    return store({
      attempt_digest: attemptDigest, account_id: device.account.account_id, generation: device.account.generation,
      device_id: device.installation.device_id, status: 'claimed',
    }, 'ok');
  });
  if (!claimed.ok) return reply({ error: 'receipt_conflict' }, 409);
  const job = await readJson<DeletionJob>(env.CALIB, jobKey);
  if (!job) return storageFailed();
  return continueDeletion(env, job, jobKey, digest);
}

async function continueDeletion(env: DeviceEnv, job: DeletionJob, jobKey: string, digest: string): Promise<Response> {
  const retired = await accountOp<{ ok: boolean; reason?: string; generation?: number; appleDeleted?: boolean; subjectHash?: string; acceptedAt?: number }>(env, job.account_id, {
    op: 'retire', digest, deviceId: job.device_id, generation: job.generation,
    receiptHash: jobKey.slice(jobKey.lastIndexOf('/') + 1), attemptDigest: job.attempt_digest,
  });
  if (!retired.ok) return reply({ error: retired.reason === 'conflict' ? 'receipt_conflict' : 'rejected' }, retired.reason === 'conflict' ? 409 : 401);
  const generation = retired.generation ?? job.generation;
  const subjectHash = retired.subjectHash;
  if (!subjectHash) return storageFailed();
  const settled = await mutate<SubjectRow, 'ok' | 'settled' | 'kept'>(env.CALIB, `${prefix(env)}/subject/${subjectHash}`, (current) => {
    if (current?.account_id === job.account_id && current.generation === generation) {
      const apple = current.apple_deleted === true || retired.appleDeleted === true;
      return store(rememberSubject(current, { account_id: null, generation, apple_deleted: apple }), 'ok');
    }
    return stop(current && current.account_id == null && current.generation === generation ? 'settled' : 'kept');
  });
  if (!settled.ok && settled.reason !== 'settled' && settled.reason !== 'kept') return storageFailed();
  const marked = await mutate<DeletionJob, 'ok'>(env.CALIB, jobKey, (current) => current ? store({ ...current, status: 'retired', accepted_at: retired.acceptedAt }, 'ok') : stop('ok'));
  if (!marked.ok) return storageFailed();
  return reply({ ok: true, status: 'retired' }, 202);
}

async function handleDeletionResume(request: Request, env: DeviceEnv): Promise<Response> {
  const receipt = bearer(request);
  const attempt = request.headers.get('x-opd-attempt') ?? '';
  if (!receipt || !/^[A-Za-z0-9_-]{16,128}$/.test(attempt)) return empty(401);
  const attemptDigest = await sha256Hex(attempt);
  const receiptHash = await sha256Hex(receipt);
  const jobKey = `${prefix(env)}/job/${receiptHash}`;
  const job = await readJson<DeletionJob>(env.CALIB, jobKey);
  if (!job || !constantTimeEqual(job.attempt_digest, attemptDigest)) return empty(401);
  const loaded = await accountOp<{ ok: boolean; account?: AccountView }>(env, job.account_id, { op: 'read', realm: realmOf(env) });
  if (!loaded.account || loaded.account.account_id !== job.account_id || loaded.account.generation !== job.generation) return empty(401);
  return continueDeletion(env, job, jobKey, loaded.account.deletion_verifier);
}

async function handleDeletionStatus(request: Request, env: DeviceEnv): Promise<Response> {
  const receipt = bearer(request);
  const attempt = request.headers.get('x-opd-attempt') ?? '';
  if (!receipt || !/^[A-Za-z0-9_-]{16,128}$/.test(attempt)) return empty(401);
  const job = await readJson<DeletionJob>(env.CALIB, `${prefix(env)}/job/${await sha256Hex(receipt)}`);
  if (!job || !constantTimeEqual(job.attempt_digest, await sha256Hex(attempt))) return empty(401);
  const acceptance = await accountOp<{ accepted: boolean; accepted_at?: number }>(env, job.account_id, {
    op: 'acceptance', receiptHash: await sha256Hex(receipt), attemptDigest: job.attempt_digest, generation: job.generation,
  });
  if (!acceptance.accepted || typeof acceptance.accepted_at !== 'number') return reply({ status: 'claimed' });
  return reply({ status: 'retired', accepted_at: acceptance.accepted_at });
}

async function handleRevoke(request: Request, env: DeviceEnv, body: Uint8Array): Promise<Response> {
  const token = bearer(request);
  if (!token) return empty(401);
  const proof = await readJson<RouteRow>(env.CALIB, `${prefix(env)}/revoke/${await sha256Hex(token)}`);
  if (proof) {
    if (!await revokeDevice(env, proof.accountId, proof.deviceId)) return empty(401);
    return reply({ ok: true });
  }
  const gated = await gate(request, env, body, 'assertion');
  if ('response' in gated) return gated.response;
  if (!await revokeDevice(env, gated.device.account.account_id, gated.device.installation.device_id)) return empty(401);
  return reply({ ok: true });
}

async function revokeDevice(env: DeviceEnv, accountId: string, deviceId: string): Promise<boolean> {
  const committed = await accountOp<{ ok: boolean }>(env, accountId, { op: 'revoke', deviceId });
  return committed.ok;
}

async function handleChallenge(request: Request, env: DeviceEnv): Promise<Response> {
  const gated = await gate(request, env, new Uint8Array(), 'token');
  if ('response' in gated) return gated.response;
  const now = Date.now();
  const rate = await takeRate(env.CALIB, `${prefix(env)}/rate/challenge/${gated.device.installation.device_id}/${hourWindow(now)}`, HOURLY_CHALLENGES);
  if (rate === 'limited') return retryAfter(3600);
  if (rate === 'unavailable') return storageFailed();
  return issueChallenge(env, gated.device, 'access', now);
}

async function issueChallenge(env: DeviceEnv, device: LiveDevice, purpose: 'access' | 'delete', now: number): Promise<Response> {
  const challengeId = randomToken();
  const row: ChallengeRow = {
    device_id: device.installation.device_id, token_hash: device.tokenHash, exp: now + CHALLENGE_TTL_MS,
    used: false, purpose, generation: device.account.generation,
  };
  const saved = await mutate<ChallengeRow, 'ok'>(env.CALIB, `${prefix(env)}/challenge/${await sha256Hex(challengeId)}`, (current) => current ? stop('ok') : store(row, 'ok'));
  if (!saved.ok) return storageFailed();
  return reply({ challenge_id: challengeId });
}

async function handleDeleteChallenge(request: Request, env: DeviceEnv): Promise<Response> {
  const gated = await gate(request, env, new Uint8Array(), 'token');
  if ('response' in gated) return gated.response;
  const now = Date.now();
  const rate = await takeRate(env.CALIB, `${prefix(env)}/rate/challenge/${gated.device.installation.device_id}/${hourWindow(now)}`, HOURLY_CHALLENGES);
  if (rate === 'limited') return retryAfter(3600);
  if (rate === 'unavailable') return storageFailed();
  return issueChallenge(env, gated.device, 'delete', now);
}

async function handlePublicElements(request: Request, env: DeviceEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.search || url.pathname !== '/d/public/iss-elements.json') return empty(404);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
  try {
    const obj = await env.SITE.get('public/iss-elements.json');
    if (!obj) return empty(404);
    const headers = new Headers();
    headers.set('cache-control', 'public, max-age=300');
    headers.set('content-type', obj.httpMetadata?.contentType ?? 'application/json');
    headers.set('vary', 'origin');
    const origin = request.headers.get('origin');
    if (origin && PUBLIC_ORIGINS.has(origin)) headers.set('access-control-allow-origin', origin);
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 200, headers });
  } catch {
    return storageFailed();
  }
}

function notificationJwt(bytes: Uint8Array): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  if (Object.keys(body).length !== 1 || typeof body.payload !== 'string' || body.payload.length > 8192) return null;
  return body.payload;
}

function eventMillis(value: number): number | null {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const start = value < 1_000_000_000_000 ? value * 1000 : value;
  const cutoff = start + (value < 1_000_000_000_000 ? 999 : 0) + CONSENT_SKEW_MS;
  return Number.isSafeInteger(cutoff) ? cutoff : null;
}

async function handleNotification(env: DeviceEnv, bytes: Uint8Array): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('provider_notifications_closed');
  const token = notificationJwt(bytes);
  if (!token) return reply({ error: 'rejected' }, 401);
  let payload: JWTPayload;
  try {
    if (!appleKeys) appleKeys = createRemoteJWKSet(new URL(APPLE_KEYS), { timeoutDuration: 5000 });
    const verified = await jwtVerify(token, appleKeys, {
      issuer: APPLE_ISS, audience: FIXTURE_APPLE_AUDIENCE, algorithms: ['RS256'], requiredClaims: ['iat', 'jti'],
    });
    payload = verified.payload;
  } catch {
    return reply({ error: 'rejected' }, 401);
  }
  const event = appleEnvelope(payload);
  if (!event) return reply({ error: 'rejected' }, 401);
  const noticeKey = `${prefix(env)}/notice/${payload.jti}`;
  const prior = await readJson<NoticeRow>(env.CALIB, noticeKey);
  if (prior) return reply({ ok: true, event: prior.event });
  const subjectRecord = await subjectKey(env, 'apple', APPLE_ISS, event.sub);
  let committed = false;
  if (event.type === 'account-deleted') {
    for (let attempt = 0; attempt < 3 && !committed; attempt += 1) {
      const current = await readJson<SubjectRow>(env.CALIB, subjectRecord.key);
      if (current?.account_id) {
        const retired = await accountOp<{ ok: boolean }>(env, current.account_id, { op: 'provider-delete', appleDeleted: true });
        if (!retired.ok) return storageFailed();
        const fenced = await mutate<SubjectRow, 'ok' | 'moved'>(env.CALIB, subjectRecord.key, (row) => {
          if (row?.account_id && row.account_id !== current.account_id) return stop('moved');
          if ((row?.generation ?? 0) !== (current.generation ?? 0)) return stop('moved');
          return store(rememberSubject(row, { account_id: null, generation: current.generation ?? 0, apple_deleted: true }), 'ok');
        });
        if (fenced.ok) committed = true;
        else if (fenced.reason !== 'moved') return storageFailed();
      } else {
        const fenced = await mutate<SubjectRow, 'ok' | 'moved'>(env.CALIB, subjectRecord.key, (row) => {
          if (row?.account_id) return stop('moved');
          return store(rememberSubject(row, { account_id: null, generation: row?.generation ?? current?.generation ?? 0, apple_deleted: true }), 'ok');
        });
        if (fenced.ok) committed = true;
        else if (fenced.reason !== 'moved') return storageFailed();
      }
    }
  } else {
    const recorded = await mutate<SubjectRow, 'ok'>(env.CALIB, subjectRecord.key, (row) => store(rememberSubject(row, {
      account_id: row?.account_id ?? null, generation: row?.generation ?? 0, apple_deleted: row?.apple_deleted === true,
    }, Math.max(row?.consent_cutoff ?? 0, event.eventTime)), 'ok'));
    if (!recorded.ok) return storageFailed();
    if (recorded.value.account_id) {
      const withdrawn = await accountOp<{ ok: boolean }>(env, recorded.value.account_id, { op: 'withdraw-until', eventTime: event.eventTime });
      committed = withdrawn.ok;
    } else {
      committed = true;
    }
  }
  if (!committed) return storageFailed();
  const noticed = await mutate<NoticeRow, 'ok'>(env.CALIB, noticeKey, (current) => current ? store(current, 'ok') : store({ event: event.type }, 'ok'));
  if (!noticed.ok) return storageFailed();
  return reply({ ok: true, event: event.type });
}

function appleEnvelope(payload: JWTPayload): { type: string; sub: string; eventTime: number } | null {
  if (typeof payload.jti !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(payload.jti) || Object.hasOwn(payload, 'event')) return null;
  const events = payload.events;
  if (!events || typeof events !== 'object' || Array.isArray(events)) return null;
  const event = events as Record<string, unknown>;
  const eventTime = typeof event.event_time === 'number' ? eventMillis(event.event_time) : null;
  if ((event.type !== 'consent-revoked' && event.type !== 'account-deleted') || typeof event.sub !== 'string' || eventTime === null) return null;
  return { type: event.type, sub: event.sub, eventTime };
}

async function dispatchDevice(request: Request, env: DeviceEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (request.method === 'OPTIONS') {
      if (path === '/d/public/iss-elements.json') {
        const headers = new Headers({ vary: 'origin' });
        const origin = request.headers.get('origin');
        if (origin && PUBLIC_ORIGINS.has(origin)) headers.set('access-control-allow-origin', origin);
        return new Response(null, { status: 204, headers });
      }
      return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
    }
    if (path === '/d/public/iss-elements.json') return await handlePublicElements(request, env);
    if (path === '/api/device/enroll') {
      if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
      return await handleGoogleEnrollGet(request, env);
    }
    if (path === '/d/enroll/apple/session') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleAppleSession(request, env);
    }
    const bytes = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array() : await readBody(request);
    if (!bytes) return reply({ error: 'malformed' }, 400);
    if (path === '/d/enroll') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await finishGooglePost(request, env, bytes);
    }
    if (path === '/d/enroll/apple') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleAppleEnroll(env, bytes);
    }
    if (path === '/d/provider/apple/notifications') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleNotification(env, bytes);
    }
    if (path === '/d/installations/revoke') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleRevoke(request, env, bytes);
    }
    if (path === '/d/challenge') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleChallenge(request, env);
    }
    if (path === '/d/account/delete/challenge') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleDeleteChallenge(request, env);
    }
    if (path === '/d/account/delete/resume') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleDeletionResume(request, env);
    }
    if (path === '/d/account/delete/status') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
      const status = await handleDeletionStatus(request, env);
      return request.method === 'HEAD' ? new Response(null, { status: status.status, headers: status.headers }) : status;
    }
    const needsAssertion = path === '/d/session' || path === '/d/manifest.json' || path.startsWith('/d/v/')
      || path.startsWith('/d/profiles/') || path === '/d/api/log' || path === '/d/account/delete';
    if (!needsAssertion) return empty(401);
    const gated = await gate(request, env, bytes, 'assertion');
    if ('response' in gated) return gated.response;
    if (path === '/d/session') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
      return accountRelease(env, gated.device.account.account_id, {
        op: 'emit-session', deviceId: gated.device.installation.device_id, head: request.method === 'HEAD',
      });
    }
    if (path === '/d/manifest.json') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
      return await handleManifest(env, gated.device, request.method === 'HEAD');
    }
    if (path.startsWith('/d/v/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405 });
      return await handleArtifact(request, env, gated.device, request.method === 'HEAD');
    }
    const target = /^\/d\/profiles\/([a-z0-9][a-z0-9-]{0,31})\/targets$/.exec(path);
    if (target?.[1]) return await handleTargets(request, env, gated.device, target[1], bytes);
    if (path === '/d/api/log') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleLog(env, gated.device, bytes);
    }
    if (path === '/d/account/delete') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      return await handleDelete(env, gated.device, bytes);
    }
    return empty(401);
  } catch {
    return storageFailed();
  }
}

export async function handleDeviceRequest(request: Request, env: DeviceEnv): Promise<Response> {
  return dispatchDevice(request, { ...env, realm: 'production' });
}

export async function handleFixtureDeviceRequest(request: Request, env: DeviceEnv): Promise<Response> {
  const bound: DeviceEnv = { ...env, realm: 'fixture' };
  if (isOwnerDevicePath(new URL(request.url).pathname)) return ownerRoutes(request, bound);
  return dispatchDevice(request, bound);
}

function ownerSubjects(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(raw.split(',').map((subject) => subject.trim()).filter((subject) => subject.length > 0));
}

async function ownerIdentity(request: Request, env: DeviceEnv): Promise<Response | null> {
  const auth = await authenticateCalibration(request, env, true);
  if ('denied' in auth) return auth.denied;
  if (auth.principal.kind !== 'access') return empty(401);
  if (!ownerSubjects(env.ACCESS_OWNER_SUBJECTS).has(auth.principal.subject)) return reply({ error: 'not_owner' }, 403);
  return null;
}

export async function handleOwnerDeviceRequest(request: Request, env: DeviceEnv): Promise<Response> {
  return ownerRoutes(request, { ...env, realm: 'production' });
}

async function ownerRoutes(request: Request, env: DeviceEnv): Promise<Response> {
  try {
    const denied = await ownerIdentity(request, env);
    if (denied) return denied;
    const url = new URL(request.url);
    if (url.pathname === '/api/owner/devices' && request.method === 'GET') {
      const ids = await readJson<string[]>(env.CALIB, indexKey(env)) ?? [];
      const devices = [];
      for (const pair of ids) {
        const [accountId, deviceId] = pair.split(':');
        if (!accountId || !deviceId) continue;
        const loaded = await accountOp<{ kind: string; account?: AccountView; installation?: AccountInstallation }>(env, accountId, { op: 'load', deviceId, realm: realmOf(env) });
        if (!loaded.installation) continue;
        devices.push({
          device_id: loaded.installation.device_id,
          account_id: loaded.installation.account_id,
          profile: loaded.account?.profile.name ?? null,
          build: loaded.installation.build,
          revoked: loaded.installation.revoked,
          provider_revoked: loaded.installation.provider_revoked,
        });
      }
      return reply({ devices });
    }
    const revoke = /^\/api\/owner\/devices\/([a-f0-9]{32})\/revoke$/.exec(url.pathname);
    if (revoke?.[1]) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const ids = await readJson<string[]>(env.CALIB, indexKey(env)) ?? [];
      const pair = ids.find((item) => item.endsWith(`:${revoke[1]}`));
      const [accountId, deviceId] = pair?.split(':') ?? [];
      if (!accountId || !deviceId) return empty(404);
      if (!await revokeDevice(env, accountId, deviceId)) return empty(404);
      return reply({ ok: true });
    }
    if (url.pathname === '/api/owner/grants') {
      if (request.method !== 'POST' && request.method !== 'DELETE') return new Response('method not allowed', { status: 405 });
      return sharingUnavailable();
    }
    return empty(404);
  } catch {
    return storageFailed();
  }
}
