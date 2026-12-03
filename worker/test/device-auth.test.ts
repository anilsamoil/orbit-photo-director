import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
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
let heads: string[];

beforeAll(async () => {
  accessKeys = await generateKeyPair('RS256');
  appleKeys = await generateKeyPair('RS256');
  accessJwks = JSON.stringify({ keys: [{ ...await exportJWK(accessKeys.publicKey), kid: 'access-key' }] });
  appleJwks = JSON.stringify({ keys: [{ ...await exportJWK(appleKeys.publicKey), kid: 'apple-key' }] });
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
  heads = [];
  seq = 0;
  counters = new Map();
  nextApple = null;
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args); });
  const bucket = {
    async head(key: string) {
      heads.push(key);
      const row = records.get(key);
      if (!row) return null;
      return { etag: row.etag, size: row.body.length, uploaded: new Date('2026-12-01T00:00:00Z'), httpMetadata: { contentType: 'application/json' } };
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      gets.push(key);
      const row = records.get(key);
      if (!row) return null;
      const body = options?.range ? row.body.slice(options.range.offset, options.range.offset + options.range.length) : row.body;
      return {
        etag: row.etag,
        size: body.length,
        text: async () => body,
        json: async () => JSON.parse(body),
        body,
        httpMetadata: { contentType: 'application/json' },
      };
    },
    async put(key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const current = records.get(key);
      const cond = options?.onlyIf;
      if (cond?.etagMatches && current?.etag !== cond.etagMatches) return null;
      if (cond?.etagDoesNotMatch === '*' && current) return null;
      records.set(key, { body, etag: String(++seq) });
      puts.push(body);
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
  } as unknown as Env;
  accounts = new AccountDirectory(env);
  env.DEVICE_ACCOUNTS = accounts.namespace();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${issuer}/cdn-cgi/access/certs`) return new Response(accessJwks, { headers: { 'content-type': 'application/json' } });
    if (url === 'https://appleid.apple.com/auth/keys') return new Response(appleJwks, { headers: { 'content-type': 'application/json' } });
    if (url === 'https://appleid.apple.com/auth/token') {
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

async function protectedCall(token: string, method: string, path: string, body?: string, extra: Record<string, string> = {}) {
  const payload = body ?? '';
  const challenge = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
  expect(challenge.status).toBe(200);
  const { challenge_id } = await challenge.json() as { challenge_id: string };
  const counter = (counters.get(token) ?? 0) + 1;
  counters.set(token, counter);
  const message = [challenge_id, await sha256Hex(token), method, path, await sha256Hex(payload)].join('\n');
  const signature = await sign(message);
  return call(path, {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-opd-assertion': JSON.stringify({ challenge_id, signature, counter }),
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

  it('projects the account manifest and refuses an ungranted artifact without reading it', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const own = enrolled.body!.profile.name;
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string }> };
    const grant = await call('/api/owner/grants', { 'cf-access-jwt-assertion': ownerJwt, 'content-type': 'application/json', origin }, JSON.stringify({
      account_id: listed.devices[0]!.account_id, profile: { name: 'shared', displayName: 'Shared' },
    }), 'POST');
    expect(grant.status).toBe(200);
    records.set('manifest.json', { body: JSON.stringify(manifest(own)), etag: 'manifest' });
    for (const key of ['v/2026-12-03T00/passes.json', `v/2026-12-03T00/profiles/${own}/passes.json`, 'v/2026-12-03T00/profiles/shared/passes.json', 'v/2026-12-03T00/profiles/other/passes.json']) {
      records.set(key, { body: `body:${key}`, etag: key });
    }
    const projected = await (await protectedCall(token, 'GET', '/d/manifest.json')).json() as { artifacts: { profiles: Record<string, unknown>; passes: { path: string } } };
    expect(Object.keys(projected.artifacts.profiles).sort()).toEqual([own, 'shared'].sort());
    expect(projected.artifacts.profiles.other).toBeUndefined();
    expect(projected.artifacts.passes.path).toBe('v/2026-12-03T00/passes.json');
    const shared = await protectedCall(token, 'GET', '/d/v/2026-12-03T00/profiles/shared/passes.json');
    expect(shared.status).toBe(200);
    expect(await shared.text()).toContain('shared');
    gets.length = 0;
    const other = await protectedCall(token, 'GET', '/d/v/2026-12-03T00/profiles/other/passes.json', undefined, { 'if-none-match': '"old"' });
    expect(other.status).toBe(404);
    expect(other.status).not.toBe(304);
    expect(gets.some((key) => key.includes('other'))).toBe(false);
    const removed = await call('/api/owner/grants', { 'cf-access-jwt-assertion': ownerJwt, 'content-type': 'application/json', origin }, JSON.stringify({
      account_id: listed.devices[0]!.account_id, profile: { name: 'shared', displayName: 'Shared' },
    }), 'DELETE');
    expect(removed.status).toBe(200);
    gets.length = 0;
    const after = await protectedCall(token, 'GET', '/d/v/2026-12-03T00/profiles/shared/passes.json');
    expect(after.status).toBe(404);
    expect(gets.some((key) => key.includes('shared'))).toBe(false);
  });

  it('enforces target and log quotas and does not store a rejected log body', async () => {
    const enrolled = await googleEnroll();
    const token = enrolled.body!.token;
    const name = enrolled.body!.profile.name;
    const one = await protectedCall(token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [{ id: 'personal:test', name: 'Tuvalu', lat: -8.5, lon: 179.2 }], revision: 0 }));
    expect(one.status).toBe(200);
    const read = await protectedCall(token, 'GET', `/d/profiles/${name}/targets`);
    expect(await read.json()).toEqual({ targets: [{ id: 'personal:test', name: 'Tuvalu', lat: -8.5, lon: 179.2 }], revision: 1 });
    const tooMany = Array.from({ length: 201 }, (_, index) => ({ id: `personal:${index}`, name: 'Place', lat: 1, lon: 2 }));
    expect((await protectedCall(token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: tooMany, revision: 1 }))).status).toBe(429);
    expect((await protectedCall(token, 'GET', '/d/profiles/other/targets')).status).toBe(404);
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

  it('writes a granted target on the profile owner and refuses it if the installation is withdrawn before commit', async () => {
    const owner = await googleEnroll('owner-crew@example.com', 'owner-crew');
    const grantee = await googleEnroll('grant-crew@example.com', 'grant-crew');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const ownerAccount = listed.devices.find((device) => device.profile === owner.body!.profile.name);
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name);
    expect(ownerAccount && granteeAccount).toBeTruthy();
    const headers = { 'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json' };
    expect((await call('/api/owner/grants', headers, JSON.stringify({
      account_id: granteeAccount!.account_id, profile: { name: owner.body!.profile.name, displayName: 'Owner' },
    }), 'POST')).status).toBe(200);
    const profile = owner.body!.profile.name;
    const shared = { id: 'personal:shared', name: 'Shared', lat: 1, lon: 2 };
    expect((await protectedCall(grantee.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [shared], revision: 0 }))).status).toBe(200);
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [shared], revision: 1 });
    expect(await (await protectedCall(grantee.body!.token, 'GET', `/d/profiles/${grantee.body!.profile.name}/targets`)).json()).toEqual({ targets: [], revision: 0 });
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
    const pending = protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [{ id: 'personal:raced', name: 'Raced', lat: 0, lon: 0 }], revision: 1 }));
    await entered;
    const devices = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ device_id: string; profile: string }> };
    const ownerDevice = devices.devices.find((device) => device.profile === profile)!;
    expect((await call(`/api/owner/devices/${ownerDevice.device_id}/revoke`, {
      'cf-access-jwt-assertion': ownerJwt, origin,
    }, '{}', 'POST')).status).toBe(200);
    release();
    expect((await pending).status).toBe(401);
    expect(await (await protectedCall(grantee.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [shared], revision: 1 });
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
    const message = [challenge_id, await sha256Hex(token), 'GET', path, await sha256Hex('')].join('\n');
    const bad = await call(path, {
      authorization: `Bearer ${token}`,
      'x-opd-assertion': JSON.stringify({ challenge_id, signature: await sign(message, other), counter: 1 }),
    });
    expect(bad.status).toBe(401);
    const ok = await protectedCall(token, 'GET', path);
    expect(ok.status).toBe(200);
    const challenge2 = await call('/d/challenge', { authorization: `Bearer ${token}` }, '', 'POST');
    const id2 = (await challenge2.json() as { challenge_id: string }).challenge_id;
    const signed = await sign([id2, await sha256Hex(token), 'GET', path, await sha256Hex('')].join('\n'));
    const header = JSON.stringify({ challenge_id: id2, signature: signed, counter: 2 });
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
    const spare = await protectedCall(token, 'POST', '/d/account/delete', JSON.stringify({ key: enrolled.keys.spare }));
    expect(spare.status).toBe(401);
    expect((await protectedCall(token, 'GET', '/d/session')).status).toBe(200);
    const deleted = await protectedCall(token, 'POST', '/d/account/delete', JSON.stringify({ key: enrolled.keys.primary }));
    expect(deleted.status).toBe(202);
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
    const denied = await pending;
    expect(denied.status).toBe(404);
    expect(denied.headers.get('etag')).toBeNull();
    expect(denied.headers.get('content-type')).toBeNull();
    expect(await denied.text()).not.toContain('HEADERSECRET');
  });

  it('stops later artifact chunks after grant removal and after deletion', async () => {
    const owner = await googleEnroll('chunk-owner@example.com', 'chunk-owner');
    const grantee = await googleEnroll('chunk-grantee@example.com', 'chunk-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name)!;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: owner.body!.profile.name, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [owner.body!.profile.name]: { passes: { path, sha256: 'aa', bytes: 18 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: `${'A'.repeat(RELEASE_CHUNK_BYTES)}TAILSECRET`, etag: 'artifact' });
    const url = `/d/v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    const granted = await protectedCall(grantee.body!.token, 'GET', url);
    const reader = granted.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('A'.repeat(RELEASE_CHUNK_BYTES));
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: owner.body!.profile.name, displayName: 'Owner' } }), 'DELETE')).status).toBe(200);
    await expect(reader.read()).rejects.toThrow('authorization_closed');
    const own = await protectedCall(owner.body!.token, 'GET', url);
    const ownReader = own.body!.getReader();
    expect(new TextDecoder().decode((await ownReader.read()).value)).toBe('A'.repeat(RELEASE_CHUNK_BYTES));
    expect((await protectedCall(owner.body!.token, 'POST', '/d/account/delete', JSON.stringify({ key: owner.keys.primary }))).status).toBe(202);
    await expect(ownReader.read()).rejects.toThrow('authorization_closed');
  });

  it('stops a grantee read once the profile retirement is accepted', async () => {
    const owner = await googleEnroll('retire-owner@example.com', 'retire-owner');
    const grantee = await googleEnroll('retire-grantee@example.com', 'retire-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const ownerAccount = listed.devices.find((device) => device.profile === owner.body!.profile.name)!;
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name)!;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: owner.body!.profile.name, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${owner.body!.profile.name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [owner.body!.profile.name]: { passes: { path, sha256: 'aa', bytes: 14 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'RETIRED-BYTES', etag: 'artifact' });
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
        if (armed && text.includes('"commit-retire"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const deleting = protectedCall(owner.body!.token, 'POST', '/d/account/delete', JSON.stringify({ key: owner.keys.primary }));
    await entered;
    const read = await protectedCall(grantee.body!.token, 'GET', `/d/v/${version}/profiles/${owner.body!.profile.name}/passes.json`);
    expect(read.status).toBe(404);
    expect(await read.text()).not.toContain('RETIRED-BYTES');
    release();
    expect((await deleting).status).toBe(202);
    void ownerAccount;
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
    expect((await protectedCall(first.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [{ id: 'personal:kept', name: 'Kept', lat: 0, lon: 0 }], revision: 0 }))).status).toBe(200);
    const notice = await appleJwt({ sub: 'consent-subject', jti: 'notice-consent-1', event: 'consent-revoked' });
    const applied = await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, notice, 'POST');
    expect(applied.status).toBe(200);
    const replay = await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, notice, 'POST');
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
    const replacement = await open('consent-subject');
    const targets = await protectedCall(replacement.token, 'GET', `/d/profiles/${name}/targets`);
    expect(await targets.json()).toEqual({ targets: [{ id: 'personal:kept', name: 'Kept', lat: 0, lon: 0 }], revision: 1 });
    const bad = await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, `${notice}x`, 'POST');
    expect(bad.status).toBe(401);
    const deleted = await open('delete-subject');
    const deletion = await appleJwt({ sub: 'delete-subject', jti: 'notice-deleted-1', event: 'account-deleted' });
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, deletion, 'POST')).status).toBe(200);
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

  it('resolves a flat generator artifact from the manifest entry', async () => {
    const owner = await googleEnroll('flat-owner@example.com', 'flat-owner');
    const grantee = await googleEnroll('flat-grantee@example.com', 'flat-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name)!;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: owner.body!.profile.name, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const version = '2026-12-03T00';
    const name = owner.body!.profile.name;
    const path = `v/${version}/passes_${name}.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 12 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'FLAT-PROFILE', etag: 'flat' });
    const open = await protectedCall(grantee.body!.token, 'GET', `/d/${path}`);
    expect(open.status).toBe(200);
    expect(await open.text()).toBe('FLAT-PROFILE');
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
        if (armed && text.includes('"commit-retire"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const deleting = protectedCall(owner.body!.token, 'POST', '/d/account/delete', JSON.stringify({ key: owner.keys.primary }));
    await entered;
    const denied = await protectedCall(grantee.body!.token, 'GET', `/d/${path}`);
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain('FLAT-PROFILE');
    release();
    expect((await deleting).status).toBe(202);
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
    const notice = await appleJwt({ sub: 'withdraw-subject', jti: 'notice-race-1', event: 'consent-revoked' });
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, notice, 'POST')).status).toBe(200);
    release();
    const sessionRead = await pending;
    expect(sessionRead.status).toBe(401);
    expect(await sessionRead.json()).toEqual({ code: 'provider_revoked' });
    const deleted = await protectedCall(body.token, 'POST', '/d/account/delete', JSON.stringify({ key: keys.primary }));
    expect(deleted.status).toBe(401);
  });

  it('keeps a concurrent target edit when an older revision is rejected', async () => {
    const owner = await googleEnroll('rev-owner@example.com', 'rev-owner');
    const grantee = await googleEnroll('rev-grantee@example.com', 'rev-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name)!;
    const profile = owner.body!.profile.name;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: profile, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const original = { id: 'personal:original', name: 'Original', lat: 1, lon: 2 };
    const fresh = { id: 'personal:fresh', name: 'Fresh', lat: 3, lon: 4 };
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [original], revision: 0 }))).status).toBe(200);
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
    const stale = protectedCall(grantee.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [original], revision: 0 }));
    await entered;
    expect((await protectedCall(owner.body!.token, 'PUT', `/d/profiles/${profile}/targets`, JSON.stringify({ targets: [fresh], revision: 1 }))).status).toBe(200);
    release();
    expect((await stale).status).toBe(409);
    expect(await (await protectedCall(owner.body!.token, 'GET', `/d/profiles/${profile}/targets`)).json()).toEqual({ targets: [fresh], revision: 2 });
  });

  it('keeps fixture and production installation indexes apart', async () => {
    await googleEnroll('realm-crew@example.com', 'realm-crew');
    expect([...records.keys()]).toContain('_fx/index/installations');
    expect([...records.keys()].some((key) => key.includes('${prefix'))).toBe(false);
    const owner = await web('/api/owner/devices', { 'cf-access-jwt-assertion': await accessJwt(mapAudience, 'alice@example.com', 'alice') });
    expect(await owner.json()).toEqual({ devices: [] });
  });

  it('commits the subject binding and the profile owner together', async () => {
    accounts.failOn = 'profile-owner';
    const enrolled = await googleEnroll('pointer-crew@example.com', 'pointer-crew');
    expect(enrolled.response.status).toBe(503);
    expect([...records.keys()].some((key) => key.includes('/profile/') || key.includes('/subject/'))).toBe(false);
    for (const dump of accounts.dumps()) {
      expect(dump.has('subject')).toBe(false);
      expect(dump.has('profile-owner')).toBe(false);
    }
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
        etag: 'artifact', size: total, httpMetadata: { contentType: 'application/octet-stream' },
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
    const ranged = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { range: 'bytes=0-3' });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('BBBB');
    gets.length = 0;
    const cached = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': 'artifact' });
    expect(cached.status).toBe(304);
    expect(gets.filter((key) => key === path)).toEqual([]);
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

  it('fences the owner before a grantee revoke commits and ignores a late registration', async () => {
    const owner = await googleEnroll('fence-owner@example.com', 'fence-owner');
    const grantee = await googleEnroll('fence-grantee@example.com', 'fence-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string; device_id: string }> };
    const granteeAccount = listed.devices.find((device) => device.profile === grantee.body!.profile.name)!;
    const profile = owner.body!.profile.name;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: profile, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const version = '2026-12-03T00';
    const path = `v/${version}/passes_${profile}.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [profile]: { passes: { path, sha256: 'aa', bytes: 8 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: `${'C'.repeat(RELEASE_CHUNK_BYTES)}SECRET`, etag: 'fence' });
    const open = await protectedCall(grantee.body!.token, 'GET', `/d/${path}`);
    expect(open.status).toBe(200);
    const reader = open.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(RELEASE_CHUNK_BYTES);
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
        if (armed && text.includes('"commit-revoke"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const revoking = call(`/api/owner/devices/${granteeAccount.device_id}/revoke`, {
      'cf-access-jwt-assertion': ownerJwt, origin,
    }, '{}', 'POST');
    await entered;
    const late = await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: profile, displayName: 'Owner' } }), 'POST');
    expect(late.status).toBe(409);
    const other = await googleEnroll('fence-other@example.com', 'fence-other');
    expect((await protectedCall(other.body!.token, 'GET', '/d/session')).status).toBe(200);
    release();
    expect((await revoking).status).toBe(200);
    await expect(reader.read()).rejects.toThrow('authorization_closed');
  });

  it('rejects deletion when a withdrawal lands before retirement commits', async () => {
    const keys = await verifiers();
    const session = await call('/d/enroll/apple/session', { 'cf-connecting-ip': '203.0.113.62' }, '', 'POST');
    const opened = await session.json() as { session_id: string; nonce: string };
    nextApple = { sub: 'delete-race', nonce: opened.nonce };
    const enrolled = await call('/d/enroll/apple', { 'content-type': 'application/json' }, JSON.stringify({
      session_id: opened.session_id, identity_token: await appleJwt({ sub: 'delete-race', nonce: opened.nonce }),
      authorization_code: 'auth-code-delete-race', deletion_verifier: keys.deletion_verifier, spare_verifier: keys.spare_verifier,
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
        if (armed && text.includes('"commit-retire"')) {
          armed = false;
          mark();
          await hold;
        }
        return stub.fetch(input, init);
      } };
    };
    const deleting = protectedCall(body.token, 'POST', '/d/account/delete', JSON.stringify({ key: keys.primary }));
    await entered;
    const notice = await appleJwt({ sub: 'delete-race', jti: 'notice-delete-race', event: 'consent-revoked' });
    expect((await call('/d/provider/apple/notifications', { 'content-type': 'text/plain' }, notice, 'POST')).status).toBe(200);
    release();
    expect((await deleting).status).toBe(401);
    const sessionRead = await protectedCall(body.token, 'GET', '/d/session');
    expect(sessionRead.status).toBe(401);
    expect(await sessionRead.json()).toEqual({ code: 'provider_revoked' });
  });

  it('requires a target revision and compares validators weakly', async () => {
    const enrolled = await googleEnroll('revision-crew@example.com', 'revision-crew');
    const name = enrolled.body!.profile.name;
    const missing = await protectedCall(enrolled.body!.token, 'PUT', `/d/profiles/${name}/targets`, JSON.stringify({ targets: [] }));
    expect(missing.status).toBe(400);
    const version = '2026-12-03T00';
    const path = `v/${version}/profiles/${name}/passes.json`;
    records.set('manifest.json', { body: JSON.stringify({
      version, generated_at: '2026-12-03T00:00:00Z', freshness: { tle_hours: 1, cloud_hours: 1, ok: true },
      artifacts: { profiles: { [name]: { passes: { path, sha256: 'aa', bytes: 4 } } } },
    }), etag: 'manifest' });
    records.set(path, { body: 'WEAK', etag: 'artifact' });
    const weak = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-none-match': 'W/"artifact"' });
    expect(weak.status).toBe(304);
    const head = await protectedCall(enrolled.body!.token, 'HEAD', `/d/${path}`, undefined, { 'if-none-match': '"artifact"' });
    expect(head.status).toBe(304);
    const since = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Wed, 02 Dec 2026 00:00:00 GMT' });
    expect(since.status).toBe(304);
    const fresh = await protectedCall(enrolled.body!.token, 'GET', `/d/${path}`, undefined, { 'if-modified-since': 'Mon, 30 Nov 2026 00:00:00 GMT' });
    expect(fresh.status).toBe(200);
    const wrapped = await web('/d/not-a-route', { origin: 'https://map.astroanil.dev' });
    expect(wrapped.status).toBe(401);
    expect(wrapped.headers.get('access-control-allow-origin')).toBeNull();
    expect(wrapped.headers.get('vary')).toBeNull();
  });

  it('registers a later installation with an owner the account already fences', async () => {
    const owner = await googleEnroll('second-owner@example.com', 'second-owner');
    const first = await googleEnroll('second-grantee@example.com', 'second-grantee');
    const ownerJwt = await accessJwt(mapAudience, 'alice@example.com', 'alice');
    const listed = await (await call('/api/owner/devices', { 'cf-access-jwt-assertion': ownerJwt })).json() as { devices: Array<{ account_id: string; profile: string }> };
    const granteeAccount = listed.devices.find((device) => device.profile === first.body!.profile.name)!;
    const profile = owner.body!.profile.name;
    expect((await call('/api/owner/grants', {
      'cf-access-jwt-assertion': ownerJwt, origin, 'content-type': 'application/json',
    }, JSON.stringify({ account_id: granteeAccount.account_id, profile: { name: profile, displayName: 'Owner' } }), 'POST')).status).toBe(200);
    const second = await googleEnroll('second-grantee@example.com', 'second-grantee');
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
  });
});
