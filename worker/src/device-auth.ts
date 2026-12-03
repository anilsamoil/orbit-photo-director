import { createRemoteJWKSet, errors, importJWK, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { authenticateCalibration, type CalibrationAuthEnv } from './calibration-auth';
import { constantTimeEqual, isValidProfileName, jsonResponse } from './shared';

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
  grants: ProfileRef[];
  deleted: boolean;
  deletion_verifier: string;
  spare_verifier: string;
  installation_count: number;
  log_count: number;
  targets_by_profile: Record<string, TargetRow[]>;
  credential_issued_at: number;
  realm: 'production' | 'fixture';
}

interface SubjectRow {
  account_id: string | null;
  generation: number;
  apple_deleted: boolean;
}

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
  committed: boolean;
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
  attempt_id: string;
  account_id: string;
  generation: number;
  status: 'pending' | 'complete';
  accepted_at: number;
}

interface NoticeRow { event: string }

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

function prefix(env: DeviceEnv): string {
  return env.realm === 'fixture' ? '_fx' : '_device';
}

function enrollmentOpen(env: DeviceEnv): boolean {
  return env.realm === 'fixture';
}

function empty(status: number): Response {
  return new Response(null, { status, headers: { 'cache-control': 'private, no-store' } });
}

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

async function reconcileUncommitted(env: DeviceEnv, accountId: string): Promise<void> {
  const pendingKey = `${prefix(env)}/pending/${accountId}`;
  const pending = await readJson<string>(env.CALIB, pendingKey);
  if (!pending) return;
  const installation = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${pending}`);
  if (installation && installation.committed !== true) {
    await env.CALIB.delete(`${prefix(env)}/token/${installation.token_hash}`);
    await env.CALIB.delete(`${prefix(env)}/install/${pending}`);
  }
  await env.CALIB.delete(pendingKey);
}

async function issueInstallation(
  env: DeviceEnv, account: AccountRow, publicKey: string, issuedAt: number,
): Promise<Response> {
  await reconcileUncommitted(env, account.account_id);
  const fresh = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${account.account_id}`);
  if (!fresh || fresh.deleted) return reply({ error: 'rejected' }, 401);
  if (fresh.installation_count >= MAX_INSTALLATIONS) return reply({ error: 'quota' }, 429);
  const token = randomToken();
  const revokeProof = randomToken();
  const tokenHash = await sha256Hex(token);
  const deviceId = randomHex();
  const installation: InstallationRow = {
    device_id: deviceId, account_id: account.account_id, public_key: publicKey, counter: 0,
    revoked: false, provider_revoked: false, realm: env.realm === 'fixture' ? 'fixture' : 'production',
    build: null, token_hash: tokenHash, issued_at: issuedAt, committed: false,
  };
  const staged = await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${deviceId}`, (current) => current ? stop('ok') : store(installation, 'ok'));
  if (!staged.ok) return storageFailed();
  await mutate<string, 'ok'>(env.CALIB, `${prefix(env)}/pending/${account.account_id}`, () => store(deviceId, 'ok'));
  const tokenRow = await mutate<string, 'ok'>(env.CALIB, `${prefix(env)}/token/${tokenHash}`, (current) => current ? stop('ok') : store(deviceId, 'ok'));
  const revokeRow = await mutate<string, 'ok'>(env.CALIB, `${prefix(env)}/revoke/${await sha256Hex(revokeProof)}`, (current) => current ? stop('ok') : store(deviceId, 'ok'));
  if (!tokenRow.ok || !revokeRow.ok) return storageFailed();
  const committed = await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${deviceId}`, (current) => current ? store({ ...current, committed: true }, 'ok') : stop('ok'));
  if (!committed.ok) return storageFailed();
  const bumped = await mutate<AccountRow, 'ok' | 'quota' | 'deleted'>(env.CALIB, `${prefix(env)}/account/${account.account_id}`, (current) => {
    if (!current || current.deleted) return stop('deleted');
    if (current.installation_count >= MAX_INSTALLATIONS) return stop('quota');
    return store({ ...current, installation_count: current.installation_count + 1, credential_issued_at: issuedAt }, 'ok');
  });
  if (!bumped.ok) return reply({ error: bumped.reason === 'quota' ? 'quota' : 'rejected' }, bumped.reason === 'quota' ? 429 : 401);
  await env.CALIB.delete(`${prefix(env)}/pending/${account.account_id}`);
  if (!await appendIndex(env.CALIB, `${prefix(env)}/index/installations`, deviceId)) return reply({ error: 'quota' }, 429);
  return reply({
    token, revoke_proof: revokeProof, device_id: deviceId, profile: account.profile,
  });
}

