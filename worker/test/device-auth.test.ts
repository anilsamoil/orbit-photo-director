import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { FIXTURE_ACCESS_ISSUER, FIXTURE_APPLE_AUDIENCE, FIXTURE_ENROLL_AUDIENCE, handleFixtureDeviceRequest } from '../src/device-auth';
import { AccountDirectory, RELEASE_CHUNK_BYTES } from '../src/device-account';
import type { Env } from '../src/index';

const issuer = FIXTURE_ACCESS_ISSUER;
const mapAudience = 'map-audience';
const enrollAudience = FIXTURE_ENROLL_AUDIENCE;
const appId = 'dev.astroanil.snap';
const appleIss = 'https://appleid.apple.com';
const origin = 'https://map.astroanil.dev';

let accessKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let appleKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let appleSecret = '';
let appleSecretPair: CryptoKeyPair;
let appleRequest = '';
let accessJwks = '';
let appleJwks = '';
let installKey: CryptoKeyPair;
let publicKey = '';
let records: Map<string, { body: string; etag: string }>;
let gets: string[];
let puts: string[];
let env: Env;
let nextApple: { sub: string; nonce: string } | null;
let errors: unknown[][];
let seq: number;
let counters: Map<string, number>;
let accounts: AccountDirectory;
let fetches: string[];
let heads: string[];
let putKeys: string[];
let failSubject = false;
let subjectFails = 0;

beforeAll(async () => {
  accessKeys = await generateKeyPair('RS256');
  appleKeys = await generateKeyPair('RS256');
  accessJwks = JSON.stringify({ keys: [{ ...await exportJWK(accessKeys.publicKey), kid: 'access-key' }] });
  appleJwks = JSON.stringify({ keys: [{ ...await exportJWK(appleKeys.publicKey), kid: 'apple-key' }] });
  appleSecretPair = await generateKeyPair('ES256', { extractable: true });
  appleSecret = JSON.stringify(await exportJWK(appleSecretPair.privateKey));
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  if (!('privateKey' in generated)) throw new Error('expected a key pair');
  installKey = generated;
  const spki = await crypto.subtle.exportKey('spki', installKey.publicKey) as ArrayBuffer;
  publicKey = b64url(new Uint8Array(spki));
});