async function createAccount(
  env: DeviceEnv, provider: Provider, issuer: string, subject: string, displayName: string,
  verifiers: { primary: string; spare: string }, publicKey: string, issuedAt: number,
  notBefore: number | null, boundGeneration: number | null,
): Promise<Response> {
  const located = await subjectKey(env, provider, issuer, subject);
  const key = located.key;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const subjectRow = await readJson<SubjectRow>(env.CALIB, key);
    if (subjectRow?.apple_deleted) return reply({ error: 'enrollment_fenced' }, 403);
    if (boundGeneration !== null && (subjectRow?.generation ?? 0) !== boundGeneration) return reply({ error: 'rejected' }, 401);
    if (subjectRow?.account_id) {
      if (await readJson(env.CALIB, `${prefix(env)}/fence/${subjectRow.account_id}`)) return reply({ error: 'enrollment_fenced' }, 403);
      const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${subjectRow.account_id}`);
      if (!account || account.deleted) return reply({ error: 'rejected' }, 401);
      if (notBefore !== null && notBefore < account.credential_issued_at) return reply({ error: 'rejected' }, 401);
      return issueInstallation(env, account, publicKey, issuedAt);
    }
    const generation = boundGeneration === null ? (subjectRow?.generation ?? 0) + 1 : boundGeneration + 1;
    const name = await profileName(issuer, subject, generation);
    const account: AccountRow = {
      account_id: randomHex(), generation, provider, issuer, subject_hash: located.hash,
      profile: { name, displayName }, grants: [], deleted: false, deletion_verifier: verifiers.primary,
      spare_verifier: verifiers.spare, installation_count: 0, log_count: 0, targets_by_profile: { [name]: [] },
      credential_issued_at: issuedAt, realm: env.realm === 'fixture' ? 'fixture' : 'production',
    };
    const saved = await mutate<AccountRow, 'ok'>(env.CALIB, `${prefix(env)}/account/${account.account_id}`, (current) => current ? stop('ok') : store(account, 'ok'));
    if (!saved.ok) continue;
    const linked = await mutate<SubjectRow, 'ok' | 'lost'>(env.CALIB, key, (current) => {
      if (current?.apple_deleted) return stop('lost');
      if (current?.account_id) return stop('lost');
      if ((current?.generation ?? 0) + 1 !== generation) return stop('lost');
      return store({ account_id: account.account_id, generation, apple_deleted: false }, 'ok');
    });
    if (!linked.ok) continue;
    const indexed = await mutate<string, 'ok'>(env.CALIB, `${prefix(env)}/profile/${name}`, (current) => current ? stop('ok') : store(account.account_id, 'ok'));
    if (!indexed.ok) continue;
    if (!await appendIndex(env.CALIB, `${prefix(env)}/index/accounts`, account.account_id)) return reply({ error: 'quota' }, 429);
    return issueInstallation(env, account, publicKey, issuedAt);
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

async function handleGoogleEnrollGet(request: Request, env: DeviceEnv): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('enrollment_closed');
  if (!googleConfigured(env)) return reply({ error: 'service_misconfigured' }, 503);
  const url = new URL(request.url);
  const challenge = url.searchParams.get('challenge');
  if (!hex64(challenge) || [...url.searchParams.keys()].some((key) => key !== 'challenge')) return reply({ error: 'malformed' }, 400);
  const identity = await verifyEnrollmentJwt(request, env);
  if (identity instanceof Response) return identity;
  const hash = await sha256Hex(`${identity.issuer}\0${identity.subject}`);
  const subject = await readJson<SubjectRow>(env.CALIB, (await subjectKey(env, 'google', identity.issuer, identity.subject)).key);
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
  const codeKey = `${prefix(env)}/code/${await sha256Hex(body.code)}`;
  const locked = await mutate<CodeRow, 'locked' | 'expired' | 'rejected'>(env.CALIB, codeKey, (current) => {
    if (!current || current.used || current.state === 'staging' || current.state === 'used' || !constantTimeEqual(verifierHash, current.challenge)) return stop('rejected');
    if (Date.now() >= current.exp) return stop('expired');
    subject = current.subject;
    issuer = current.issuer;
    displayName = current.display_name;
    generation = current.generation;
    boundAccount = current.bound_account;
    return store({ ...current, state: 'staging' }, 'locked');
  });
  if (!locked.ok || !subject) return reply({ error: locked.ok ? 'rejected' : locked.reason === 'expired' ? 'expired' : 'rejected' }, 401);
  const live = await readJson<SubjectRow>(env.CALIB, (await subjectKey(env, 'google', issuer, subject)).key);
  if ((live?.generation ?? 0) !== generation || (live?.account_id ?? null) !== boundAccount) {
    await mutate<CodeRow, 'open'>(env.CALIB, codeKey, (current) => current ? store({ ...current, state: 'open' }, 'open') : stop('open'));
    return reply({ error: 'rejected' }, 401);
  }
  const created = await createAccount(env, 'google', issuer, subject, displayName, verifiers, proof.publicKey, Date.now(), null, generation);
  if (created.status >= 400) {
    await mutate<CodeRow, 'open'>(env.CALIB, codeKey, (current) => current && current.state === 'staging' ? store({ ...current, state: 'open' }, 'open') : stop('open'));
    return created;
  }
  await mutate<CodeRow, 'used'>(env.CALIB, codeKey, (current) => current ? store({ ...current, used: true, state: 'used', subject: '' }, 'used') : stop('used'));
  return created;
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
  const secret = await appleClientSecret(env);
  if (!secret) return reply({ error: 'service_misconfigured' }, 503);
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
  return createAccount(env, 'apple', APPLE_ISS, incoming.sub, 'Your profile', verifiers, proof.publicKey, Date.now(), session.issued_at, null);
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
  if (await readJson(env.CALIB, `${prefix(env)}/deleted/${tokenHash}`)) return { kind: 'deleted' };
  const deviceId = await readJson<string>(env.CALIB, `${prefix(env)}/token/${tokenHash}`);
  if (!deviceId) return { kind: 'none' };
  const installation = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${deviceId}`);
  const expected = env.realm === 'fixture' ? 'fixture' : 'production';
  if (!installation || installation.revoked || installation.committed !== true || installation.realm !== expected) return { kind: 'none' };
  const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${installation.account_id}`);
  if (!account || account.deleted || account.realm !== expected) return { kind: 'none' };
  const device = { account, installation, tokenHash };
  return installation.provider_revoked ? { kind: 'provider', device } : { kind: 'live', device };
}

function sessionDenied(kind: 'deleted' | 'none', pathname: string): Response {
  if (pathname === '/d/session' && kind === 'deleted') return reply({ code: 'account_deleted' }, 410);
  return empty(401);
}

async function assertInstallation(request: Request, env: DeviceEnv, device: LiveDevice, body: Uint8Array): Promise<Response | null> {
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
  const counter = parsed.counter;
  const advanced = await mutate<InstallationRow, 'ok' | 'reject'>(env.CALIB, `${prefix(env)}/install/${device.installation.device_id}`, (current) => {
    if (!current || current.revoked) return stop('reject');
    if (counter <= current.counter || counter > current.counter + 10_000) return stop('reject');
    return store({ ...current, counter }, 'ok');
  });
  if (!advanced.ok) return empty(401);
  const build = request.headers.get('x-opd-build');
  if (build && /^[0-9A-Za-z._-]{1,40}$/.test(build)) {
    await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${device.installation.device_id}`, (current) => current ? store({ ...current, build }, 'ok') : stop('ok'));
  } else if (build) {
    return reply({ error: 'malformed' }, 400);
  }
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
    if (failed) return { response: failed };
  }
  if (loaded.kind === 'provider') {
    if (new URL(request.url).pathname === '/d/session') return { response: reply({ code: 'provider_revoked' }, 401) };
    return { response: empty(401) };
  }
  return { device: loaded.device };
}

function granted(account: AccountRow): string[] {
  return [account.profile.name, ...account.grants.map((grant) => grant.name)];
}

function artifactEntry(value: unknown): value is { path: string; sha256: string; bytes: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.path === 'string' && typeof record.sha256 === 'string' && typeof record.bytes === 'number'
    && Object.keys(record).every((key) => key === 'path' || key === 'sha256' || key === 'bytes');
}

function projectManifest(raw: unknown, names: string[]): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const manifest = raw as Record<string, unknown>;
  if (typeof manifest.version !== 'string' || !manifest.artifacts || typeof manifest.artifacts !== 'object' || Array.isArray(manifest.artifacts)) return null;
  const artifacts = manifest.artifacts as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(artifacts)) {
    if (key === 'profiles') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const kept: Record<string, unknown> = {};
      for (const name of names) {
        const block = (value as Record<string, unknown>)[name];
        if (block && typeof block === 'object' && !Array.isArray(block)) kept[name] = block;
      }
      projected.profiles = kept;
    } else if (artifactEntry(value)) {
      projected[key] = value;
    }
  }
  return { ...manifest, artifacts: projected };
}

function allowedPaths(projected: Record<string, unknown>): Set<string> {
  const paths = new Set<string>();
  const artifacts = projected.artifacts as Record<string, unknown>;
  for (const [key, value] of Object.entries(artifacts)) {
    if (key === 'profiles' && value && typeof value === 'object') {
      for (const block of Object.values(value as Record<string, unknown>)) {
        if (!block || typeof block !== 'object') continue;
        for (const entry of Object.values(block as Record<string, unknown>)) {
          if (artifactEntry(entry)) paths.add(entry.path);
        }
      }
    } else if (artifactEntry(value)) {
      paths.add(value.path);
    }
  }
  return paths;
}