beforeEach(() => {
  vi.resetModules();
  records = new Map();
  gets = [];
  puts = [];
  putKeys = [];
  heads = [];
  failSubject = false;
  subjectFails = 0;
  seq = 0;
  counters = new Map();
  nextApple = null;
  appleRequest = '';
  errors = [];
  fetches = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args); });
  const bucket = {
    async head(key: string) {
      heads.push(key);
      const row = records.get(key);
      if (!row) return null;
      const httpEtag = row.etag.startsWith('"') ? row.etag : `"${row.etag}"`;
      return { etag: row.etag, httpEtag, size: row.body.length, uploaded: new Date('2026-12-01T00:00:00.500Z'), httpMetadata: { contentType: 'application/json' } };
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      gets.push(key);
      const row = records.get(key);
      if (!row) return null;
      const body = options?.range ? row.body.slice(options.range.offset, options.range.offset + options.range.length) : row.body;
      const httpEtag = row.etag.startsWith('"') ? row.etag : `"${row.etag}"`;
      return {
        etag: row.etag,
        httpEtag,
        size: row.body.length,
        uploaded: new Date('2026-12-01T00:00:00.500Z'),
        text: async () => body,
        json: async () => JSON.parse(body),
        body,
        httpMetadata: { contentType: 'application/json' },
      };
    },
    async put(key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      if (key.includes('/subject/') && (failSubject || subjectFails > 0)) {
        if (subjectFails > 0) subjectFails -= 1;
        throw new Error('subject refused');
      }
      const current = records.get(key);
      const cond = options?.onlyIf;
      if (cond?.etagMatches && current?.etag !== cond.etagMatches) return null;
      if (cond?.etagDoesNotMatch === '*' && current) return null;
      records.set(key, { body, etag: String(++seq) });
      puts.push(body);
      putKeys.push(key);
      return { key, etag: String(seq) };
    },
    async delete(key: string) { records.delete(key); },
    async list() { return { objects: [] }; },
  };
  env = {
    SITE: bucket, CALIB: bucket, CALIB_TOKEN: 'machine-secret', STALE_THRESHOLD_SECONDS: '7200',
    ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: mapAudience,
    ACCESS_ALLOWED_EMAILS: 'alice@example.com,crew@example.com',
    ACCESS_OWNER_SUBJECTS: 'alice',
    SNAP_APP_ID: appId,
    APPLE_CLIENT_SECRET_JWK: appleSecret,
    APPLE_CLIENT_SECRET_KID: 'fixture-key',
    APPLE_TEAM_ID: 'fixture-team',
  } as unknown as Env;
  accounts = new AccountDirectory(env);
  env.DEVICE_ACCOUNTS = accounts.namespace();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetches.push(url);
    if (url === `${issuer}/cdn-cgi/access/certs`) return new Response(accessJwks, { headers: { 'content-type': 'application/json' } });
    if (url === 'https://appleid.apple.com/auth/keys') return new Response(appleJwks, { headers: { 'content-type': 'application/json' } });
    if (url === 'https://appleid.apple.com/auth/token') {
      appleRequest = String(init?.body ?? '');
      if (!nextApple) return new Response('{}', { status: 400 });
      const idToken = await appleJwt(nextApple);
      return new Response(JSON.stringify({ id_token: idToken }), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${url} ${init?.method ?? ''}`);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function b64urlBytes(value: string): Uint8Array {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function flipSignatureByte(token: string): string {
  const parts = token.split('.');
  const signature = b64urlBytes(parts[2] ?? '');
  signature[0] = signature[0]! ^ 0xff;
  return `${parts[0]}.${parts[1]}.${b64url(signature)}`;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sign(message: string, key: CryptoKeyPair = installKey): Promise<string> {
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(message));
  return b64url(new Uint8Array(signature));
}

async function accessJwt(audience: string, email = 'new-crew@example.com', sub = 'new-crew') {
  return new SignJWT({
    sub, email, iss: issuer, aud: audience, name: 'New Crew',
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
  }).setProtectedHeader({ alg: 'RS256', kid: 'access-key' }).sign(accessKeys.privateKey);
}

async function appleJwt(claims: Record<string, unknown>) {
  return new SignJWT({
    iss: appleIss, aud: FIXTURE_APPLE_AUDIENCE, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
  }).setProtectedHeader({ alg: 'RS256', kid: 'apple-key' }).sign(appleKeys.privateKey);
}

async function appleNotice(events: Record<string, unknown>, jti: string) {
  const token = await new SignJWT({
    iss: appleIss, aud: FIXTURE_APPLE_AUDIENCE, iat: Math.floor(Date.now() / 1000), jti, events,
  }).setProtectedHeader({ alg: 'RS256', kid: 'apple-key' }).sign(appleKeys.privateKey);
  return JSON.stringify({ payload: token });
}

function noticeSeconds(millis = Date.now() + 1000): number {
  return Math.floor(millis / 1000);
}

async function call(path: string, headers: Record<string, string> = {}, body?: string, method = 'GET') {
  return handleFixtureDeviceRequest(new Request(`${origin}${path}`, {
    method: body === undefined && method === 'GET' ? method : method,
    headers,
    ...(body === undefined ? {} : { body }),
  }), env);
}

async function web(path: string, headers: Record<string, string> = {}, body?: string, method = 'GET') {
  const worker = (await import('../src/index')).default;
  return worker.fetch(new Request(`${origin}${path}`, {
    method: body === undefined && method === 'GET' ? method : method,
    headers,
    ...(body === undefined ? {} : { body }),
  }), env, {} as ExecutionContext);
}

async function verifiers() {
  const primary = `primary-${crypto.randomUUID()}`;
  const spare = `spare-${crypto.randomUUID()}`;
  return { primary, spare, deletion_verifier: await sha256Hex(primary), spare_verifier: await sha256Hex(spare) };
}

async function googleCode(email = 'new-crew@example.com', sub = 'new-crew') {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await sha256Hex(verifier);
  const response = await call(`/api/device/enroll?challenge=${challenge}`, { 'cf-access-jwt-assertion': await accessJwt(enrollAudience, email, sub) });
  return { response, verifier, challenge };
}

async function googleEnroll(email = 'new-crew@example.com', sub = 'new-crew', key: CryptoKeyPair = installKey, pub = publicKey) {
  const keys = await verifiers();
  const issued = await googleCode(email, sub);
  expect(issued.response.status).toBe(302);
  const code = new URL(issued.response.headers.get('location') ?? '').searchParams.get('code');
  expect(code).toBeTruthy();
  const signature = await sign(issued.challenge, key);
  const response = await call('/d/enroll', { 'content-type': 'application/json' }, JSON.stringify({
    code, verifier: issued.verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
    installation: { app_id: appId, public_key: pub, signature },
  }), 'POST');
  const body = response.status === 200 ? await response.json() as { token: string; revoke_proof: string; device_id: string; profile: { name: string; displayName: string } } : null;
  return { response, body, keys, location: issued.response.headers.get('location') ?? '' };
}

async function deleteAccount(token: string, key: string) {
  const opened = await call('/d/account/delete/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
  if (opened.status !== 200) return { response: opened, receipt: '', attempt: '' };
  const { challenge_id } = await opened.json() as { challenge_id: string };
  const counter = (counters.get(token) ?? 0) + 1;
  counters.set(token, counter);
  const receipt = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const attempt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = JSON.stringify({ key, receipt, attempt_id: attempt });
  const message = [challenge_id, await sha256Hex(token), 'POST', '/d/account/delete', await sha256Hex(payload), String(counter), 'delete'].join('\n');
  const response = await call('/d/account/delete', {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(message), counter, purpose: 'delete' }),
  }, payload, 'POST');
  return { response, receipt, attempt };
}

async function protectedCall(token: string, method: string, path: string, body?: string, extra: Record<string, string> = {}) {
  const payload = body ?? '';
  const challenge = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
  expect(challenge.status).toBe(200);
  const { challenge_id } = await challenge.json() as { challenge_id: string };
  const counter = (counters.get(token) ?? 0) + 1;
  counters.set(token, counter);
  const purpose = 'access';
  const message = [challenge_id, await sha256Hex(token), method, path, await sha256Hex(payload), String(counter), purpose].join('\n');
  const signature = await sign(message);
  return call(path, {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-opd-assertion': JSON.stringify({ challenge_id, signature, counter, purpose }),
    ...extra,
  }, method === 'GET' || method === 'HEAD' ? undefined : payload, method);
}

function manifest(own: string) {
  return {
    version: '2026-12-03T00', generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
    artifacts: {
      passes: { path: 'v/2026-12-03T00/passes.json', sha256: 'aa', bytes: 12 },
      profiles: {
        [own]: { passes: { path: `v/2026-12-03T00/profiles/${own}/passes.json`, sha256: 'bb', bytes: 11 } },
        shared: { passes: { path: 'v/2026-12-03T00/profiles/shared/passes.json', sha256: 'cc', bytes: 12 } },
        other: { passes: { path: 'v/2026-12-03T00/profiles/other/passes.json', sha256: 'dd', bytes: 13 } },
      },
    },
  };
}

describe('device access', () => {
  it('enrolls a Google account that is absent from the website allowlist and only then returns its own profile', async () => {
    const enrolled = await googleEnroll();
    expect(enrolled.response.status).toBe(200);
    expect(enrolled.body?.profile.name).toMatch(/^u-[a-f0-9]{28}$/);
    expect(enrolled.body?.profile.displayName).toBe('New Crew');
    expect(enrolled.location).not.toContain('new-crew@example.com');
    expect(JSON.stringify(errors)).not.toContain(enrolled.body?.token);
    const session = await protectedCall(enrolled.body!.token, 'GET', '/d/session');
    expect(session.status).toBe(200);
    expect(session.headers.get('cache-control')).toBe('private, no-store');
    const deviceSession = await session.json() as { ok: boolean; profile: { name: string; displayName: string }; profiles: unknown[] };
    const website = await web('/api/browser/session', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    const websiteSession = await website.json() as { ok: boolean; profile: { name: string }; profiles: unknown[] };
    expect(Object.keys(deviceSession).sort()).toEqual(Object.keys(websiteSession).sort());
    expect(deviceSession.profiles).toEqual([deviceSession.profile]);
    const deniedWebsite = await web('/api/browser/session', { 'cf-access-jwt-assertion': await accessJwt(mapAudience) });
    expect(deniedWebsite.status).toBe(403);
    expect(await deniedWebsite.json()).toEqual({ error: 'email_not_allowlisted' });
  });

  it('rejects an enrollment code that is expired, reused, or presented with the wrong verifier', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    const keys = await verifiers();
    const issued = await googleCode();
    expect(issued.response.status).toBe(302);
    const code = new URL(issued.response.headers.get('location') ?? '').searchParams.get('code');
    const post = async (verifier: string, enrollCode = code) => call('/d/enroll', { 'content-type': 'application/json' }, JSON.stringify({
      code: enrollCode, verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(await sha256Hex(verifier)) },
    }), 'POST');
    expect((await post(`${issued.verifier}x`)).status).toBe(401);
    vi.setSystemTime(new Date('2026-12-03T12:04:59Z'));
    expect((await post(issued.verifier)).status).toBe(200);
    expect((await post(issued.verifier)).status).toBe(401);
    const again = await googleCode('other-crew@example.com', 'other-crew');
    const againCode = new URL(again.response.headers.get('location') ?? '').searchParams.get('code');
    const againSignature = await sign(again.challenge);
    vi.setSystemTime(new Date('2026-12-03T12:10:00Z'));
    const expired = await call('/d/enroll', { 'content-type': 'application/json' }, JSON.stringify({
      code: againCode, verifier: again.verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: againSignature },
    }), 'POST');
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: 'expired' });
  });

  it('issues one credential when the same enrollment code is submitted twice together', async () => {
    const keys = await verifiers();
    const issued = await googleCode();
    const code = new URL(issued.response.headers.get('location') ?? '').searchParams.get('code');
    const signature = await sign(issued.challenge);
    const body = JSON.stringify({
      code, verifier: issued.verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature },
    });
    let waiting = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bucket = env.CALIB as unknown as { get: (key: string) => Promise<unknown> };
    const original = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      if (key.startsWith('_fx/code/')) {
        waiting += 1;
        if (waiting === 2) release();
        else await gate;
      }
      return original(key);
    };
    const responses = await Promise.all([
      call('/d/enroll', { 'content-type': 'application/json' }, body, 'POST'),
      call('/d/enroll', { 'content-type': 'application/json' }, body, 'POST'),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
  });

  it('does not issue another installation when a consumed code is retried', async () => {
    const enrolled = await googleEnroll('once-crew@example.com', 'once-crew');
    expect(enrolled.response.status).toBe(200);
    const keys = await verifiers();
    const issued = await googleCode('once-crew@example.com', 'once-crew');
    const code = new URL(issued.response.headers.get('location') ?? '').searchParams.get('code');
    const signature = await sign(issued.challenge);
    const body = JSON.stringify({
      code, verifier: issued.verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature },
    });
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    let failRoute = true;
    bucket.put = async (key, value, options) => {
      if (failRoute && key.includes('/route/')) {
        failRoute = false;
        throw new Error('route refused');
      }
      return originalPut(key, value, options);
    };
    const first = await call('/d/enroll', { 'content-type': 'application/json' }, body, 'POST');
    expect(first.status).toBe(503);
    expect((accounts.dumps()[0]?.get('account') as { view: { installation_count: number } }).view.installation_count).toBe(2);
    const second = await call('/d/enroll', { 'content-type': 'application/json' }, body, 'POST');
    expect(second.status).toBe(401);
    expect((accounts.dumps()[0]?.get('account') as { view: { installation_count: number } }).view.installation_count).toBe(2);
  });

  it('returns an empty 401 for an unknown token, a revoked token, and a device token on a human route', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const unknown = await call('/d/session', { authorization: `Bearer ${b64url(crypto.getRandomValues(new Uint8Array(32)))}` });
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe('');
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
    const owner = await call('/api/owner/devices', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    const listed = await owner.json() as { devices: Array<{ device_id: string }> };
    const revoked = await call(`/api/owner/devices/${listed.devices[0]!.device_id}/revoke`, {
      'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice'), origin,
    }, '{}', 'POST');
    expect(revoked.status).toBe(200);
    const after = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    expect(after.status).toBe(401);
    expect(await after.text()).toBe('');
    const human = await web('/api/browser/session', { authorization: `Bearer ${token}` });
    expect(human.status).toBe(401);
    const ownerAsDevice = await call('/api/owner/devices', { authorization: `Bearer ${token}` });
    expect(ownerAsDevice.status).toBe(401);
    const again = await call('/api/owner/devices', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    expect(JSON.stringify(await again.json())).not.toContain(token);
  });

  it('denies a non-owner allowlisted user on list, revoke, and grant routes', async () => {
    const enrolled = await googleEnroll();
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const crewJwt = await accessJwt(mapAudience, 'crew@example.com', 'crew');
    const headers = { 'cf-access-jwt-assertion': crewJwt, origin, 'content-type': 'application/json' };
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string; account_id: string }> };
    const list = await call('/api/owner/devices', { 'cf-access-jwt-assertion': crewJwt });
    expect(list.status).toBe(403);
    expect(await list.json()).toEqual({ error: 'not_owner' });
    const revoke = await call(`/api/owner/devices/${listed.devices[0]!.device_id}/revoke`, headers, '{}', 'POST');
    expect(revoke.status).toBe(403);
    expect(await revoke.json()).toEqual({ error: 'not_owner' });
    const grant = await call('/api/owner/grants', headers, JSON.stringify({
      account_id: listed.devices[0]!.account_id, profile: { name: 'shared', displayName: 'Shared' },
    }), 'POST');
    expect(grant.status).toBe(403);
    const remove = await call('/api/owner/grants', headers, JSON.stringify({
      account_id: listed.devices[0]!.account_id, profile: { name: 'shared', displayName: 'Shared' },
    }), 'DELETE');
    expect(remove.status).toBe(403);
    expect((await protectedCall(enrolled.body!.token, 'GET', '/d/session')).status).toBe(200);
  });

  it('shows a build to the owner and rejects a malformed build without logging the token', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const ok = await protectedCall(token, 'GET', '/d/session', undefined, { 'x-opd-build': '1.2.3' });
    expect(ok.status).toBe(200);
    const owner = await call('/api/owner/devices', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    expect(await owner.json()).toMatchObject({ devices: [expect.objectContaining({ build: '1.2.3', revoked: false })] });
    const bad = await protectedCall(token, 'GET', '/d/session', undefined, { 'x-opd-build': 'bad build' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(errors)).not.toContain(token);
  });

  it('keeps the production handler off fixture enrollment and fixture records', async () => {
    const closed = await web(`/api/device/enroll?challenge=${'ab'.repeat(32)}`, { 'cf-access-jwt-assertion': await accessJwt(enrollAudience) });
    expect(closed.status).toBe(503);
    expect(await closed.json()).toEqual({ error: 'enrollment_closed' });
    const enrolled = await googleEnroll();
    gets.length = 0;
    const onProduction = await web('/d/session', { authorization: `Bearer ${enrolled.body!.token}` });
    expect(onProduction.status).toBe(401);
    expect(await onProduction.text()).toBe('');
    expect(gets.some((key) => key.startsWith('_fx/'))).toBe(false);
    for (const [key, row] of [...records.entries()]) {
      if (key.startsWith('_fx/')) records.set(`_device/${key.slice(4)}`, { body: row.body, etag: row.etag });
    }
    const mirrored = await web('/d/challenge', { authorization: `Bearer ${enrolled.body!.token}` }, '', 'POST');
    expect(mirrored.status).toBe(401);
    expect(await mirrored.text()).toBe('');
    const wrongAudience = await call(`/api/device/enroll?challenge=${'ab'.repeat(32)}`, { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    expect(wrongAudience.status).toBe(401);
  });

  it('rate limits code issuance and installation count', async () => {
    for (let i = 0; i < 20; i += 1) expect((await googleCode()).response.status).toBe(302);
    expect((await googleCode()).response.status).toBe(429);
    for (let i = 0; i < 8; i += 1) expect((await googleEnroll('quota-crew@example.com', 'quota-crew')).response.status).toBe(200);
    expect((await googleEnroll('quota-crew@example.com', 'quota-crew')).response.status).toBe(429);
  });

  it('projects the account manifest and refuses another profile without reading it', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const own = enrolled.body!.profile.name;
    const grant = await call('/api/owner/grants', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice'), 'content-type': 'application/json', origin }, JSON.stringify({
      account_id: 'a'.repeat(32), profile: { name: 'shared', displayName: 'Shared' },
    }), 'POST');
    expect(grant.status).toBe(403);
    expect(await grant.text()).toBe('sharing not available yet');
    records.set('manifest.json', { body: JSON.stringify(manifest(own)), etag: 'manifest' });
    for (const key of ['v/2026-12-03T00/passes.json', `v/2026-12-03T00/profiles/${own}/passes.json`, 'v/2026-12-03T00/profiles/shared/passes.json', 'v/2026-12-03T00/profiles/other/passes.json']) {
      records.set(key, { body: `body:${key}`, etag: key });
    }
    const projected = await (await protectedCall(token, 'GET', '/d/manifest.json')).json() as { artifacts: { profiles: Record<string, unknown>; passes: { path: string } } };
    expect(Object.keys(projected.artifacts.profiles)).toEqual([own]);
    expect(projected.artifacts.passes.path).toBe('v/2026-12-03T00/passes.json');
    gets.length = 0;
    const shared = await protectedCall(token, 'GET', '/d/v/2026-12-03T00/profiles/shared/passes.json');
    expect(shared.status).toBe(404);
    expect(shared.headers.get('etag')).toBeNull();
    expect(gets.some((key) => key.includes('shared') || key.includes('other'))).toBe(false);
  });

  it('enforces target and log quotas and does not store a rejected log body', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const name = enrolled.body!.profile.name;
    const one = await protectedCall(token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [{ id: 'personal:test', name: 'Tuvalu', lat: -8.5, lon: 179.2 }] }), { 'if-match': '"0"' });
    expect(one.status).toBe(200);
    const read = await protectedCall(token, 'GET', `/d/profiles/${name}/targets`);
    expect(await read.json()).toEqual({ targets: [{ id: 'personal:test', name: 'Tuvalu', lat: -8.5, lon: 179.2 }], revision: 1 });
    const tooMany = Array.from({ length: 201 }, (_, index) => ({ id: `personal:${index}`, name: 'Place', lat: 1, lon: 2 }));
    expect((await protectedCall(token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: tooMany }), { 'if-match': '"1"' })).status).toBe(429);
    const other = await protectedCall(token, 'GET', '/d/profiles/other/targets');
    expect(other.status).toBe(403);
    expect(await other.text()).toBe('sharing not available yet');
    expect(other.headers.get('content-type')).toBeNull();
    expect(other.headers.get('etag')).toBeNull();
    puts.length = 0;
    const leaked = await protectedCall(token, 'POST', '/d/api/log', JSON.stringify({ actions: ['shoot'], note: 'secret-marker' }));
    expect(leaked.status).toBe(400);
    expect(await leaked.text()).not.toContain('secret-marker');
    expect(puts.some((body) => body.includes('secret-marker'))).toBe(false);
    const over = await protectedCall(token, 'POST', '/d/api/log', JSON.stringify({ actions: Array.from({ length: 501 }, () => 'shoot') }));
    expect(over.status).toBe(429);
    const closed = await protectedCall(token, 'POST', '/d/api/log', JSON.stringify({ actions: ['shoot'] }));
    expect(closed.status).toBe(503);
    expect(await closed.json()).toEqual({ error: 'log_settlement_closed' });
    const counted = await protectedCall(token, 'POST', '/d/api/log', JSON.stringify({ actions: Array.from({ length: 500 }, () => 'skip') }));
    expect(counted.status).toBe(429);
  });

  it('refuses a target write when the installation is withdrawn before commit', async () => {
    const owner = await googleEnroll('owner-crew@example.com', 'owner-crew');
    const second = await googleEnroll('owner-crew@example.com', 'owner-crew');
    const profile = owner.body!.profile.name;
    const kept = { id: 'personal:kept', name: 'Kept', lat: 1, lon: 2 };
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [kept] }), { 'if-match': '"0"' })).status).toBe(200);
    let release = () => {};
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    accounts.pauseCommit = async () => {
      if (!armed) return;
      armed = false;
      markEntered();
      await gate;
    };
    const pending = protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [{ id: 'personal:raced', name: 'Raced', lat: 0, lon: 0 }] }), { 'if-match': '"1"' });
    await entered;
    expect((await call('/d/installations/revoke', { authorization: `Bearer ${owner.body!.revoke_proof}` }, '{}', 'POST')).status).toBe(200);
    release();
    expect((await pending).status).toBe(401);
    expect(await (await protectedCall(second.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [kept], revision: 1 });
  });

  it('rejects a copied assertion, a replay, and an unknown device route', async () => {
    const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    if (!('privateKey' in generated)) throw new Error('expected a key pair');
    const other = generated;
    const otherSpki = await crypto.subtle.exportKey('spki', other.publicKey) as ArrayBuffer;
    const otherPub = b64url(new Uint8Array(otherSpki));
    const first = await googleEnroll();
    const second = await googleEnroll('second-crew@example.com', 'second-crew', other, otherPub);
    const token = first.body!.token;
    const challenge = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const { challenge_id } = await challenge.json() as { challenge_id: string };
    const path = '/d/session';
    const message = [challenge_id, await sha256Hex(token), 'GET', path, await sha256Hex(''), '1', 'access'].join('\n');
    const bad = await call(path, {
      authorization: `Bearer ${token}`,
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(message, other), counter: 1, purpose: 'access' }),
    });
    expect(bad.status).toBe(401);
    const ok = await protectedCall(token, 'GET', path);
    expect(ok.status).toBe(200);
    const challenge2 = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const id2 = (await challenge2.json() as { challenge_id: string }).challenge_id;
    const signed = await sign([id2, await sha256Hex(token), 'GET', path, await sha256Hex(''), '2', 'access'].join('\n'));
    const header = JSON.stringify({ challenge_id: id2, signature: signed, counter: 2, purpose: 'access' });
    const good = await call(path, { authorization: `Bearer ${token}`, 'x-opd-assertion': header });
    expect(good.status).toBe(200);
    const again = await call(path, { authorization: `Bearer ${token}`, 'x-opd-assertion': header });
    expect(again.status).toBe(401);
    const altered = await call('/d/manifest.json', { authorization: `Bearer ${second.body!.token}`, 'x-opd-assertion': header });
    expect(altered.status).toBe(401);
    const unknown = await call('/d/not-a-route');
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe('');
    expect(gets.some((key) => key === 'manifest.json')).toBe(false);
  });

  it('revokes from the installation proof without letting that proof read the session', async () => {
    const enrolled = await googleEnroll();
    expect((await protectedCall(enrolled.body!.token, 'GET', '/d/session')).status).toBe(200);
    const asSession = await call('/d/session', { authorization: `Bearer ${enrolled.body!.revoke_proof}` });
    expect(asSession.status).toBe(401);
    expect(await asSession.text()).toBe('');
    const revoked = await call('/d/installations/revoke', { authorization: `Bearer ${enrolled.body!.revoke_proof}` }, '{}', 'POST');
    expect(revoked.status).toBe(200);
    const again = await call('/d/installations/revoke', { authorization: `Bearer ${enrolled.body!.revoke_proof}` }, '{}', 'POST');
    expect(again.status).toBe(200);
    const session = await call('/d/challenge', { authorization: `Bearer ${enrolled.body!.token}` }, '', 'POST');
    expect(session.status).toBe(401);
    expect(await session.text()).toBe('');
  });

  it('deletes only with the primary key and gives the old token a deletion signal on session alone', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const spare = await deleteAccount(token, enrolled.keys.spare);
    expect(spare.response.status).toBe(401);
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
    const deleted = await deleteAccount(token, enrolled.keys.primary);
    expect(deleted.response.status).toBe(202);
    const session = await call('/d/session', { authorization: `Bearer ${token}`, 'x-opd-assertion': '{}' });
    expect(session.status).toBe(410);
    expect(await session.json()).toEqual({ code: 'account_deleted' });
    const manifestRead = await call('/d/manifest.json', { authorization: `Bearer ${token}` });
    expect(manifestRead.status).toBe(401);
    expect(await manifestRead.text()).toBe('');
    const replacement = await googleEnroll();
    expect(replacement.body!.profile.name).not.toBe(enrolled.body!.profile.name);
    expect((await protectedCall(replacement.body!.token, 'GET', '/d/session')).status).toBe(200);
  });

  it('serves the public element set with no credential and rejects a query', async () => {
    records.set('public/iss-elements.json', { body: '{"epoch":"2026-12-03T00:00:00Z"}', etag: 'iss' });
    const ok = await call('/d/public/iss-elements.json');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ epoch: '2026-12-03T00:00:00Z' });
    expect((await call('/d/public/iss-elements.json?account=alice')).status).toBe(404);
  });

  it('fails closed when enrollment storage throws and logs no storage detail', async () => {
    const bucket = env.CALIB as unknown as { get: (key: string) => Promise<unknown> };
    bucket.get = async () => { throw new Error('disk secret-marker'); };
    const response = await call(`/api/device/enroll?challenge=${'ab'.repeat(32)}`, { 'cf-access-jwt-assertion': await accessJwt(enrollAudience) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'storage_unavailable' });
    expect(JSON.stringify(errors)).toBe(JSON.stringify([['device_auth storage_failed']]));
    expect(JSON.stringify(errors)).not.toContain('secret-marker');
  });

  it('rechecks authorization before artifact headers and before each later chunk', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const name = enrolled.body!.profile.name;
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    const url = `/d/v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 18 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: `${'A'.repeat(RELEASE_CHUNK_BYTES)}TAILSECRET`, etag: 'artifact' });
    const open = await protectedCall(token, 'GET', url);
    expect(open.status).toBe(200);
    const reader = open.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('A'.repeat(RELEASE_CHUNK_BYTES));
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string }> };
    expect((await call(`/api/owner/devices/${listed.devices[0]!.device_id}/revoke`, {
      'cf-access-jwt-assertion': ownerJwt, origin,
    }, '{}', 'POST')).status).toBe(200);
    await expect(reader.read()).rejects.toThrow('authorization_closed');
  });

  it('denies artifact headers when the installation is revoked during the storage read', async () => {
    const enrolled = await googleEnroll();
    const name = enrolled.body!.profile.name;
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 12 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'HEADERSECRET', etag: 'artifact' });
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const bucket = env.SITE as unknown as { get: (key: string) => Promise<unknown> };
    const original = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      if (key === path) {
        mark();
        await hold;
      }
      return original(key);
    };
    const pending = protectedCall(enrolled.body!.token, 'GET', `/d/v/${version}/profiles/${name}/passes.json`);
    await entered;
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string }> };
    expect((await call(`/api/owner/devices/${listed.devices[0]!.device_id}/revoke`, {
      'cf-access-jwt-assertion': ownerJwt, origin,
    }, '{}', 'POST')).status).toBe(200);
    release();
    const admitted = await pending;
    expect(admitted.status).toBe(404);
    expect(admitted.headers.get('etag')).toBeNull();
    expect(await admitted.text()).toBe('');
  });

  it('stops later artifact chunks after deletion', async () => {
    const owner = await googleEnroll('chunk-owner@example.com', 'chunk-owner');
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [owner.body!.profile.name]: { passes: { path, sha256: 'aa', bytes: 18 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: `${'A'.repeat(RELEASE_CHUNK_BYTES)}TAILSECRET`, etag: 'artifact' });
    const url = `/d/v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    const own = await protectedCall(owner.body!.token, 'GET', url);
    const ownReader = own.body!.getReader();
    expect(new TextDecoder().decode((await ownReader.read()).value)).toBe('A'.repeat(RELEASE_CHUNK_BYTES));
    expect((await deleteAccount(owner.body!.token, owner.keys.primary).then((result) => result.response)).status).toBe(202);
    await expect(ownReader.read()).rejects.toThrow('authorization_closed');
  });

  it('retires an account in one step and keeps no pending retirement', async () => {
    const owner = await googleEnroll('retire-owner@example.com', 'retire-owner');
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [owner.body!.profile.name]: { passes: { path, sha256: 'aa', bytes: 14 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'RETIRED-BYTES', etag: 'artifact' });
    expect((await deleteAccount(owner.body!.token, owner.keys.primary).then((result) => result.response)).status).toBe(202);
    await expect(protectedCall(owner.body!.token, 'GET', `/d/v/${version}/profiles/${owner.body!.profile.name}/passes.json`)).rejects.toThrow();
    for (const dump of accounts.dumps()) {
      const state = dump.get('account') as { view?: { deleted?: boolean }; retirementPending?: boolean; retirementToken?: string } | undefined;
      if (!state?.view) continue;
      expect(state.view.deleted).toBe(true);
      expect(state.retirementPending).toBeUndefined();
      expect(state.retirementToken).toBeUndefined();
    }
  });

  it('stops reading a device body once it passes 64 KiB', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 16 * 1024;
        controller.enqueue(new Uint8Array(16 * 1024));
        if (pulled >= 256 * 1024) controller.close();
      },
    });
    const response = await handleFixtureDeviceRequest(new Request(`${origin}/d/enroll`, {
      method: 'POST', body: stream, duplex: 'half',
    } as RequestInit), env);
    expect(response.status).toBe(400);
    expect(pulled).toBeLessThan(128 * 1024);
  });

  it('rejects a malformed enrollment body', async () => {
    expect((await call('/d/enroll', { 'content-type': 'application/json' }, '{', 'POST')).status).toBe(400);
    expect((await call('/api/device/enroll?challenge=nope', { 'cf-access-jwt-assertion': await accessJwt(enrollAudience) })).status).toBe(400);
  });

  it('verifies an Apple exchange and rejects a bad token, a crossed nonce, and an older session', async () => {
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.5' }, '', 'POST');
    expect(session.status).toBe(200);
    const opened = await session.json() as { session_id: string; nonce: string };
    const proof = async (nonce: string) => ({ app_id: appId, public_key: publicKey, signature: await sign(nonce) });
    const submit = async (sessionId: string, nonce: string, identity: string, code: string) => call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: sessionId, identity_token: identity, authorization_code: code,
      deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier, installation: await proof(nonce),
    }), 'POST');
    nextApple = { sub: 'apple-subject', nonce: 'different-nonce' };
    const crossed = await submit(opened.session_id, opened.nonce, await appleJwt({ sub: 'apple-subject', nonce: opened.nonce }), 'auth-code-crossed-1');
    expect(crossed.status).toBe(401);
    expect(crossed.status).not.toBe(200);
    const retry = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.5' }, '', 'POST');
    const retryBody = await retry.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'apple-subject', nonce: retryBody.nonce };
    const blocked = await submit(retryBody.session_id, retryBody.nonce, await appleJwt({ sub: 'apple-subject', nonce: retryBody.nonce }), 'auth-code-crossed-2');
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toEqual({ error: 'exchange_unresolved' });

    const fresh = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.9' }, '', 'POST');
    const freshBody = await fresh.json() as { session_id: string; nonce: string };
    const expiredToken = await new SignJWT({
      iss: appleIss, aud: FIXTURE_APPLE_AUDIENCE, sub: 'fresh-apple', nonce: freshBody.nonce, iat: 1, exp: 1,
    }).setProtectedHeader({ alg: 'RS256', kid: 'apple-key' }).sign(appleKeys.privateKey);
    expect((await submit(freshBody.session_id, freshBody.nonce, expiredToken, 'auth-code-expired-1')).status).toBe(401);
    const omitted = await new SignJWT({
      iss: appleIss, aud: FIXTURE_APPLE_AUDIENCE, sub: 'fresh-apple', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
    }).setProtectedHeader({ alg: 'RS256', kid: 'apple-key' }).sign(appleKeys.privateKey);
    expect((await submit(freshBody.session_id, freshBody.nonce, omitted, 'auth-code-omitted-1')).status).toBe(401);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T15:00:00Z'));
    const older = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.20' }, '', 'POST');
    const olderBody = await older.json() as { session_id: string; nonce: string };
    vi.setSystemTime(new Date('2026-12-03T15:00:02Z'));
    const newer = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.20' }, '', 'POST');
    const newerBody = await newer.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'ordered-apple', nonce: newerBody.nonce };
    const created = await submit(newerBody.session_id, newerBody.nonce, await appleJwt({ sub: 'ordered-apple', nonce: newerBody.nonce }), 'auth-code-newer-11');
    expect(created.status).toBe(200);
    expect(appleRequest).toContain('client_secret=');
    const createdBody = await created.json() as { token: string; profile: { name: string } };
    nextApple = { sub: 'ordered-apple', nonce: olderBody.nonce };
    const stale = await submit(olderBody.session_id, olderBody.nonce, await appleJwt({ sub: 'ordered-apple', nonce: olderBody.nonce }), 'auth-code-older-11');
    expect(stale.status).toBe(401);
    expect((await protectedCall(createdBody.token, 'GET', '/d/session')).status).toBe(200);
    vi.useRealTimers();

    for (let i = 0; i < 5; i += 1) {
      expect((await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.40' }, '', 'POST')).status).toBe(200);
    }
    expect((await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.40' }, '', 'POST')).status).toBe(429);
  });

  it('applies an Apple consent withdrawal without deleting the account, and fences account deletion', async () => {
    const keys = await verifiers();
    const open = async (sub: string) => {
      const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': `203.0.113.${sub.length}` }, '', 'POST');
      const body = await session.json() as { session_id: string; nonce: string };
      nextApple = { sub, nonce: body.nonce };
      const response = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
        session_id: body.session_id, identity_token: await appleJwt({ sub, nonce: body.nonce }), authorization_code: `auth-code-${sub}`,
        deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
        installation: { app_id: appId, public_key: publicKey, signature: await sign(body.nonce) },
      }), 'POST');
      expect(response.status).toBe(200);
      return await response.json() as { token: string; profile: { name: string } };
    };
    const first = await open('consent-subject');
    const name = first.profile.name;
    expect((await protectedCall(first.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [{ id: 'personal:kept', name: 'Kept', lat: 0, lon: 0 }] }), { 'if-match': '"0"' })).status).toBe(200);
    const flat = await appleJwt({ sub: 'consent-subject', jti: 'flat-notice', event: 'consent-revoked' });
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, JSON.stringify({ payload: flat }), 'POST')).status).toBe(401);
    expect((await protectedCall(first.token, 'GET', '/d/session')).status).toBe(200);
    const coveredUntil = Date.now() + 1000;
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'consent-subject', event_time: noticeSeconds(coveredUntil) }, 'notice-consent-1');
    const applied = await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST');
    expect(applied.status).toBe(200);
    const replay = await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST');
    expect(await replay.json()).toEqual(await applied.json());
    const bare = await call('/d/session', { authorization: `Bearer ${first.token}` });
    expect(bare.status).toBe(401);
    expect(await bare.text()).toBe('');
    const withdrawn = await protectedCall(first.token, 'GET', '/d/session');
    expect(withdrawn.status).toBe(401);
    expect(await withdrawn.json()).toEqual({ code: 'provider_revoked' });
    const hidden = await protectedCall(first.token, 'GET', '/d/manifest.json');
    expect(hidden.status).toBe(401);
    expect(await hidden.text()).toBe('');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(coveredUntil + 5000);
    const replacement = await open('consent-subject');
    vi.useRealTimers();
    const targets = await protectedCall(replacement.token, 'GET', `/d/profiles/${name}/targets`);
    expect(await targets.json()).toEqual({ targets: [{ id: 'personal:kept', name: 'Kept', lat: 0, lon: 0 }], revision: 1 });
    const fresh = await appleNotice({ type: 'consent-revoked', sub: 'consent-subject', event_time: noticeSeconds(Date.now() + 60_000) }, 'notice-bad-sig');
    const bad = await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, JSON.stringify({ payload: flipSignatureByte((JSON.parse(fresh) as { payload: string }).payload) }), 'POST');
    expect(bad.status).toBe(401);
    expect((await protectedCall(replacement.token, 'GET', '/d/session')).status).toBe(200);
    const altered = await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, JSON.stringify({ payload: flipSignatureByte((JSON.parse(notice) as { payload: string }).payload) }), 'POST');
    expect(altered.status).toBe(401);
    expect((await protectedCall(replacement.token, 'GET', '/d/session')).status).toBe(200);
    const deleted = await open('delete-subject');
    const deletion = await appleNotice({ type: 'account-deleted', sub: 'delete-subject', event_time: noticeSeconds() }, 'notice-deleted-1');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, deletion, 'POST')).status).toBe(200);
    const signal = await call('/d/session', { authorization: `Bearer ${deleted.token}` });
    expect(signal.status).toBe(410);
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.77' }, '', 'POST');
    const again = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'delete-subject', nonce: again.nonce };
    const fenced = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: again.session_id, identity_token: await appleJwt({ sub: 'delete-subject', nonce: again.nonce }), authorization_code: 'auth-code-fenced-9',
      deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(again.nonce) },
    }), 'POST');
    expect(fenced.status).toBe(403);
    expect(await fenced.json()).toEqual({ error: 'enrollment_fenced' });
  });

  it('serves a private ios plan only to the granted native principal', async () => {
    const alice = await googleEnroll('alice-plan@example.com', 'alice-plan');
    const bob = await googleEnroll('bob-plan@example.com', 'bob-plan');
    const version = '20261211T000000Z';
    const aliceName = alice.body!.profile.name;
    const bobName = bob.body!.profile.name;
    const alicePath = `v/${version}/private/${aliceName}/ios_passes.json`;
    const bobPath = `v/${version}/private/${bobName}/ios_passes.json`;
    const aliceBody = JSON.stringify([{ target_id: 'alice-only' }]);
    const bobBody = JSON.stringify([{ target_id: 'bob-only' }]);
    const aliceSha = await sha256Hex(aliceBody);
    const bobSha = await sha256Hex(bobBody);
    records.set('manifest.json', {
      body: JSON.stringify({ version, artifacts: {} }),
      etag: 'public-manifest',
    });
    records.set(`protected/v/${version}/manifest.json`, {
      body: JSON.stringify({
        version,
        artifacts: {
          profiles: {
            [aliceName]: { ios_passes: { path: alicePath, sha256: aliceSha, bytes: aliceBody.length } },
            [bobName]: { ios_passes: { path: bobPath, sha256: bobSha, bytes: bobBody.length } },
          },
        },
      }),
      etag: 'protected-manifest',
    });
    records.set(`protected/${alicePath}`, { body: aliceBody, etag: 'alice-body' });
    records.set(`protected/${bobPath}`, { body: bobBody, etag: 'bob-body' });
    const aliceManifest = await protectedCall(alice.body!.token, 'GET', '/d/manifest.json');
    expect(aliceManifest.status).toBe(200);
    const aliceDoc = await aliceManifest.json() as { artifacts: { profiles: Record<string, { ios_passes?: { sha256: string } }> } };
    expect(aliceDoc.artifacts.profiles[aliceName]?.ios_passes?.sha256).toBe(aliceSha);
    expect(aliceDoc.artifacts.profiles[bobName]).toBeUndefined();
    const granted = await protectedCall(alice.body!.token, 'GET', `/d/${alicePath}`);
    expect(granted.status).toBe(200);
    expect(await sha256Hex(await granted.text())).toBe(aliceSha);
    const bobManifest = await protectedCall(bob.body!.token, 'GET', '/d/manifest.json');
    const bobDoc = await bobManifest.json() as { artifacts: { profiles: Record<string, unknown> } };
    expect(bobDoc.artifacts.profiles[aliceName]).toBeUndefined();
    expect(bobDoc.artifacts.profiles[bobName]).toBeTruthy();
    gets.length = 0;
    const bobDenied = await protectedCall(bob.body!.token, 'GET', `/d/${alicePath}`);
    expect(bobDenied.status).toBe(404);
    const deniedBody = await bobDenied.text();
    expect(deniedBody).toBe('');
    expect(await sha256Hex(deniedBody)).not.toBe(aliceSha);
    expect(bobDenied.headers.get('etag')).toBeNull();
    expect(gets.filter((key) => key === 'manifest.json' || key.startsWith('protected/'))).toEqual([]);
    const denied = await protectedCall(alice.body!.token, 'GET', `/d/${bobPath}`);
    expect(denied.status).toBe(404);
    expect(await denied.text()).toBe('');
    const nextVersion = '20261211T010000Z';
    const next = { body: JSON.stringify({ version: nextVersion, artifacts: {} }), etag: 'next' };
    records.set(`protected/v/${nextVersion}/manifest.json`, next);
    const current = await protectedCall(alice.body!.token, 'GET', '/d/manifest.json');
    expect(await current.json()).toEqual(aliceDoc);
    records.set('manifest.json', next);
    const updated = await protectedCall(alice.body!.token, 'GET', '/d/manifest.json');
    expect(await updated.json()).toEqual(JSON.parse(next.body));
    expect((await protectedCall(alice.body!.token, 'GET', `/d/${alicePath}`)).status).toBe(404);
  });

  it('ignores stale protected objects when a website-only tick reuses the version', async () => {
    const { body } = await googleEnroll();
    const version = '20261211T000000Z';
    const name = body!.profile.name;
    const path = `v/${version}/private/${name}/ios_passes.json`;
    const descriptor = { path, bytes: 2, sha256: await sha256Hex('[]') };
    const stale = { version, artifacts: { profiles: { [name]: { ios_passes: descriptor } } } };
    records.set(`protected/v/${version}/manifest.json`, { body: JSON.stringify(stale), etag: 'prior' });
    records.set(`protected/${path}`, { body: '[]', etag: 'prior-body' });
    records.set('manifest.json', { body: JSON.stringify({ version, artifacts: {} }), etag: 'first' });
    expect((await protectedCall(body!.token, 'GET', `/d/${path}`)).status).toBe(200);

    const website = { version, protected_plan: false, artifacts: {} };
    records.set('manifest.json', { body: JSON.stringify(website), etag: 'website' });
    gets.length = 0;
    const response = await protectedCall(body!.token, 'GET', '/d/manifest.json');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(website);
    for (const method of ['GET', 'HEAD']) {
      const denied = await protectedCall(body!.token, method, `/d/${path}`);
      expect(denied.status).toBe(404);
      expect(denied.headers.get('etag')).toBeNull();
      expect(await denied.text()).toBe('');
    }
    expect(gets.filter((key) => key.startsWith('protected/'))).toEqual([]);
  });

  it('refuses a malformed website-only marker before looking up private data', async () => {
    const { body } = await googleEnroll();
    const invalid = { version: '20261211T000000Z', protected_plan: 'false', artifacts: {} };
    records.set('manifest.json', { body: JSON.stringify(invalid), etag: 'malformed' });
    gets.length = 0;
    const response = await protectedCall(body!.token, 'GET', '/d/manifest.json');
    expect(response.status).toBe(503);
    expect(gets.filter((key) => key.startsWith('protected/'))).toEqual([]);
  });

  it('rejects a private descriptor embedded in a website-only plan', async () => {
    const { body } = await googleEnroll();
    const name = body!.profile.name;
    const version = '20261211T000000Z';
    const path = `v/${version}/private/${name}/ios_passes.json`;
    const descriptor = { path, sha256: await sha256Hex('[]'), bytes: 2 };
    const artifacts = { profiles: { [name]: { ios_passes: descriptor } } };
    records.set('manifest.json', { body: JSON.stringify({ version, protected_plan: false, artifacts }), etag: 'invalid' });
    records.set(`protected/${path}`, { body: '[]', etag: 'stale' });
    gets.length = 0;
    expect((await protectedCall(body!.token, 'GET', `/d/${path}`)).status).toBe(404);
    expect((await protectedCall(body!.token, 'GET', '/d/manifest.json')).status).toBe(503);
    expect(gets.filter((key) => key.startsWith('protected/'))).toEqual([]);
  });

  it.each(['manifest', 'GET', 'HEAD', 'conditional', 'first chunk', 'next chunk'])(
    'stops a private %s when a website-only tick replaces the pointer',
    async (phase) => {
      const { body } = await googleEnroll();
      const version = '20261211T000000Z';
      const name = body!.profile.name;
      const path = `v/${version}/private/${name}/ios_passes.json`;
      const content = JSON.stringify(['x'.repeat(70000)]);
      const descriptor = { path, sha256: await sha256Hex(content), bytes: content.length };
      const projection = { version, artifacts: { profiles: { [name]: { ios_passes: descriptor } } } };
      const manifest = `protected/v/${version}/manifest.json`;
      records.set('manifest.json', { body: JSON.stringify({ version, artifacts: {} }), etag: 'public' });
      records.set(manifest, { body: JSON.stringify(projection), etag: 'projection' });
      records.set(`protected/${path}`, { body: content, etag: 'prior' });
      const replace = () => records.set('manifest.json', {
        body: JSON.stringify({ version, protected_plan: false, artifacts: {} }), etag: 'website',
      });
      const method = phase === 'HEAD' ? 'head' : 'get';
      const bucket = env.SITE as unknown as Record<'get' | 'head', (key: string) => Promise<unknown>>;
      const original = bucket[method].bind(bucket);
      bucket[method] = async (key) => {
        const object = await original(key);
        if (key !== (phase === 'manifest' ? manifest : `protected/${path}`)) return object;
        if (phase === 'first chunk') {
          return {
            httpEtag: '"prior"', size: content.length,
            body: new ReadableStream<Uint8Array>({
              pull(controller) {
                replace();
                controller.enqueue(new TextEncoder().encode(content));
                controller.close();
              },
            }, { highWaterMark: 0 }),
          };
        }
        if (phase !== 'next chunk') replace();
        return object;
      };
      const route = phase === 'manifest' ? '/d/manifest.json' : `/d/${path}`;
      const headers: Record<string, string> = phase === 'conditional' ? { 'if-none-match': '"prior"' } : {};
      const result = await protectedCall(body!.token, method.toUpperCase(), route, undefined, headers);
      if (phase === 'next chunk') {
        expect(result.status).toBe(200);
        const reader = result.body!.getReader();
        expect((await reader.read()).value?.length).toBe(65536);
        replace();
        await expect(reader.read()).rejects.toThrow('authorization_closed');
      } else {
        expect(result.status).toBe(404);
        expect(result.headers.get('etag')).toBeNull();
        expect(await result.text()).toBe('');
      }
    },
  );

  it('rechecks admission before protected GET, HEAD, and conditional headers', async () => {
    const denyDuring = async (method: 'get' | 'head', extra: Record<string, string> = {}) => {
      const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
      const listedBefore = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string }> };
      const known = new Set(listedBefore.devices.map((device) => device.device_id));
      const enrolled = await googleEnroll(`${method}-${extra['if-none-match'] ? 'conditional' : 'open'}@example.com`, `${method}-${Object.keys(extra).length}`);
      const name = enrolled.body!.profile.name;
      const version = '20261211T000000Z';
      const path = `v/${version}/private/${name}/ios_passes.json`;
      const body = '["protected"]';
      records.set('manifest.json', { body: JSON.stringify({ version, artifacts: {} }), etag: 'public' });
      records.set(`protected/v/${version}/manifest.json`, {
        body: JSON.stringify({
          version,
          artifacts: { profiles: { [name]: { ios_passes: { path, sha256: 'aa', bytes: body.length } } } },
        }),
        etag: 'protected-manifest',
      });
      records.set(`protected/${path}`, { body, etag: 'protected-body' });
      let release = () => {};
      let mark = () => {};
      const entered = new Promise<void>((resolve) => { mark = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const bucket = env.SITE as unknown as Record<'get' | 'head', (key: string) => Promise<unknown>>;
      const original = bucket[method].bind(bucket);
      bucket[method] = async (key: string) => {
        if (key === `protected/${path}`) {
          mark();
          await hold;
        }
        return original(key);
      };
      const pending = protectedCall(enrolled.body!.token, method === 'head' ? 'HEAD' : 'GET', `/d/${path}`, undefined, extra);
      await entered;
      const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string }> };
      const mine = listed.devices.find((device) => !known.has(device.device_id));
      expect(mine).toBeTruthy();
      expect((await call(`/api/owner/devices/${mine!.device_id}/revoke`, {
        'cf-access-jwt-assertion': ownerJwt, origin,
      }, '{}', 'POST')).status).toBe(200);
      release();
      const admitted = await pending;
      bucket[method] = original;
      expect(admitted.status).toBe(404);
      expect(admitted.headers.get('etag')).toBeNull();
      expect(await admitted.text()).toBe('');
    };
    await denyDuring('get');
    await denyDuring('head');
    await denyDuring('get', { 'if-none-match': '"protected-body"' });
    await denyDuring('head', { 'if-none-match': '"protected-body"' });
  });

  it.each(['first chunk', 'conditional cancellation'])('denies protected headers after revocation during %s', async (phase) => {
    const enrolled = await googleEnroll();
    const name = enrolled.body!.profile.name;
    const version = '20261211T000000Z';
    const path = `v/${version}/private/${name}/ios_passes.json`;
    records.set('manifest.json', { body: JSON.stringify({ version, artifacts: {} }), etag: 'public' });
    records.set(`protected/v/${version}/manifest.json`, {
      body: JSON.stringify({ version, artifacts: { profiles: { [name]: {
        ios_passes: { path, sha256: await sha256Hex('[]'), bytes: 2 },
      } } } }),
      etag: 'protected-manifest',
    });
    let revocationStatus = 0;
    const revoke = async () => {
      const result = await call('/d/installations/revoke', { authorization: `Bearer ${enrolled.body!.revoke_proof}` }, '{}', 'POST');
      revocationStatus = result.status;
    };
    const bucket = env.SITE as unknown as { get(key: string): Promise<unknown> };
    const original = bucket.get.bind(bucket);
    bucket.get = async (key) => key !== `protected/${path}` ? original(key) : {
      httpEtag: '"protected-body"', size: 2,
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          await revoke();
          controller.enqueue(new TextEncoder().encode('[]'));
          controller.close();
        },
        cancel: revoke,
      }, { highWaterMark: 0 }),
    };
    const result = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined,
      phase === 'first chunk' ? {} : { 'if-none-match': '"protected-body"' });
    expect(result.status).toBe(404);
    expect(revocationStatus).toBe(200);
    expect(result.headers.get('etag')).toBeNull();
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(await result.text()).toBe('');
  });

  it('resolves a flat generator artifact for the owning account only', async () => {
    const owner = await googleEnroll('flat-owner@example.com', 'flat-owner');
    const other = await googleEnroll('flat-other@example.com', 'flat-other');
    const version = '2026-12-03T00';
    const name = owner.body!.profile.name;
    const path = `v/${version}/passes_${name}.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 12 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'FLAT-PROFILE', etag: 'flat' });
    const open = await protectedCall(owner.body!.token, 'GET', `/d/${path}`);
    expect(open.status).toBe(200);
    expect(await open.text()).toBe('FLAT-PROFILE');
    gets.length = 0;
    heads.length = 0;
    const shared = await protectedCall(other.body!.token, 'GET', `/d/${path}`);
    expect(shared.status).toBe(404);
    expect(gets.some((key) => key === path || key === 'manifest.json')).toBe(false);
    expect(heads.some((key) => key === path || key === 'manifest.json')).toBe(false);
    const unlisted = await protectedCall(owner.body!.token, 'GET', '/d/v/2026-12-03T00/missing.json');
    expect(unlisted.status).toBe(404);
    expect(gets.filter((key) => key === 'v/2026-12-03T00/missing.json' || key === path)).toEqual([]);
    const common = `v/${version}/top_24h.json`;
    const ownFlat = `v/${version}/top_24h_${name}.json`;
    const absent = `v/${version}/top_24h_u-other.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: {
        top_24h: { path: common, sha256: 'cc', bytes: 6 },
        profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 12 }, top_24h: { path: ownFlat, sha256: 'dd', bytes: 7 } } },
      },
    }), etag: 'manifest-flat' });
    records.set(common, { body: 'COMMON', etag: 'common' });
    records.set(ownFlat, { body: 'OWNFLAT', etag: 'ownflat' });
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/${common}`)).text()).toBe('COMMON');
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/${ownFlat}`)).text()).toBe('OWNFLAT');
    const site = (keys: string[]) => keys.filter((key) => key === 'manifest.json' || key.startsWith('v/'));
    const mark = () => ({ gets: [...gets], heads: [...heads] });
    const span = (start: { gets: string[]; heads: string[] }, end: { gets: string[]; heads: string[] }) => ({
      gets: site(end.gets.slice(start.gets.length)), heads: site(end.heads.slice(start.heads.length)),
    });
    const start = mark();
    const present = await protectedCall(other.body!.token, 'GET', `/d/${path}`);
    const mid = mark();
    const unseen = await protectedCall(other.body!.token, 'GET', `/d/${absent}`);
    const end = mark();
    expect(present.status).toBe(404);
    expect(unseen.status).toBe(present.status);
    expect(span(start, mid)).toEqual(span(mid, end));
    expect(span(start, mid)).toEqual({ gets: [], heads: [] });
    expect([...span(start, end).gets, ...span(start, end).heads]).not.toContain(path);
    expect([...span(start, end).gets, ...span(start, end).heads]).not.toContain(absent);
  });

  it('does not admit a withdrawal that lands before the counter transition', async () => {
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.61' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'withdraw-subject', nonce: opened.nonce };
    const enrolled = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'withdraw-subject', nonce: opened.nonce }),
      authorization_code: 'auth-code-withdraw', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    const body = await enrolled.json() as { token: string };
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    const namespace = env.DEVICE_ACCOUNTS as unknown as { get: (id: DurableObjectId) => { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } };
    const originalGet = namespace.get.bind(namespace);
    namespace.get = (id) => {
      const stub = originalGet(id);
      return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const text = typeof init?.body === 'string' ? init.body : '';
        if (armed && text.includes('"op":"advance"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const pending = protectedCall(body.token, 'GET', '/d/session');
    await entered;
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'withdraw-subject', event_time: noticeSeconds() }, 'notice-race-1');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    release();
    const sessionRead = await pending;
    expect(sessionRead.status).toBe(401);
    expect(await sessionRead.json()).toEqual({ code: 'provider_revoked' });
    const deleted = await deleteAccount(body.token, keys.primary);
    expect(deleted.response.status).toBe(401);
  });

  it('keeps a concurrent target edit when an older If-Match is rejected', async () => {
    const owner = await googleEnroll('rev-owner@example.com', 'rev-owner');
    const second = await googleEnroll('rev-owner@example.com', 'rev-owner');
    const profile = owner.body!.profile.name;
    const original = { id: 'personal:original', name: 'Original', lat: 1, lon: 2 };
    const fresh = { id: 'personal:fresh', name: 'Fresh', lat: 3, lon: 4 };
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [original] }), { 'if-match': '"0"' })).status).toBe(200);
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    accounts.pauseCommit = async () => {
      if (!armed) return;
      armed = false;
      mark();
      await hold;
    };
    const stale = protectedCall(second.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [original] }), { 'if-match': '"0"' });
    await entered;
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [fresh] }), { 'if-match': '"1"' })).status).toBe(200);
    release();
    expect((await stale).status).toBe(412);
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [fresh], revision: 2 });
  });

  it('starts a delayed target write from the revision it finds', async () => {
    const owner = await googleEnroll('fresh-owner@example.com', 'fresh-owner');
    const second = await googleEnroll('fresh-owner@example.com', 'fresh-owner');
    const profile = owner.body!.profile.name;
    const staleBody = { id: 'personal:stale', name: 'Stale', lat: 1, lon: 2 };
    const fresh = { id: 'personal:fresh', name: 'Fresh', lat: 3, lon: 4 };
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [staleBody] }), { 'if-match': '"0"' })).status).toBe(200);
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    accounts.pauseCommit = async () => {
      if (!armed) return;
      armed = false;
      mark();
      await hold;
    };
    const delayed = protectedCall(second.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [staleBody] }), { 'if-match': '"1"' });
    await entered;
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [fresh] }), { 'if-match': '"1"' })).status).toBe(200);
    release();
    expect((await delayed).status).toBe(412);
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [fresh], revision: 2 });
  });

  it('keeps fixture and production installation indexes apart', async () => {
    await googleEnroll('realm-crew@example.com', 'realm-crew');
    expect([...records.keys()]).toContain('_fx/index/installations');
    expect([...records.keys()].some((key) => key.includes('${prefix'))).toBe(false);
    const owner = await web('/api/owner/devices', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    expect(await owner.json()).toEqual({ devices: [] });
  });

  it('stores the subject hash and the profile owner in the account record', async () => {
    const enrolled = await googleEnroll('pointer-crew@example.com', 'pointer-crew');
    expect(enrolled.response.status).toBe(200);
    const dump = accounts.dumps()[0];
    expect(dump?.get('profile-owner')).toBe(enrolled.body!.profile.name);
    expect(typeof dump?.get('subject')).toBe('string');
  });

  it('writes the profile route before the subject record', async () => {
    failSubject = true;
    const enrolled = await googleEnroll('order-crew@example.com', 'order-crew');
    expect(enrolled.response.status).toBe(503);
    expect(enrolled.body).toBeNull();
    const profileAt = putKeys.findIndex((key) => key.includes('/profile/'));
    expect(profileAt).toBeGreaterThanOrEqual(0);
    expect(putKeys.some((key) => key.includes('/subject/'))).toBe(false);
    expect([...records.keys()].some((key) => key.includes('/profile/'))).toBe(true);
    expect([...records.keys()].some((key) => key.includes('/subject/'))).toBe(false);
  });

  it('bounds authorization work and gates HEAD, range, and conditional reads', async () => {
    const enrolled = await googleEnroll('gate-crew@example.com', 'gate-crew');
    const name = enrolled.body!.profile.name;
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    const payload = `${'B'.repeat(RELEASE_CHUNK_BYTES * 2)}TAIL`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: payload.length } } } },
    }), etag: 'manifest' });
    records.set(path, { body: payload, etag: 'artifact' });
    let pulled = 0;
    const bucket = env.SITE as unknown as { get: (key: string, options?: unknown) => Promise<unknown> };
    const originalGet = bucket.get.bind(bucket);
    bucket.get = async (key: string, options?: unknown) => {
      if (key !== path) return originalGet(key, options);
      const total = payload.length;
      return {
        etag: 'artifact', httpEtag: '"artifact"', size: total, uploaded: new Date('2026-12-01T00:00:00.500Z'), httpMetadata: { contentType: 'application/octet-stream' },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= total) {
              controller.close();
              return;
            }
            const size = Math.min(1024, total - pulled);
            controller.enqueue(new TextEncoder().encode(payload.slice(pulled, pulled + size)));
            pulled += size;
          },
        }, { highWaterMark: 0 }),
      };
    };
    accounts.ops = 0;
    const full = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`);
    expect(pulled).toBeLessThanOrEqual(RELEASE_CHUNK_BYTES);
    expect(full.status).toBe(200);
    expect(await full.text()).toBe(payload);
    expect(accounts.ops).toBeLessThanOrEqual(4);
    bucket.get = originalGet;
    heads.length = 0;
    gets.length = 0;
    const head = await protectedCall(enrolled.body!.token, 'HEAD', `/d/${path}`);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(gets.filter((key) => key === path)).toEqual([]);
    expect(heads).toContain(path);
    const ignored = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { range: 'bytes=0-3' });
    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe(payload);
    const suffix = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { range: 'bytes=-4' });
    expect(suffix.status).toBe(200);
    expect(await suffix.text()).toBe(payload);
    let canceled = false;
    bucket.get = async (key: string, options?: unknown) => {
      if (key !== path) return originalGet(key, options);
      canceled = false;
      return {
        etag: 'artifact', httpEtag: '"artifact"', size: 4, uploaded: new Date('2026-12-01T00:00:00.500Z'),
        httpMetadata: { contentType: 'application/octet-stream' },
        body: new ReadableStream<Uint8Array>({
          pull(controller) { controller.enqueue(new TextEncoder().encode('WEAK')); },
          cancel() { canceled = true; },
        }),
      };
    };
    const matched = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"artifact"' });
    expect(matched.status).toBe(304);
    expect(canceled).toBe(true);
    const dated = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Tue, 01 Dec 2026 00:00:00 GMT' });
    expect(dated.status).toBe(304);
    expect(canceled).toBe(true);
    bucket.get = originalGet;
    gets.length = 0;
    const cached = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"artifact"' });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe('');
    expect(gets.filter((key) => key === path)).toEqual([path]);
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string }> };
    const other = await googleEnroll('gate-other@example.com', 'gate-other');
    const otherPath = `v/${version}/profiles/${other.body!.profile.name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: {
        [name]: { passes: { path, sha256: 'aa', bytes: payload.length } },
        [other.body!.profile.name]: { passes: { path: otherPath, sha256: 'bb', bytes: 5 } },
      } },
    }), etag: 'manifest-2' });
    records.set(otherPath, { body: 'OTHER', etag: 'other' });
    const open = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`);
    const reader = open.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(RELEASE_CHUNK_BYTES);
    expect((await call(`/api/owner/devices/${listed.devices[0]!.device_id}/revoke`, {
      'cf-access-jwt-assertion': ownerJwt, origin,
    }, '{}', 'POST')).status).toBe(200);
    const unrelated = await protectedCall(other.body!.token, 'GET', `/d/${otherPath}`);
    expect(unrelated.status).toBe(200);
    expect(await unrelated.text()).toBe('OTHER');
    await expect(reader.read()).rejects.toThrow('authorization_closed');
    const conditional = await call(`/d/${path}`, { authorization: `Bearer ${enrolled.body!.token}`, 'if-none-match': 'artifact' });
    expect(conditional.status).toBe(401);
    expect(conditional.status).not.toBe(304);
    expect(conditional.headers.get('etag')).toBeNull();
    expect(conditional.headers.get('content-type')).toBeNull();
  });

  it('lets a revoke and a provider withdrawal both commit', async () => {
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.63' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'race-subject', nonce: opened.nonce };
    const enrolled = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'race-subject', nonce: opened.nonce }),
      authorization_code: 'auth-code-race', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    const body = await enrolled.json() as { token: string; revoke_proof: string; profile: { name: string } };
    const shown = await protectedCall(body.token, 'GET', '/d/session');
    const sessionBody = await shown.json() as { profile: { name: string }; profiles: Array<{ name: string }> };
    expect(sessionBody.profiles).toEqual([sessionBody.profile]);
    expect(sessionBody.profile.name).toBe(body.profile.name);
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'race-subject', event_time: noticeSeconds() }, 'notice-race-both');
    const [revoked, withdrawn] = await Promise.all([
      call('/d/installations/revoke', { authorization: `Bearer ${body.revoke_proof}` }, '{}', 'POST'),
      call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST'),
    ]);
    expect(revoked.status).toBe(200);
    expect(withdrawn.status).toBe(200);
    const again = await call('/d/installations/revoke', { authorization: `Bearer ${body.revoke_proof}` }, '{}', 'POST');
    expect(again.status).toBe(200);
    const sessionRead = await call('/d/session', { authorization: `Bearer ${body.token}` });
    expect(sessionRead.status).toBe(401);
    const installation = Object.values((accounts.dumps()[0]?.get('account') as { installations: Record<string, { revoked: boolean; provider_revoked: boolean }> }).installations)[0];
    expect(installation?.revoked).toBe(true);
    expect(installation?.provider_revoked).toBe(true);
  });

  it('requires If-Match and compares validators at HTTP strength', async () => {
    const enrolled = await googleEnroll('revision-crew@example.com', 'revision-crew');
    const name = enrolled.body!.profile.name;
    const missing = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }));
    expect(missing.status).toBe(428);
    expect(missing.headers.get('etag')).toBeNull();
    expect(missing.headers.get('content-type')).toBeNull();
    const weakWrite = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': 'W/"0"' });
    expect(weakWrite.status).toBe(412);
    const listed = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': 'W/"9", "0"' });
    expect(listed.status).toBe(412);
    const starWrite = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': '*' });
    expect(starWrite.status).toBe(412);
    const emptyIfMatch = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': '' });
    expect(emptyIfMatch.status).toBe(412);
    const trailingComma = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': '"0",' });
    expect(trailingComma.status).toBe(412);
    const one = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }), { 'if-match': '"0"' });
    expect(one.status).toBe(200);
    expect(one.headers.get('etag')).toBe('"1"');
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 4 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'WEAK', etag: 'artifact' });
    const weak = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': 'W/"artifact"' });
    expect(weak.status).toBe(304);
    expect(weak.headers.get('etag')).toBe('"artifact"');
    expect(weak.headers.get('last-modified')).toBe('Tue, 01 Dec 2026 00:00:00 GMT');
    const bareTag = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': 'artifact' });
    expect(bareTag.status).toBe(200);
    expect(bareTag.headers.get('last-modified')).toBe('Tue, 01 Dec 2026 00:00:00 GMT');
    const emptyMatch = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '', 'if-modified-since': 'Tue, 01 Dec 2026 00:00:00 GMT' });
    expect(emptyMatch.status).toBe(200);
    const list = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"nope", W/"artifact"' });
    expect(list.status).toBe(304);
    const trailingMatch = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"artifact",' });
    expect(trailingMatch.status).toBe(304);
    const emptyMembers = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"artifact", ,' });
    expect(emptyMembers.status).toBe(304);
    const star = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '*' });
    expect(star.status).toBe(304);
    const embedded = env.SITE as unknown as { get: (key: string, options?: unknown) => Promise<Record<string, unknown> | null> };
    const embeddedGet = embedded.get.bind(embedded);
    embedded.get = async (key: string, options?: unknown) => {
      const row = await embeddedGet(key, options);
      if (key !== path || !row) return row;
      return { ...row, etag: 'a,b', httpEtag: '"a,b"' };
    };
    const comma = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"a,b"' });
    expect(comma.status).toBe(304);
    const starInList = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '*, "nope"' });
    expect(starInList.status).toBe(200);
    embedded.get = embeddedGet;
    const invalidNeighbour = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': '"art ifact", "artifact"' });
    expect(invalidNeighbour.status).toBe(200);
    expect(await invalidNeighbour.text()).toBe('WEAK');
    const head = await protectedCall(enrolled.body!.token, 'HEAD', `/d/${path}`, undefined, { 'if-none-match': '"artifact"' });
    expect(head.status).toBe(304);
    const sameSecond = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Tue, 01 Dec 2026 00:00:00 GMT' });
    expect(sameSecond.status).toBe(304);
    const since = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Wed, 02 Dec 2026 00:00:00 GMT' });
    expect(since.status).toBe(304);
    const fresh = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Mon, 30 Nov 2026 23:59:59 GMT' });
    expect(fresh.status).toBe(200);
    const rfc850 = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Tuesday, 01-Dec-26 00:00:00 GMT' });
    expect(rfc850.status).toBe(304);
    const rolled = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Tuesday, 01-Dec-76 00:00:00 GMT' });
    expect(rolled.status).toBe(304);
    const asctime = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Tue Dec  1 00:00:00 2026' });
    expect(asctime.status).toBe(304);
    const impossibleHeader = 'Wed, 31 Feb 2027 00:00:00 GMT';
    expect(Date.parse(impossibleHeader)).toBe(Date.parse('Wed, 03 Mar 2027 00:00:00 GMT'));
    expect(Date.parse(impossibleHeader)).toBeGreaterThan(Date.parse('Tue, 01 Dec 2026 00:00:00 GMT'));
    const impossible = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': impossibleHeader });
    expect(impossible.status).toBe(200);
    expect(await impossible.text()).toBe('WEAK');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2051-01-01T00:00:00Z'));
    const separators = `${Array.from({ length: 9 }, (_, index) => `"n${index}"`).join(', ')}, "artifact"`;
    const longList = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': separators });
    expect(longList.status).toBe(304);
    const oneComma = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': ',' });
    expect(oneComma.status).toBe(200);
    expect(await oneComma.text()).toBe('WEAK');
    const onlyCommas = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': ',,,' });
    expect(onlyCommas.status).toBe(200);
    expect(await onlyCommas.text()).toBe('WEAK');
    const leadingComma = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': ', "artifact"' });
    expect(leadingComma.status).toBe(304);
    const year00 = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Friday, 01-Jan-00 00:00:00 GMT' });
    expect(year00.status).toBe(304);
    const year01 = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Saturday, 01-Jan-01 00:00:00 GMT' });
    expect(year01.status).toBe(304);
    const pastHorizon = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Sunday, 02-Jan-01 00:00:00 GMT' });
    expect(pastHorizon.status).toBe(200);
    expect(await pastHorizon.text()).toBe('WEAK');
    const year99 = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Thursday, 01-Jan-99 00:00:00 GMT' });
    expect(year99.status).toBe(304);
    const year02 = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Sunday, 01-Jan-02 00:00:00 GMT' });
    expect(year02.status).toBe(200);
    expect(await year02.text()).toBe('WEAK');
    vi.useRealTimers();
    const wrongDay = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Mon, 01 Dec 2026 00:00:00 GMT' });
    expect(wrongDay.status).toBe(200);
    const bucket = env.SITE as unknown as { get: (key: string) => Promise<unknown> };
    const originalGet = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      if (key !== path) return originalGet(key);
      return { etag: 'raw-only', size: 4, uploaded: new Date('2026-12-01T00:00:00.500Z'), body: 'WEAK' };
    };
    const bare = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`);
    expect(bare.status).toBe(404);
    expect(bare.headers.get('etag')).toBeNull();
    expect(await bare.text()).toBe('');
    bucket.get = originalGet;
    records.set('public/iss-elements.json', { body: '{"ok":true}', etag: 'elements' });
    const elements = await web('/d/public/iss-elements.json', { origin: 'https://map.astroanil.dev' });
    expect(elements.status).toBe(200);
    expect(elements.headers.get('access-control-allow-origin')).toBe('https://map.astroanil.dev');
    expect(elements.headers.get('vary')).toBe('origin');
    const wrapped = await web('/d/not-a-route', { origin: 'https://map.astroanil.dev' });
    expect(wrapped.status).toBe(401);
    expect(wrapped.headers.get('access-control-allow-origin')).toBeNull();
    expect(wrapped.headers.get('vary')).toBeNull();
  });

  it('lets a later installation of the same account read its own artifact', async () => {
    const first = await googleEnroll('second-owner@example.com', 'second-owner');
    const second = await googleEnroll('second-owner@example.com', 'second-owner');
    const stranger = await googleEnroll('second-other@example.com', 'second-other');
    const profile = first.body!.profile.name;
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${profile}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [profile]: { passes: { path, sha256: 'aa', bytes: 4 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'NEXT', etag: 'next' });
    const read = await protectedCall(second.body!.token, 'GET', `/d/${path}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('NEXT');
    const shared = await protectedCall(stranger.body!.token, 'GET', `/d/${path}`);
    expect(shared.status).toBe(404);
    expect(shared.headers.get('etag')).toBeNull();
    expect(shared.headers.get('content-type')).toBeNull();
  });

  it('resumes enrollment when the profile route already exists', async () => {
    failSubject = true;
    const first = await googleEnroll('retry-crew@example.com', 'retry-crew');
    expect(first.response.status).toBe(503);
    const profileKey = [...records.keys()].find((key) => key.includes('/profile/'));
    expect(profileKey).toBeTruthy();
    failSubject = false;
    const second = await googleEnroll('retry-crew@example.com', 'retry-crew');
    expect(second.response.status).toBe(200);
    expect([...records.keys()].filter((key) => key.includes('/profile/'))).toEqual([profileKey]);
    const session = await protectedCall(second.body!.token, 'GET', '/d/session');
    expect((await session.json() as { profiles: Array<{ name: string }> }).profiles).toHaveLength(1);
  });

  it('answers a private preflight without the public CORS header', async () => {
    const preflight = await web('/d/session', { origin: 'https://map.astroanil.dev' }, undefined, 'OPTIONS');
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    records.set('public/iss-elements.json', { body: '{"ok":true}', etag: 'elements' });
    const varied = await web('/d/public/iss-elements.json');
    expect(varied.status).toBe(200);
    expect(varied.headers.get('vary')).toBe('origin');
  });

  it('cancels a later device-route chunk after revoke', async () => {
    const owner = await googleEnroll('host-crew@example.com', 'host-crew');
    const version = '2026-12-03T00';
    const name = owner.body!.profile.name;
    const path = `v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: RELEASE_CHUNK_BYTES + 4 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: `${'A'.repeat(RELEASE_CHUNK_BYTES)}TAIL`, etag: 'artifact' });
    let canceled = false;
    const bucket = env.SITE as unknown as { get: (key: string, options?: unknown) => Promise<unknown> };
    const originalGet = bucket.get.bind(bucket);
    const headChunk = new Uint8Array(RELEASE_CHUNK_BYTES).fill(65);
    const tailChunk = new TextEncoder().encode('TAIL');
    bucket.get = async (key: string, options?: unknown) => {
      if (key !== path) return originalGet(key, options);
      let part = 0;
      return {
        etag: 'artifact', httpEtag: '"artifact"', size: headChunk.byteLength + tailChunk.byteLength,
        uploaded: new Date('2026-12-01T00:00:00.500Z'), httpMetadata: { contentType: 'application/octet-stream' },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (part === 0) { part = 1; controller.enqueue(headChunk); return; }
            if (part === 1) { part = 2; controller.enqueue(tailChunk); return; }
            controller.close();
          },
          cancel() { canceled = true; },
        }, { highWaterMark: 0 }),
      };
    };
    const opened = await protectedCall(owner.body!.token, 'GET', `/d/${path}`);
    expect(opened.status).toBe(200);
    expect(opened.headers.get('etag')).toBe('"artifact"');
    const reader = opened.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(RELEASE_CHUNK_BYTES);
    expect((await call('/d/installations/revoke', { authorization: `Bearer ${owner.body!.revoke_proof}` }, '{}', 'POST')).status).toBe(200);
    await expect(reader.read()).rejects.toThrow('authorization_closed');
    expect(canceled).toBe(true);
    bucket.get = originalGet;
  });

  it('denies a device read retired between assertion and admission', async () => {
    const enrolled = await googleEnroll('between-crew@example.com', 'between-crew');
    const name = enrolled.body!.profile.name;
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 4 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'LIVE', etag: 'live' });
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    const namespace = env.DEVICE_ACCOUNTS as unknown as { get: (id: DurableObjectId) => { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } };
    const originalGet = namespace.get.bind(namespace);
    namespace.get = (id) => {
      const stub = originalGet(id);
      return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const text = typeof init?.body === 'string' ? init.body : '';
        if (armed && text.includes('"op":"release"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const pending = protectedCall(enrolled.body!.token, 'GET', `/d/${path}`);
    await entered;
    const deleted = await deleteAccount(enrolled.body!.token, enrolled.keys.primary);
    expect(deleted.response.status).toBe(202);
    release();
    const read = await pending;
    expect(read.status).toBe(404);
    expect(read.headers.get('etag')).toBeNull();
    expect(await read.text()).toBe('');
  });

  it('heals a lost subject settlement from the retired account', async () => {
    const enrolled = await googleEnroll('heal-crew@example.com', 'heal-crew');
    subjectFails = 1;
    const lost = await deleteAccount(enrolled.body!.token, enrolled.keys.primary);
    expect(lost.response.status).toBe(503);
    const view = (accounts.dumps()[0]?.get('account') as { view: { deleted: boolean } }).view;
    expect(view.deleted).toBe(true);
    const subjectKey = [...records.keys()].find((key) => key.includes('/subject/'));
    expect(subjectKey).toBeTruthy();
    const retiredId = JSON.parse(records.get(subjectKey!)!.body).account_id as string;
    expect(retiredId).toBeTruthy();
    const healed = await googleEnroll('heal-crew@example.com', 'heal-crew');
    expect(healed.response.status).toBe(200);
    const settled = JSON.parse(records.get(subjectKey!)!.body) as { account_id: string | null };
    expect(settled.account_id).toBeTruthy();
    expect(settled.account_id).not.toBe(retiredId);
    const retired = accounts.dumps().map((dump) => dump.get('account') as { view: { account_id: string; deleted: boolean } } | undefined).find((state) => state?.view.account_id === retiredId);
    expect(retired?.view.deleted).toBe(true);
  });

  it('refuses an enrollment retry when a tombstone lands during the subject write', async () => {
    failSubject = true;
    const first = await googleEnroll('tomb-crew@example.com', 'tomb-crew');
    expect(first.response.status).toBe(503);
    failSubject = false;
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    let pausedKey = '';
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    bucket.put = async (key, body, options) => {
      if (armed && key.includes('/subject/')) {
        armed = false;
        pausedKey = key;
        mark();
        await hold;
      }
      return originalPut(key, body, options);
    };
    const pending = googleEnroll('tomb-crew@example.com', 'tomb-crew');
    await entered;
    records.set(pausedKey, { body: JSON.stringify({ account_id: null, generation: 0, apple_deleted: true }), etag: 'tomb' });
    release();
    const second = await pending;
    expect(second.response.status).toBe(403);
    expect(await second.response.json()).toEqual({ error: 'enrollment_fenced' });
    expect(second.body).toBeNull();
  });

  it('binds the retry deletion verifiers before the first installation', async () => {
    failSubject = true;
    const first = await googleEnroll('bind-crew@example.com', 'bind-crew');
    expect(first.response.status).toBe(503);
    failSubject = false;
    const second = await googleEnroll('bind-crew@example.com', 'bind-crew');
    expect(second.response.status).toBe(200);
    const stale = await deleteAccount(second.body!.token, first.keys.primary);
    expect(stale.response.status).toBe(401);
    const fresh = await deleteAccount(second.body!.token, second.keys.primary);
    expect(fresh.response.status).toBe(202);
  });

  it('keeps the spare verifier from the first issuance that commits', async () => {
    failSubject = true;
    const created = await googleEnroll('spare-crew@example.com', 'spare-crew');
    expect(created.response.status).toBe(503);
    failSubject = false;
    const releases: Array<() => void> = [];
    let signal = () => {};
    const arrived = () => new Promise<void>((resolve) => { signal = resolve; });
    accounts.pauseCommit = () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve); });
      signal();
      return gate;
    };
    let next = arrived();
    const pendingFirst = googleEnroll('spare-crew@example.com', 'spare-crew');
    await next;
    next = arrived();
    const pendingSecond = googleEnroll('spare-crew@example.com', 'spare-crew');
    await next;
    expect(releases).toHaveLength(2);
    releases[0]!();
    const first = await pendingFirst;
    releases[1]!();
    const second = await pendingSecond;
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    const view = (accounts.dumps()[0]?.get('account') as { view: { spare_verifier: string; deletion_verifier: string; installation_count: number } }).view;
    expect(view.installation_count).toBe(2);
    expect(view.spare_verifier).toBe(first.keys.spare_verifier);
    expect(view.deletion_verifier).toBe(first.keys.deletion_verifier);
    expect(view.spare_verifier).not.toBe(second.keys.spare_verifier);
  });

  it('leaves a newer unbound tombstone in place when a retirement settlement arrives late', async () => {
    const enrolled = await googleEnroll('late-crew@example.com', 'late-crew');
    const subjectKey = [...records.keys()].find((key) => key.includes('/subject/'));
    expect(subjectKey).toBeTruthy();
    const original = JSON.parse(records.get(subjectKey!)!.body) as { generation: number };
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    bucket.put = async (key, body, options) => {
      if (armed && key.includes('/subject/')) {
        armed = false;
        mark();
        await hold;
      }
      return originalPut(key, body, options);
    };
    const pending = deleteAccount(enrolled.body!.token, enrolled.keys.primary).then((result) => result.response);
    await entered;
    const tombstone = { account_id: null, generation: original.generation + 1, apple_deleted: true };
    records.set(subjectKey!, { body: JSON.stringify(tombstone), etag: 'tombstone' });
    release();
    expect((await pending).status).toBe(202);
    expect(JSON.parse(records.get(subjectKey!)!.body)).toEqual(tombstone);
  });

  it('withdraws a second installation that was live before the notice', async () => {
    const keys = await verifiers();
    const open = async (address: string) => {
      const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': address }, '', 'POST');
      const body = await session.json() as { session_id: string; nonce: string };
      nextApple = { sub: 'second-live', nonce: body.nonce };
      const response = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
        session_id: body.session_id, identity_token: await appleJwt({ sub: 'second-live', nonce: body.nonce }), authorization_code: `auth-code-${address}`,
        deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
        installation: { app_id: appId, public_key: publicKey, signature: await sign(body.nonce) },
      }), 'POST');
      expect(response.status).toBe(200);
      return await response.json() as { token: string };
    };
    const first = await open('203.0.113.81');
    const second = await open('203.0.113.82');
    expect((await protectedCall(second.token, 'GET', '/d/session')).status).toBe(200);
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'second-live', event_time: noticeSeconds() }, 'notice-second-live');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    const withdrawn = await protectedCall(second.token, 'GET', '/d/session');
    expect(withdrawn.status).toBe(401);
    expect(await withdrawn.json()).toEqual({ code: 'provider_revoked' });
    const installations = Object.values((accounts.dumps()[0]?.get('account') as { installations: Record<string, { provider_revoked: boolean }> }).installations);
    expect(installations).toHaveLength(2);
    expect(installations.every((installation) => installation.provider_revoked)).toBe(true);
    expect((await call('/d/session', { authorization: `Bearer ${first.token}` })).status).toBe(401);
  });

  it('refuses an unfenced tombstone at the reserved generation', async () => {
    failSubject = true;
    const first = await googleEnroll('reserved-crew@example.com', 'reserved-crew');
    expect(first.response.status).toBe(503);
    failSubject = false;
    const reserved = (accounts.dumps()[0]?.get('account') as { view: { generation: number } }).view.generation;
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    let pausedKey = '';
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    bucket.put = async (key, body, options) => {
      if (armed && key.includes('/subject/')) {
        armed = false;
        pausedKey = key;
        mark();
        await hold;
      }
      return originalPut(key, body, options);
    };
    const pending = googleEnroll('reserved-crew@example.com', 'reserved-crew');
    await entered;
    const tombstone = { account_id: null, generation: reserved, apple_deleted: false };
    records.set(pausedKey, { body: JSON.stringify(tombstone), etag: 'reserved' });
    release();
    const second = await pending;
    expect(second.response.status).toBe(503);
    expect(second.body).toBeNull();
    expect((accounts.dumps()[0]?.get('account') as { view: { installation_count: number } }).view.installation_count).toBe(0);
    expect(JSON.parse(records.get(pausedKey)!.body)).toEqual(tombstone);
  });

  it('rejects an assertion whose signed counter or purpose does not match the request', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const opened = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const { challenge_id } = await opened.json() as { challenge_id: string };
    const hash = await sha256Hex(token);
    const signed = await sign([challenge_id, hash, 'GET', '/d/session', await sha256Hex(''), '1', 'access'].join('\n'));
    const swapped = await call('/d/session', {
      authorization: `Bearer ${token}`,
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: signed, counter: 4, purpose: 'access' }),
    });
    expect(swapped.status).toBe(401);
    const reused = await sign([challenge_id, hash, 'POST', '/d/account/delete', await sha256Hex('{}'), '1', 'access'].join('\n'));
    const wrongPurpose = await call('/d/account/delete', {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: reused, counter: 1, purpose: 'access' }),
    }, '{}', 'POST');
    expect(wrongPurpose.status).toBe(401);
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
  });

  it('binds a Google code to the subject generation and rejects it after that generation changes', async () => {
    const enrolled = await googleEnroll('generation-crew@example.com', 'generation-crew');
    const issued = await googleCode('generation-crew@example.com', 'generation-crew');
    expect(issued.response.status).toBe(302);
    expect((await deleteAccount(enrolled.body!.token, enrolled.keys.primary)).response.status).toBe(202);
    const code = new URL(issued.response.headers.get('location') ?? '').searchParams.get('code');
    const keys = await verifiers();
    const stale = await call('/d/enroll', { 'content-type': 'application/json' }, JSON.stringify({
      code, verifier: issued.verifier, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(issued.challenge) },
    }), 'POST');
    expect(stale.status).toBe(401);
    const fresh = await googleEnroll('generation-crew@example.com', 'generation-crew');
    expect(fresh.response.status).toBe(200);
    expect(fresh.body!.profile.name).not.toBe(enrolled.body!.profile.name);
  });

  it('claims one deletion receipt, fences that account, and resumes the same job', async () => {
    const enrolled = await googleEnroll('delete-crew@example.com', 'delete-crew');
    const other = await googleEnroll('other-delete@example.com', 'other-delete');
    const first = await deleteAccount(enrolled.body!.token, enrolled.keys.primary);
    expect(first.response.status).toBe(202);
    expect(await first.response.json()).toEqual({ ok: true, status: 'retired' });
    const status = await call('/d/account/delete/status', { authorization: `Bearer ${first.receipt}`, 'x-opd-attempt': first.attempt });
    expect(status.status).toBe(200);
    const statusBody = await status.json() as { status: string; accepted_at: number };
    expect(statusBody).toEqual({ status: 'retired', accepted_at: expect.any(Number) });
    expect(JSON.stringify(statusBody)).not.toContain(enrolled.body!.profile.name);
    const again = await call('/d/account/delete/status', { authorization: `Bearer ${first.receipt}`, 'x-opd-attempt': first.attempt });
    expect(await again.json()).toMatchObject({ status: 'retired' });
    const opened = await call('/d/account/delete/challenge', { authorization: `Bearer ${other.body!.token}` }, '', 'POST');
    const { challenge_id } = await opened.json() as { challenge_id: string };
    const counter = (counters.get(other.body!.token) ?? 0) + 1;
    counters.set(other.body!.token, counter);
    const payload = JSON.stringify({ key: other.keys.primary, receipt: first.receipt, attempt_id: b64url(crypto.getRandomValues(new Uint8Array(16))) });
    const message = [challenge_id, await sha256Hex(other.body!.token), 'POST', '/d/account/delete', await sha256Hex(payload), String(counter), 'delete'].join('\n');
    const stolen = await call('/d/account/delete', {
      authorization: `Bearer ${other.body!.token}`,
      'content-type': 'application/json',
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(message), counter, purpose: 'delete' }),
    }, payload, 'POST');
    expect(stolen.status).toBe(409);
    expect((await protectedCall(other.body!.token, 'GET', '/d/session')).status).toBe(200);
    expect(accounts.dumps().filter((dump) => dump.get('deletion-binding'))).toHaveLength(1);
    const otherDeleted = accounts.dumps().some((dump) => {
      const view = dump.get('account') as { view?: { deleted?: boolean; profile?: { name: string } } } | undefined;
      return view?.view?.profile?.name === other.body!.profile.name && view.view.deleted === true;
    });
    expect(otherDeleted).toBe(false);
    const fenced = accounts.dumps().find((dump) => dump.get('deletion-binding'));
    const binding = fenced?.get('deletion-binding') as { receipt_hash: string; attempt_digest: string };
    const fencedAccount = fenced?.get('account') as { view: { account_id: string; generation: number; deletion_verifier: string } };
    const mismatch = await env.DEVICE_ACCOUNTS!.get(env.DEVICE_ACCOUNTS!.idFromName(`_fx:${fencedAccount.view.account_id}`)).fetch('https://account.internal/', {
      method: 'POST', body: JSON.stringify({
        op: 'retire', digest: fencedAccount.view.deletion_verifier, generation: fencedAccount.view.generation,
        receiptHash: 'f'.repeat(64), attemptDigest: binding.attempt_digest, deviceId: 'other-receipt',
      }),
    });
    expect(((await mismatch.json()) as { ok: boolean }).ok).toBe(false);
    expect((accounts.dumps().find((dump) => dump.get('deletion-binding'))?.get('deletion-binding') as { receipt_hash: string }).receipt_hash).toBe(binding.receipt_hash);
  });

  it('reconciles an uncommitted installation and does not leave it live', async () => {
    accounts.failCommit = true;
    const first = await googleEnroll('orphan-crew@example.com', 'orphan-crew');
    expect(first.response.status).toBe(503);
    const stored = accounts.dumps()[0]?.get('account') as { view: { account_id: string }; installations: Record<string, { device_id: string; committed?: boolean }> };
    const staged = Object.values(stored.installations).filter((installation) => installation.committed === false);
    expect(staged).toHaveLength(1);
    const denied = await env.DEVICE_ACCOUNTS!.get(env.DEVICE_ACCOUNTS!.idFromName(`_fx:${stored.view.account_id}`)).fetch('https://account.internal/', {
      method: 'POST', body: JSON.stringify({ op: 'emit-session', realm: 'fixture', deviceId: staged[0]!.device_id }),
    });
    expect(denied.status).toBe(401);
    expect(Object.values((accounts.dumps()[0]?.get('account') as typeof stored).installations).filter((installation) => installation.committed === false)).toHaveLength(1);
    const second = await googleEnroll('orphan-crew@example.com', 'orphan-crew');
    expect(second.response.status).toBe(200);
    const installations = Object.values((accounts.dumps()[0]?.get('account') as typeof stored).installations);
    expect(installations.filter((installation) => installation.committed === false)).toEqual([]);
    expect(installations.filter((installation) => installation.committed === true)).toHaveLength(1);
    expect((await protectedCall(second.body!.token, 'GET', '/d/session')).status).toBe(200);
  });

  it('drops an abandoned stage when a covered enrollment is rejected', async () => {
    accounts.failCommit = true;
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.70' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'abandon-cover', nonce: opened.nonce };
    const first = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'abandon-cover', nonce: opened.nonce }),
      authorization_code: 'auth-code-abandon', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    expect(first.status).toBe(503);
    const stored = accounts.dumps()[0]?.get('account') as { view: { installation_count: number }; installations: Record<string, { committed?: boolean }> };
    expect(Object.values(stored.installations).filter((installation) => installation.committed === false)).toHaveLength(1);
    const releases: Array<() => void> = [];
    let signal = () => {};
    const arrived = () => new Promise<void>((resolve) => { signal = resolve; });
    accounts.pauseCommit = () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve); });
      signal();
      return gate;
    };
    const next = arrived();
    const secondSession = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.71' }, '', 'POST');
    const secondBody = await secondSession.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'abandon-cover', nonce: secondBody.nonce };
    const pending = call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: secondBody.session_id, identity_token: await appleJwt({ sub: 'abandon-cover', nonce: secondBody.nonce }),
      authorization_code: 'auth-code-abandon-2', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(secondBody.nonce) },
    }), 'POST');
    await next;
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'abandon-cover', event_time: noticeSeconds(Date.now() + 5000) }, 'notice-abandon');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    releases[0]!();
    const rejected = await pending;
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'reauthorization' });
    const after = accounts.dumps()[0]?.get('account') as typeof stored;
    expect(Object.values(after.installations).filter((installation) => installation.committed === false)).toEqual([]);
    expect(after.view.installation_count).toBe(0);
  });

  it('refuses Apple enrollment when the client secret cannot be signed', async () => {
    env.APPLE_CLIENT_SECRET_JWK = undefined;
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.8' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    const keys = await verifiers();
    const response = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id,
      identity_token: await appleJwt({ sub: 'no-secret', nonce: opened.nonce }),
      authorization_code: 'auth-code-no-secret',
      deletion_verifier: keys.deletion_verifier,
      spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    expect(response.status).toBe(503);
    expect(appleRequest).toBe('');
    expect(fetches.filter((url) => url.includes('appleid.apple.com'))).toEqual([]);
    const sessionKey = [...records.keys()].find((key) => key.includes('/apple/'));
    expect(JSON.parse(records.get(sessionKey!)!.body).used).toBe(false);
    expect([...records.keys()].some((key) => key.includes('/exchange/'))).toBe(false);
    env.APPLE_CLIENT_SECRET_JWK = appleSecret;
    nextApple = { sub: 'no-secret', nonce: opened.nonce };
    const restored = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id,
      identity_token: await appleJwt({ sub: 'no-secret', nonce: opened.nonce }),
      authorization_code: 'auth-code-no-secret',
      deletion_verifier: keys.deletion_verifier,
      spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    expect(restored.status).toBe(200);
    const secret = new URLSearchParams(appleRequest).get('client_secret');
    expect(secret).toBeTruthy();
    const verified = await jwtVerify(secret!, appleSecretPair.publicKey, { issuer: 'fixture-team', audience: 'https://appleid.apple.com' });
    expect(verified.payload.sub).toBe(appId);
    const token = (await restored.json() as { token: string }).token;
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
  });

  it('applies an older Apple event only to installations issued by that time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T18:00:00Z'));
    const keys = await verifiers();
    const open = async (code: string) => {
      const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.60' }, '', 'POST');
      const body = await session.json() as { session_id: string; nonce: string };
      nextApple = { sub: 'ordered-subject', nonce: body.nonce };
      const response = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
        session_id: body.session_id, identity_token: await appleJwt({ sub: 'ordered-subject', nonce: body.nonce }),
        authorization_code: code, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
        installation: { app_id: appId, public_key: publicKey, signature: await sign(body.nonce) },
      }), 'POST');
      expect(response.status).toBe(200);
      return (await response.json() as { token: string }).token;
    };
    const older = await open('auth-code-order-old');
    vi.setSystemTime(new Date('2026-12-03T18:00:10Z'));
    const newer = await open('auth-code-order-new');
    const eventTime = Date.parse('2026-12-03T18:00:01Z');
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'ordered-subject', event_time: noticeSeconds(eventTime) }, 'notice-order-1');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    const oldSession = await protectedCall(older, 'GET', '/d/session');
    expect(oldSession.status).toBe(401);
    expect(await oldSession.json()).toEqual({ code: 'provider_revoked' });
    expect((await protectedCall(newer, 'GET', '/d/session')).status).toBe(200);
    vi.useRealTimers();
  });

  it('rejects deletion when the account gate refuses retirement', async () => {
    const enrolled = await googleEnroll('refuse-crew@example.com', 'refuse-crew');
    const namespace = env.DEVICE_ACCOUNTS as unknown as { get: (id: DurableObjectId) => { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } };
    const originalGet = namespace.get.bind(namespace);
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    namespace.get = (id) => {
      const stub = originalGet(id);
      return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const text = typeof init?.body === 'string' ? init.body : '';
        if (armed && text.includes('"op":"retire"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const pending = deleteAccount(enrolled.body!.token, enrolled.keys.primary);
    await entered;
    expect((await call('/d/installations/revoke', { authorization: `Bearer ${enrolled.body!.revoke_proof}` }, '', 'POST')).status).toBe(200);
    release();
    const deleted = await pending;
    expect(deleted.response.status).toBe(401);
    expect((accounts.dumps()[0]?.get('account') as { view: { deleted: boolean } }).view.deleted).toBe(false);
    const status = await call('/d/account/delete/status', { authorization: `Bearer ${deleted.receipt}`, 'x-opd-attempt': deleted.attempt });
    expect(await status.json()).toEqual({ status: 'claimed' });
  });

  it('rejects a deletion retry that changes the primary key and resumes after each interruption', async () => {
    const enrolled = await googleEnroll('resume-crew@example.com', 'resume-crew');
    const token = enrolled.body!.token;
    const opened = await call('/d/account/delete/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const { challenge_id } = await opened.json() as { challenge_id: string };
    const counter = 1;
    counters.set(token, counter);
    const receipt = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const attempt = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const wrong = JSON.stringify({ key: enrolled.keys.spare, receipt, attempt_id: attempt });
    const wrongMessage = [challenge_id, await sha256Hex(token), 'POST', '/d/account/delete', await sha256Hex(wrong), String(counter), 'delete'].join('\n');
    const rejected = await call('/d/account/delete', {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(wrongMessage), counter, purpose: 'delete' }),
    }, wrong, 'POST');
    expect(rejected.status).toBe(401);
    expect([...records.keys()].some((key) => key.includes('/job/'))).toBe(false);
    expect((accounts.dumps()[0]?.get('account') as { view: { deleted: boolean } }).view.deleted).toBe(false);

    const namespace = env.DEVICE_ACCOUNTS as unknown as { get: (id: DurableObjectId) => { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } };
    const originalGet = namespace.get.bind(namespace);
    let failRetire = true;
    namespace.get = (id) => {
      const stub = originalGet(id);
      return { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const text = typeof init?.body === 'string' ? init.body : '';
        if (failRetire && text.includes('"op":"retire"')) {
          failRetire = false;
          throw new Error('retire failed');
        }
        return stub.fetch(input, init);
      } };
    };
    const claimed = await deleteAccount(token, enrolled.keys.primary);
    expect(claimed.response.status).toBe(503);
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
    const early = await call('/d/account/delete/status', { authorization: `Bearer ${claimed.receipt}`, 'x-opd-attempt': claimed.attempt });
    expect(await early.json()).toEqual({ status: 'claimed' });
    const again = (counters.get(token) ?? 0) + 1;
    counters.set(token, again);
    const openedAgain = await call('/d/account/delete/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const { challenge_id: againId } = await openedAgain.json() as { challenge_id: string };
    const wrongKey = JSON.stringify({ key: enrolled.keys.spare, receipt: claimed.receipt, attempt_id: claimed.attempt });
    const wrongKeyMessage = [againId, await sha256Hex(token), 'POST', '/d/account/delete', await sha256Hex(wrongKey), String(again), 'delete'].join('\n');
    const wrongKeyResponse = await call('/d/account/delete', {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'x-opd-assertion': JSON.stringify({ challenge_id: againId, signature: await sign(wrongKeyMessage), counter: again, purpose: 'delete' }),
    }, wrongKey, 'POST');
    expect(wrongKeyResponse.status).toBe(401);
    const wrongAttempt = await call('/d/account/delete/resume', { authorization: `Bearer ${claimed.receipt}`, 'x-opd-attempt': `${claimed.attempt}x` }, '', 'POST');
    expect(wrongAttempt.status).toBe(401);
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
    expect((accounts.dumps()[0]?.get('account') as { view: { deleted: boolean } }).view.deleted).toBe(false);
    expect(accounts.dumps().filter((dump) => dump.get('deletion-binding'))).toHaveLength(0);
    const resume = async () => call('/d/account/delete/resume', { authorization: `Bearer ${claimed.receipt}`, 'x-opd-attempt': claimed.attempt }, '', 'POST');
    const afterClaim = await resume();
    expect(afterClaim.status).toBe(202);
    expect(await afterClaim.json()).toEqual({ ok: true, status: 'retired' });
    expect((await call('/d/session', { authorization: `Bearer ${token}` })).status).toBe(410);
    expect(accounts.dumps().filter((dump) => dump.get('deletion-binding'))).toHaveLength(1);
  });

  it('resumes a deletion after the fence and after subject settlement', async () => {
    const fenced = await googleEnroll('fence-crew@example.com', 'fence-crew');
    subjectFails = 1;
    const paused = await deleteAccount(fenced.body!.token, fenced.keys.primary);
    expect(paused.response.status).toBe(503);
    expect((accounts.dumps()[0]?.get('account') as { view: { deleted: boolean } }).view.deleted).toBe(true);
    const subjectKey = [...records.keys()].find((key) => key.includes('/subject/'));
    expect(JSON.parse(records.get(subjectKey!)!.body).account_id).toBeTruthy();
    const fencedStatus = await call('/d/account/delete/status', { authorization: `Bearer ${paused.receipt}`, 'x-opd-attempt': paused.attempt });
    expect(await fencedStatus.json()).toEqual({ status: 'retired', accepted_at: expect.any(Number) });
    const resumed = await call('/d/account/delete/resume', { authorization: `Bearer ${paused.receipt}`, 'x-opd-attempt': paused.attempt }, '', 'POST');
    expect(resumed.status).toBe(202);
    expect(JSON.parse(records.get(subjectKey!)!.body).account_id).toBeNull();

    const settled = await googleEnroll('settled-crew@example.com', 'settled-crew');
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    let failRetired = true;
    bucket.put = async (key, body, options) => {
      if (failRetired && key.includes('/job/') && body.includes('"retired"')) {
        failRetired = false;
        throw new Error('status refused');
      }
      return originalPut(key, body, options);
    };
    const late = await deleteAccount(settled.body!.token, settled.keys.primary);
    expect(late.response.status).toBe(503);
    const retired = accounts.dumps().map((dump) => dump.get('account') as { view: { deleted: boolean } }).find((state) => state.view.deleted);
    expect(retired?.view.deleted).toBe(true);
    const finished = await call('/d/account/delete/resume', { authorization: `Bearer ${late.receipt}`, 'x-opd-attempt': late.attempt }, '', 'POST');
    expect(finished.status).toBe(202);
    expect(await finished.json()).toEqual({ ok: true, status: 'retired' });
  });

  it('counts a delete challenge against the same hourly limit', async () => {
    const enrolled = await googleEnroll('limit-crew@example.com', 'limit-crew');
    const token = enrolled.body!.token;
    for (let i = 0; i < 29; i += 1) expect((await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST')).status).toBe(200);
    expect((await call('/d/account/delete/challenge', { authorization: `Bearer ${token}` }, '', 'POST')).status).toBe(200);
    expect((await call('/d/account/delete/challenge', { authorization: `Bearer ${token}` }, '', 'POST')).status).toBe(429);
  });

  it('keeps a covered in-flight Apple enrollment from going live', async () => {
    const releases: Array<() => void> = [];
    let signal = () => {};
    const arrived = () => new Promise<void>((resolve) => { signal = resolve; });
    accounts.pauseCommit = () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve); });
      signal();
      return gate;
    };
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.61' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'inflight-subject', nonce: opened.nonce };
    const pending = call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'inflight-subject', nonce: opened.nonce }),
      authorization_code: 'auth-code-inflight', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    await arrived();
    const before = accounts.dumps()[0]?.get('account') as { view: { installation_count: number; credential_issued_at: number; deletion_verifier: string; spare_verifier: string } };
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'inflight-subject', event_time: noticeSeconds(Date.now() + 5000) }, 'notice-inflight');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    releases[0]!();
    const enrolled = await pending;
    expect(enrolled.status).toBe(401);
    expect(await enrolled.json()).toEqual({ error: 'reauthorization' });
    const after = accounts.dumps()[0]?.get('account') as typeof before & { installations: Record<string, unknown> };
    expect(after.view.installation_count).toBe(before.view.installation_count);
    expect(after.view.credential_issued_at).toBe(before.view.credential_issued_at);
    expect(after.view.deletion_verifier).toBe(before.view.deletion_verifier);
    expect(after.view.spare_verifier).toBe(before.view.spare_verifier);
    expect(after.installations).toEqual({});
  });

  it('covers a same-second authorization and an enrollment that starts after an unbound notice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T18:00:01.200Z'));
    const keys = await verifiers();
    const open = async (code: string) => {
      const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.63' }, '', 'POST');
      const body = await session.json() as { session_id: string; nonce: string };
      nextApple = { sub: 'second-window', nonce: body.nonce };
      const response = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
        session_id: body.session_id, identity_token: await appleJwt({ sub: 'second-window', nonce: body.nonce }),
        authorization_code: code, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
        installation: { app_id: appId, public_key: publicKey, signature: await sign(body.nonce) },
      }), 'POST');
      return response;
    };
    const live = await open('auth-code-same-second');
    expect(live.status).toBe(200);
    const token = (await live.json() as { token: string }).token;
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'second-window', event_time: noticeSeconds(Date.parse('2026-12-03T18:00:00.000Z')) }, 'notice-same-second');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    const withdrawn = await protectedCall(token, 'GET', '/d/session');
    expect(withdrawn.status).toBe(401);
    expect(await withdrawn.json()).toEqual({ code: 'provider_revoked' });

    vi.setSystemTime(new Date('2026-12-03T19:00:00.000Z'));
    const unbound = await appleNotice({ type: 'consent-revoked', sub: 'unbound-window', event_time: noticeSeconds(Date.parse('2026-12-03T19:00:00.000Z')) }, 'notice-unbound');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, unbound, 'POST')).status).toBe(200);
    const accountsBefore = accounts.dumps().length;
    const covered = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.64' }, '', 'POST');
    const coveredBody = await covered.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'unbound-window', nonce: coveredBody.nonce };
    const rejected = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: coveredBody.session_id, identity_token: await appleJwt({ sub: 'unbound-window', nonce: coveredBody.nonce }),
      authorization_code: 'auth-code-unbound-covered', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(coveredBody.nonce) },
    }), 'POST');
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'reauthorization' });
    expect(accounts.dumps()).toHaveLength(accountsBefore);
    const unboundRow = [...records.entries()].find(([, row]) => {
      const parsed = JSON.parse(row.body) as { consent_cutoff?: number; account_id?: string | null };
      return typeof parsed.consent_cutoff === 'number' && parsed.account_id === null;
    });
    expect(unboundRow).toBeTruthy();
    vi.setSystemTime(new Date('2026-12-03T19:00:10.000Z'));
    const later = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.65' }, '', 'POST');
    const laterBody = await later.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'unbound-window', nonce: laterBody.nonce };
    const restored = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: laterBody.session_id, identity_token: await appleJwt({ sub: 'unbound-window', nonce: laterBody.nonce }),
      authorization_code: 'auth-code-unbound-later', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(laterBody.nonce) },
    }), 'POST');
    expect(restored.status).toBe(200);
    const restoredToken = (await restored.json() as { token: string }).token;
    expect((await protectedCall(restoredToken, 'GET', '/d/session')).status).toBe(200);
    vi.useRealTimers();
  });

  it('rejects an older Apple nonce after the newer credential commits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T16:00:00.000Z'));
    const olderKeys = await verifiers();
    const olderSession = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.80' }, '', 'POST');
    const olderBody = await olderSession.json() as { session_id: string; nonce: string };
    vi.setSystemTime(new Date('2026-12-03T16:00:10.000Z'));
    const newerKeys = await verifiers();
    const newerSession = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.81' }, '', 'POST');
    const newerBody = await newerSession.json() as { session_id: string; nonce: string };
    const releases: Array<() => void> = [];
    let signal = () => {};
    const arrived = () => new Promise<void>((resolve) => { signal = resolve; });
    accounts.pauseCommit = () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve); });
      signal();
      return gate;
    };
    const enroll = async (body: { session_id: string; nonce: string }, keys: { deletion_verifier: string; spare_verifier: string }, code: string) => {
      nextApple = { sub: 'nonce-race', nonce: body.nonce };
      return call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
        session_id: body.session_id, identity_token: await appleJwt({ sub: 'nonce-race', nonce: body.nonce }),
        authorization_code: code, deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
        installation: { app_id: appId, public_key: publicKey, signature: await sign(body.nonce) },
      }), 'POST');
    };
    let next = arrived();
    const newerPending = enroll(newerBody, newerKeys, 'auth-code-newer-nonce');
    await next;
    next = arrived();
    const olderPending = enroll(olderBody, olderKeys, 'auth-code-older-nonce');
    await next;
    expect(releases).toHaveLength(2);
    releases[0]!();
    const newer = await newerPending;
    expect(newer.status).toBe(200);
    const committed = accounts.dumps()[0]?.get('account') as { view: { installation_count: number; credential_issued_at: number; deletion_verifier: string; spare_verifier: string } };
    releases[1]!();
    const older = await olderPending;
    expect(older.status).toBe(401);
    const after = accounts.dumps()[0]?.get('account') as typeof committed;
    expect(after.view.installation_count).toBe(1);
    expect(after.view.credential_issued_at).toBe(committed.view.credential_issued_at);
    expect(after.view.deletion_verifier).toBe(newerKeys.deletion_verifier);
    expect(after.view.spare_verifier).toBe(newerKeys.spare_verifier);
    vi.useRealTimers();
  });

  it('keeps the subject unbound when withdrawal lands during the first binding', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T17:00:00.000Z'));
    const keys = await verifiers();
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    bucket.put = async (key, body, options) => {
      const linking = key.includes('/subject/') && (JSON.parse(body) as { account_id?: string | null }).account_id;
      if (armed && linking) {
        armed = false;
        mark();
        await hold;
      }
      return originalPut(key, body, options);
    };
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.82' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'bind-window', nonce: opened.nonce };
    const pending = call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'bind-window', nonce: opened.nonce }),
      authorization_code: 'auth-code-bind-window', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(opened.nonce) },
    }), 'POST');
    await entered;
    const provisional = accounts.dumps()[0]?.get('account') as { view: { account_id: string; installation_count: number; deletion_verifier: string } };
    expect(provisional.view.deletion_verifier).toBe('');
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'bind-window', event_time: noticeSeconds(Date.parse('2026-12-03T17:00:05.000Z')) }, 'notice-bind-window');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    release();
    const rejected = await pending;
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'reauthorization' });
    const subjectKey = [...records.keys()].find((key) => key.includes('/subject/') && (JSON.parse(records.get(key)!.body) as { consent_cutoff?: number }).consent_cutoff);
    expect((JSON.parse(records.get(subjectKey!)!.body) as { account_id: string | null }).account_id).toBeNull();
    expect((accounts.dumps()[0]?.get('account') as typeof provisional).view.installation_count).toBe(0);
    expect((accounts.dumps()[0]?.get('account') as typeof provisional).view.deletion_verifier).toBe('');
    vi.setSystemTime(new Date('2026-12-03T17:00:20.000Z'));
    const freshKeys = await verifiers();
    const again = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.83' }, '', 'POST');
    const againBody = await again.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'bind-window', nonce: againBody.nonce };
    const restored = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: againBody.session_id, identity_token: await appleJwt({ sub: 'bind-window', nonce: againBody.nonce }),
      authorization_code: 'auth-code-bind-later', deletion_verifier: freshKeys.deletion_verifier, spare_verifier: freshKeys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(againBody.nonce) },
    }), 'POST');
    expect(restored.status).toBe(200);
    const restoredAccount = accounts.dumps().map((dump) => dump.get('account') as { view: { account_id: string; installation_count: number; deletion_verifier: string; spare_verifier: string } }).find((state) => state.view.account_id === provisional.view.account_id);
    expect(restoredAccount?.view.installation_count).toBe(1);
    expect(restoredAccount?.view.deletion_verifier).toBe(freshKeys.deletion_verifier);
    expect(restoredAccount?.view.spare_verifier).toBe(freshKeys.spare_verifier);
    vi.useRealTimers();
  });

  it('rejects an empty deletion digest on a provider-retired provisional account', async () => {
    accounts.failCommit = true;
    const enrolled = await googleEnroll('empty-digest@example.com', 'empty-digest');
    expect(enrolled.response.status).toBe(503);
    const stored = accounts.dumps()[0]?.get('account') as { view: { account_id: string; generation: number; deleted: boolean; deletion_verifier: string } };
    expect(stored.view.deletion_verifier).toBe('');
    const stub = env.DEVICE_ACCOUNTS!.get(env.DEVICE_ACCOUNTS!.idFromName(`_fx:${stored.view.account_id}`));
    const providerRetired = await stub.fetch('https://account.internal/', {
      method: 'POST', body: JSON.stringify({ op: 'provider-delete', appleDeleted: true }),
    });
    expect(((await providerRetired.json()) as { ok: boolean }).ok).toBe(true);
    const receiptHash = 'ab'.repeat(32);
    const attemptDigest = 'cd'.repeat(32);
    const retire = (digest?: string) => stub.fetch('https://account.internal/', {
      method: 'POST', body: JSON.stringify({
        op: 'retire', ...(digest === undefined ? {} : { digest }), generation: stored.view.generation, deviceId: 'missing', receiptHash, attemptDigest,
      }),
    });
    expect(((await (await retire()).json()) as { ok: boolean }).ok).toBe(false);
    expect(accounts.dumps()[0]?.get('deletion-binding')).toBeUndefined();
    expect(((await (await retire('')).json()) as { ok: boolean }).ok).toBe(false);
    expect(accounts.dumps()[0]?.get('deletion-binding')).toBeUndefined();
  });

  it('accepts an earlier Google redemption after a later one commits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T18:00:00.000Z'));
    const created = await googleEnroll('race-google@example.com', 'race-google');
    expect(created.response.status).toBe(200);
    const releases: Array<() => void> = [];
    let signal = () => {};
    const arrived = () => new Promise<void>((resolve) => { signal = resolve; });
    accounts.pauseCommit = () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve); });
      signal();
      return gate;
    };
    vi.setSystemTime(new Date('2026-12-03T18:00:10.000Z'));
    let next = arrived();
    const earlierPending = googleEnroll('race-google@example.com', 'race-google');
    await next;
    vi.setSystemTime(new Date('2026-12-03T18:00:20.000Z'));
    next = arrived();
    const laterPending = googleEnroll('race-google@example.com', 'race-google');
    await next;
    expect(releases).toHaveLength(2);
    releases[1]!();
    const later = await laterPending;
    releases[0]!();
    const earlier = await earlierPending;
    expect(later.response.status).toBe(200);
    expect(earlier.response.status).toBe(200);
    expect((accounts.dumps()[0]?.get('account') as { view: { installation_count: number } }).view.installation_count).toBe(3);
    vi.useRealTimers();
  });

  it('keeps the subject unbound when withdrawal lands during a resumed binding', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T17:30:00.000Z'));
    failSubject = true;
    const keys = await verifiers();
    const opened = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.90' }, '', 'POST');
    const firstBody = await opened.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'resume-window', nonce: firstBody.nonce };
    const first = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: firstBody.session_id, identity_token: await appleJwt({ sub: 'resume-window', nonce: firstBody.nonce }),
      authorization_code: 'auth-code-resume-first', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(firstBody.nonce) },
    }), 'POST');
    expect(first.status).toBe(503);
    failSubject = false;
    const provisional = accounts.dumps()[0]?.get('account') as { view: { account_id: string; installation_count: number; deletion_verifier: string } };
    expect(provisional.view.deletion_verifier).toBe('');
    const bucket = env.CALIB as unknown as { put: (key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) => Promise<unknown> };
    const originalPut = bucket.put.bind(bucket);
    let release = () => {};
    let mark = () => {};
    const entered = new Promise<void>((resolve) => { mark = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let armed = true;
    bucket.put = async (key, body, options) => {
      const linking = key.includes('/subject/') && (JSON.parse(body) as { account_id?: string | null }).account_id;
      if (armed && linking) {
        armed = false;
        mark();
        await hold;
      }
      return originalPut(key, body, options);
    };
    const again = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.91' }, '', 'POST');
    const againBody = await again.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'resume-window', nonce: againBody.nonce };
    const pending = call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: againBody.session_id, identity_token: await appleJwt({ sub: 'resume-window', nonce: againBody.nonce }),
      authorization_code: 'auth-code-resume-second', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
      installation: { app_id: appId, public_key: publicKey, signature: await sign(againBody.nonce) },
    }), 'POST');
    await entered;
    const notice = await appleNotice({ type: 'consent-revoked', sub: 'resume-window', event_time: noticeSeconds(Date.parse('2026-12-03T17:30:05.000Z')) }, 'notice-resume-window');
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'application/json' }, notice, 'POST')).status).toBe(200);
    release();
    const rejected = await pending;
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: 'reauthorization' });
    const subjectKey = [...records.keys()].find((key) => key.includes('/subject/') && (JSON.parse(records.get(key)!.body) as { consent_cutoff?: number }).consent_cutoff);
    expect((JSON.parse(records.get(subjectKey!)!.body) as { account_id: string | null }).account_id).toBeNull();
    expect((accounts.dumps()[0]?.get('account') as typeof provisional).view.installation_count).toBe(0);
    expect((accounts.dumps()[0]?.get('account') as typeof provisional).view.deletion_verifier).toBe('');
    vi.useRealTimers();
  });

  it('rejects reuse of a consumed delete challenge with a fresh signed counter', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const authorization = `Bearer ${token}`;
    const path = '/d/account/delete';
    const challenge = async () => {
      const opened = await call(`${path}/challenge`, { authorization }, '', 'POST');
      expect(opened.status).toBe(200);
      return (await opened.json() as { challenge_id: string }).challenge_id;
    };
    const submit = async (challenge_id: string, counter: number, body: string) => {
      const message = [challenge_id, await sha256Hex(token), 'POST', path, await sha256Hex(body), String(counter), 'delete'].join('\n');
      return call(path, {
        authorization, 'content-type': 'application/json',
        'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(message), counter, purpose: 'delete' }),
      }, body, 'POST');
    };

    const used = await challenge();
    const malformed = await submit(used, 1, '{}');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: 'malformed' });

    const valid = JSON.stringify({
      key: enrolled.keys.primary,
      receipt: b64url(crypto.getRandomValues(new Uint8Array(32))),
      attempt_id: b64url(crypto.getRandomValues(new Uint8Array(16))),
    });
    const replay = await submit(used, 2, valid);
    expect(replay.status).toBe(401);
    expect(await replay.text()).toBe('');
    expect([...records.keys()].some((key) => key.includes('/job/'))).toBe(false);

    const fresh = await challenge();
    expect(fresh === used).toBe(false);
    const accepted = await submit(fresh, 2, valid);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ ok: true, status: 'retired' });
  });
});