async function releaseAllowed(env: DeviceEnv, device: LiveDevice, profileName: string | null): Promise<boolean> {
  if (profileName && await readJson(env.CALIB, `${prefix(env)}/retired/${profileName}`)) return false;
  if (await readJson(env.CALIB, `${prefix(env)}/deleted/${device.tokenHash}`)) return false;
  const installation = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${device.installation.device_id}`);
  if (!installation || installation.revoked || installation.provider_revoked) return false;
  const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${device.account.account_id}`);
  if (!account || account.deleted) return false;
  return profileName === null || holdsProfile(account, profileName);
}

function gatedChunks(bytes: Uint8Array, allow: () => Promise<boolean>): ReadableStream<Uint8Array> {
  const size = 8;
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (!await allow()) {
        controller.error(new Error('authorization_closed'));
        return;
      }
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + size, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function handleManifest(env: DeviceEnv, device: LiveDevice, head: boolean): Promise<Response> {
  let raw: unknown;
  try {
    const obj = await env.SITE.get('manifest.json');
    raw = obj ? await obj.json() : null;
  } catch {
    return storageFailed();
  }
  if (!raw) return empty(404);
  if (!await releaseAllowed(env, device, null)) return empty(404);
  const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${device.account.account_id}`);
  if (!account) return empty(404);
  const projected = projectManifest(raw, granted(account));
  if (!projected) return reply({ error: 'malformed' }, 502);
  const response = reply(projected);
  return head ? new Response(null, { status: 200, headers: response.headers }) : response;
}

async function handleArtifact(request: Request, env: DeviceEnv, device: LiveDevice, head: boolean): Promise<Response> {
  const url = new URL(request.url);
  if (url.search) return empty(404);
  const match = /^\/d\/v\/([A-Za-z0-9._-]{1,64})\/(.+)$/.exec(url.pathname);
  if (!match?.[1] || !match[2] || match[2].includes('..') || match[2].includes('//') || match[2].includes('\\')) return empty(404);
  const profile = /^profiles\/([a-z0-9][a-z0-9-]{0,31})\//.exec(match[2]);
  if (profile?.[1] && !granted(device.account).includes(profile[1])) return empty(404);
  let raw: unknown;
  try {
    const manifest = await env.SITE.get('manifest.json');
    raw = manifest ? await manifest.json() : null;
  } catch {
    return storageFailed();
  }
  const projected = raw ? projectManifest(raw, granted(device.account)) : null;
  if (!projected || projected.version !== match[1]) return empty(404);
  const siteKey = `v/${match[1]}/${match[2]}`;
  if (!allowedPaths(projected).has(siteKey)) return empty(404);
  const profileName = profile?.[1] ?? null;
  try {
    const obj = await env.SITE.get(siteKey);
    if (!obj) return empty(404);
    const bytes = new TextEncoder().encode(await obj.text());
    if (!await releaseAllowed(env, device, profileName)) return empty(404);
    const headers = new Headers();
    headers.set('cache-control', 'private, no-store');
    headers.set('content-type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
    if (head) return new Response(null, { status: 200, headers });
    return new Response(gatedChunks(bytes, () => releaseAllowed(env, device, profileName)), { status: 200, headers });
  } catch {
    return storageFailed();
  }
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

async function installationLive(env: DeviceEnv, device: LiveDevice): Promise<boolean> {
  const current = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${device.installation.device_id}`);
  return Boolean(current && !current.revoked && !current.provider_revoked);
}

function holdsProfile(account: AccountRow, name: string): boolean {
  return account.profile.name === name || account.grants.some((grant) => grant.name === name);
}

async function handleTargets(request: Request, env: DeviceEnv, device: LiveDevice, name: string, bytes: Uint8Array): Promise<Response> {
  if (!isValidProfileName(name) || !holdsProfile(device.account, name)) return empty(404);
  if (!await installationLive(env, device)) return empty(401);
  const ownerId = await readJson<string>(env.CALIB, `${prefix(env)}/profile/${name}`);
  if (!ownerId) return empty(404);
  const owner = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${ownerId}`);
  if (!owner || owner.deleted || owner.profile.name !== name) return empty(404);
  const targets = owner.targets_by_profile[name] ?? [];
  if (request.method === 'GET' || request.method === 'HEAD') {
    const response = reply({ targets });
    return request.method === 'HEAD' ? new Response(null, { status: 200, headers: response.headers }) : response;
  }
  if (request.method !== 'PUT') return new Response('method not allowed', { status: 405 });
  const body = jsonObject(bytes);
  if (!body || Object.keys(body).length !== 1) return reply({ error: 'malformed' }, 400);
  if (Array.isArray(body.targets) && body.targets.length > MAX_TARGETS) return reply({ error: 'quota' }, 429);
  const nextTargets = parseTargets(body.targets);
  if (!nextTargets) return reply({ error: 'malformed' }, 400);
  const key = `${prefix(env)}/account/${ownerId}`;
  const saved = await mutate<AccountRow, 'ok' | 'reject'>(env.CALIB, key, (current) => {
    if (!current || current.deleted || current.profile.name !== name) return stop('reject');
    const next = { ...current.targets_by_profile, [name]: nextTargets };
    const total = Object.values(next).reduce((sum, rows) => sum + rows.length, 0);
    if (total > MAX_TARGETS) return stop('reject');
    return store({ ...current, targets_by_profile: next }, 'ok');
  });
  if (!saved.ok) return reply({ error: 'rejected' }, 401);
  const caller = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${device.account.account_id}`);
  if (!await installationLive(env, device) || !caller || caller.deleted || !holdsProfile(caller, name)) {
    await mutate<AccountRow, 'ok'>(env.CALIB, key, (current) => current ? store({ ...current, targets_by_profile: { ...current.targets_by_profile, [name]: targets } }, 'ok') : stop('ok'));
    return empty(401);
  }
  return reply({ ok: true, targets: nextTargets });
}

async function handleLog(env: DeviceEnv, device: LiveDevice, bytes: Uint8Array): Promise<Response> {
  const body = jsonObject(bytes);
  if (!body || !Array.isArray(body.actions) || Object.keys(body).length !== 1) return reply({ error: 'malformed' }, 400);
  if (body.actions.length < 1) return reply({ error: 'malformed' }, 400);
  if (body.actions.some((action) => action !== 'shoot' && action !== 'skip' && action !== 'rate')) return reply({ error: 'malformed' }, 400);
  const admitted = body.actions.length;
  const saved = await mutate<AccountRow, 'ok' | 'quota' | 'reject'>(env.CALIB, `${prefix(env)}/account/${device.account.account_id}`, (current) => {
    if (!current || current.deleted) return stop('reject');
    if (current.log_count + admitted > MAX_LOGS) return stop('quota');
    return store({ ...current, log_count: current.log_count + admitted }, 'ok');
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
  const attemptId = body.attempt_id;
  const receipt = body.receipt;
  const digest = await sha256Hex(body.key);
  if (!constantTimeEqual(digest, device.account.deletion_verifier)) return reply({ error: 'rejected' }, 401);
  const receiptHash = await sha256Hex(receipt);
  const jobKey = `${prefix(env)}/job/${receiptHash}`;
  const existing = await readJson<DeletionJob>(env.CALIB, jobKey);
  if (existing) {
    if (existing.attempt_id !== attemptId || existing.account_id !== device.account.account_id) return reply({ error: 'receipt_conflict' }, 409);
    await finishDeletionJob(env, device.account, jobKey);
    const current = await readJson<DeletionJob>(env.CALIB, jobKey);
    return reply({ ok: true, status: current?.status ?? 'pending' }, 202);
  }
  const acceptedAt = Date.now();
  const claimed = await mutate<DeletionJob, 'ok' | 'conflict'>(env.CALIB, jobKey, (current) => {
    if (current) return stop('conflict');
    return store({
      attempt_id: attemptId, account_id: device.account.account_id, generation: device.account.generation,
      status: 'pending', accepted_at: acceptedAt,
    }, 'ok');
  });
  if (!claimed.ok) return reply({ error: 'receipt_conflict' }, 409);
  await mutate<{ generation: number; at: number }, 'ok'>(env.CALIB, `${prefix(env)}/fence/${device.account.account_id}`, (current) => current ? store(current, 'ok') : store({ generation: device.account.generation, at: acceptedAt }, 'ok'));
  await finishDeletionJob(env, device.account, jobKey);
  const current = await readJson<DeletionJob>(env.CALIB, jobKey);
  return reply({ ok: true, status: current?.status ?? 'pending' }, 202);
}

async function finishDeletionJob(env: DeviceEnv, account: AccountRow, jobKey: string): Promise<void> {
  const job = await readJson<DeletionJob>(env.CALIB, jobKey);
  if (!job || job.status === 'complete') return;
  await retireAccount(env, account, false);
  await mutate<DeletionJob, 'ok'>(env.CALIB, jobKey, (current) => current ? store({ ...current, status: 'complete' }, 'ok') : stop('ok'));
}

async function handleDeletionStatus(request: Request, env: DeviceEnv): Promise<Response> {
  const receipt = bearer(request);
  const attempt = request.headers.get('x-opd-attempt') ?? '';
  if (!receipt || !/^[A-Za-z0-9_-]{16,128}$/.test(attempt)) return empty(401);
  const job = await readJson<DeletionJob>(env.CALIB, `${prefix(env)}/job/${await sha256Hex(receipt)}`);
  if (!job || job.attempt_id !== attempt) return empty(401);
  return reply({ status: job.status, accepted_at: job.accepted_at });
}

async function retireAccount(env: DeviceEnv, account: AccountRow, appleDeleted: boolean): Promise<void> {
  await mutate<{ at: number }, 'ok'>(env.CALIB, `${prefix(env)}/retired/${account.profile.name}`, (current) => current ? store(current, 'ok') : store({ at: Date.now() }, 'ok'));
  await mutate<AccountRow, 'ok'>(env.CALIB, `${prefix(env)}/account/${account.account_id}`, (current) => current ? store({ ...current, deleted: true, grants: [] }, 'ok') : stop('ok'));
  await mutate<SubjectRow, 'ok'>(env.CALIB, `${prefix(env)}/subject/${account.subject_hash}`, (current) => store({
    account_id: null, generation: account.generation, apple_deleted: appleDeleted || current?.apple_deleted === true,
  }, 'ok'));
  const installIds = await readJson<string[]>(env.CALIB, `${prefix(env)}/index/installations`) ?? [];
  for (const deviceId of installIds) {
    const installation = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${deviceId}`);
    if (!installation || installation.account_id !== account.account_id) continue;
    await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${deviceId}`, (current) => current ? store({ ...current, revoked: true }, 'ok') : stop('ok'));
    await mutate<{ at: number }, 'ok'>(env.CALIB, `${prefix(env)}/deleted/${installation.token_hash}`, (current) => current ? store(current, 'ok') : store({ at: Date.now() }, 'ok'));
  }
  const accountIds = await readJson<string[]>(env.CALIB, `${prefix(env)}/index/accounts`) ?? [];
  for (const accountId of accountIds) {
    if (accountId === account.account_id) continue;
    await mutate<AccountRow, 'ok'>(env.CALIB, `${prefix(env)}/account/${accountId}`, (current) => {
      if (!current) return stop('ok');
      return store({ ...current, grants: current.grants.filter((grant) => grant.name !== account.profile.name) }, 'ok');
    });
  }
}

async function handleRevoke(request: Request, env: DeviceEnv, body: Uint8Array): Promise<Response> {
  const token = bearer(request);
  if (!token) return empty(401);
  const proofId = await readJson<string>(env.CALIB, `${prefix(env)}/revoke/${await sha256Hex(token)}`);
  if (proofId) {
    await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${proofId}`, (current) => current ? store({ ...current, revoked: true }, 'ok') : stop('ok'));
    return reply({ ok: true });
  }
  const gated = await gate(request, env, body, 'assertion');
  if ('response' in gated) return gated.response;
  await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${gated.device.installation.device_id}`, (current) => current ? store({ ...current, revoked: true }, 'ok') : stop('ok'));
  return reply({ ok: true });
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
  return issueChallenge(env, gated.device, 'delete', Date.now());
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
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 200, headers });
  } catch {
    return storageFailed();
  }
}

function appleEnvelope(payload: JWTPayload): { type: string; sub: string; eventTime: number } | null {
  if (typeof payload.jti !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(payload.jti) || typeof payload.events !== 'string' || Object.hasOwn(payload, 'event')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.events);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const event = parsed as Record<string, unknown>;
  if ((event.type !== 'consent-revoked' && event.type !== 'account-deleted') || typeof event.sub !== 'string' || typeof event.event_time !== 'number' || !Number.isSafeInteger(event.event_time)) return null;
  return { type: event.type, sub: event.sub, eventTime: event.event_time };
}

async function handleNotification(env: DeviceEnv, bytes: Uint8Array): Promise<Response> {
  if (!enrollmentOpen(env)) return closed('provider_notifications_closed');
  const token = new TextDecoder().decode(bytes).trim();
  let payload: JWTPayload;
  try {
    if (!appleKeys) appleKeys = createRemoteJWKSet(new URL(APPLE_KEYS), { timeoutDuration: 5000 });
    const verified = await jwtVerify(token, appleKeys, {
      issuer: APPLE_ISS, audience: FIXTURE_APPLE_AUDIENCE, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'jti', 'events'],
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
  const subject = await readJson<SubjectRow>(env.CALIB, (await subjectKey(env, 'apple', APPLE_ISS, event.sub)).key);
  if (event.type === 'account-deleted') {
    if (subject?.account_id) {
      const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${subject.account_id}`);
      if (account) await retireAccount(env, account, true);
    } else {
      await mutate<SubjectRow, 'ok'>(env.CALIB, (await subjectKey(env, 'apple', APPLE_ISS, event.sub)).key, (current) => store({
        account_id: null, generation: current?.generation ?? 0, apple_deleted: true,
      }, 'ok'));
    }
  } else if (subject?.account_id) {
    const installIds = await readJson<string[]>(env.CALIB, `${prefix(env)}/index/installations`) ?? [];
    for (const deviceId of installIds) {
      await mutate<InstallationRow, 'ok'>(env.CALIB, `${prefix(env)}/install/${deviceId}`, (current) => {
        if (!current || current.account_id !== subject.account_id || current.issued_at > event.eventTime) return stop('ok');
        return store({ ...current, provider_revoked: true }, 'ok');
      });
    }
  }
  await mutate<NoticeRow, 'ok'>(env.CALIB, noticeKey, (current) => current ? store(current, 'ok') : store({ event: event.type }, 'ok'));
  return reply({ ok: true, event: event.type });
}

async function dispatchDevice(request: Request, env: DeviceEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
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
      const profiles = [gated.device.account.profile, ...gated.device.account.grants];
      const response = reply({ ok: true, profile: gated.device.account.profile, profiles });
      return request.method === 'HEAD' ? new Response(null, { status: 200, headers: response.headers }) : response;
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
      const ids = await readJson<string[]>(env.CALIB, `${prefix(env)}/index/installations`) ?? [];
      const devices = [];
      for (const deviceId of ids) {
        const installation = await readJson<InstallationRow>(env.CALIB, `${prefix(env)}/install/${deviceId}`);
        if (!installation) continue;
        const account = await readJson<AccountRow>(env.CALIB, `${prefix(env)}/account/${installation.account_id}`);
        devices.push({
          device_id: installation.device_id,
          account_id: installation.account_id,
          profile: account?.profile.name ?? null,
          build: installation.build,
          revoked: installation.revoked,
          provider_revoked: installation.provider_revoked,
        });
      }
      return reply({ devices });
    }
    const revoke = /^\/api\/owner\/devices\/([a-f0-9]{32})\/revoke$/.exec(url.pathname);
    if (revoke?.[1]) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const result = await mutate<InstallationRow, 'ok' | 'missing'>(env.CALIB, `${prefix(env)}/install/${revoke[1]}`, (current) => current ? store({ ...current, revoked: true }, 'ok') : stop('missing'));
      if (!result.ok) return empty(404);
      return reply({ ok: true });
    }
    if (url.pathname === '/api/owner/grants') {
      const bytes = await readBody(request);
      if (!bytes) return reply({ error: 'malformed' }, 400);
      const body = jsonObject(bytes);
      if (!body || typeof body.account_id !== 'string' || !/^[a-f0-9]{32}$/.test(body.account_id)) return reply({ error: 'malformed' }, 400);
      const profile = body.profile;
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return reply({ error: 'malformed' }, 400);
      const record = profile as Record<string, unknown>;
      if (typeof record.name !== 'string' || !isValidProfileName(record.name) || typeof record.displayName !== 'string' || !record.displayName || record.displayName.length > 60) {
        return reply({ error: 'malformed' }, 400);
      }
      const grant = { name: record.name, displayName: record.displayName };
      if (request.method === 'POST') {
        const saved = await mutate<AccountRow, 'ok' | 'missing'>(env.CALIB, `${prefix(env)}/account/${body.account_id}`, (current) => {
          if (!current || current.deleted) return stop('missing');
          const grants = current.grants.filter((item) => item.name !== grant.name);
          return store({ ...current, grants: [...grants, grant] }, 'ok');
        });
        if (!saved.ok) return empty(404);
        return reply({ ok: true });
      }
      if (request.method === 'DELETE') {
        const saved = await mutate<AccountRow, 'ok' | 'missing'>(env.CALIB, `${prefix(env)}/account/${body.account_id}`, (current) => {
          if (!current) return stop('missing');
          return store({ ...current, grants: current.grants.filter((item) => item.name !== grant.name) }, 'ok');
        });
        if (!saved.ok) return empty(404);
        return reply({ ok: true });
      }
      return new Response('method not allowed', { status: 405 });
    }
    return empty(404);
  } catch {
    return storageFailed();
  }
}
