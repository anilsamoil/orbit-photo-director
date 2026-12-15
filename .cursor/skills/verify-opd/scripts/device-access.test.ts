import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { Env } from '../../../../worker/src/index';

// W-20 (#412, #415) device routes on the production handler. No deploy, no network:
// the Access JWKS fetch is stubbed, R2 is an in-memory map, and the
// DEVICE_ACCOUNTS namespace throws if any unauthenticated request reaches it.
const issuer = 'https://verify-team.cloudflareaccess.com';
const audience = 'map-audience';
const hosts = ['map.astroanil.dev', 'map.expedition75.com'] as const;
const allowedEmail = 'allowed-one@example.test';
const ownerSubject = 'crew-owner';
const calibToken = ['machine', 'secret'].join('-');
const elements = '{"verify":"iss-elements"}';

let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: string;
let objectCalls: string[];

beforeAll(async () => {
  pair = await generateKeyPair('RS256');
  jwks = JSON.stringify({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'gate-key' }] });
});

beforeEach(() => {
  vi.resetModules();
  objectCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${issuer}/cdn-cgi/access/certs`) throw new Error(`unexpected fetch ${url}`);
    return new Response(jwks, { headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function web(email = allowedEmail, sub = 'crew-allowed-one') {
  return new SignJWT({
    sub, email, iss: issuer, aud: audience,
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
  }).setProtectedHeader({ alg: 'RS256', kid: 'gate-key' }).sign(pair.privateKey);
}

function bucket(objects: Record<string, string>) {
  return {
    async get(key: string) {
      const body = objects[key];
      if (body === undefined) return null;
      return {
        body, text: async () => body, json: async () => JSON.parse(body),
        httpEtag: `"${key}"`, etag: key, httpMetadata: { contentType: 'application/json' },
      };
    },
    async head(key: string) { return objects[key] === undefined ? null : { etag: key, httpEtag: `"${key}"` }; },
    async put() { throw new Error('unexpected R2 write'); },
    async list() { return { objects: [] }; },
  };
}

function envFor(owners: string | null, extra: Record<string, string> = {}): Env {
  const site = bucket({
    'index.html': '<html><body>map</body></html>',
    'manifest.json': '{"version":"verify"}',
    'public/iss-elements.json': elements,
  });
  const env: Record<string, unknown> = {
    SITE: site,
    CALIB: bucket({ ...extra, '_device/index/installations': '[]' }),
    CALIB_TOKEN: calibToken,
    ACCESS_TEAM_DOMAIN: issuer,
    ACCESS_AUD: audience,
    ACCESS_ALLOWED_EMAILS: allowedEmail,
    STALE_THRESHOLD_SECONDS: '7200',
    DEVICE_ACCOUNTS: {
      idFromName(name: string) { objectCalls.push(`id ${name}`); return name; },
      get(id: string) { objectCalls.push(`get ${id}`); throw new Error('device object reached'); },
    },
  };
  if (owners !== null) env.ACCESS_OWNER_SUBJECTS = owners;
  return env as unknown as Env;
}

async function call(host: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, owners: string | null = ownerSubject, extra: Record<string, string> = {}) {
  const worker = (await import('../../../../worker/src/index.ts')).default;
  return worker.fetch(
    new Request(`https://${host}${path}`, { method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body }),
    envFor(owners, extra),
    {} as ExecutionContext,
  );
}

const credentialed: Array<[string, string]> = [
  ['GET', '/d'], ['GET', '/d/'], ['GET', '/d/index.html'], ['GET', '/d/manifest.json'],
  ['GET', '/d/v/demo/passes.json'], ['GET', '/d/session'], ['HEAD', '/d/session'],
  ['GET', '/d/profiles/anil/targets'], ['POST', '/d/api/log'], ['POST', '/d/account/delete'],
  ['POST', '/d/challenge'], ['POST', '/d/installations/revoke'],
];
const junkBearer = `Bearer ${'A'.repeat(43)}`;

async function credentials() {
  return {
    none: {},
    webJWT: { 'cf-access-jwt-assertion': await web() },
    calib: { 'x-calib-token': calibToken },
    bearerJunk: { authorization: junkBearer },
  } as Record<string, Record<string, string>>;
}

describe('W-20 device routes on the production handler', () => {
  it('returns an empty 401 on credentialed /d routes for every non-device credential on both hosts', async () => {
    const creds = await credentials();
    for (const host of hosts) {
      for (const [method, path] of credentialed) {
        for (const [name, headers] of Object.entries(creds)) {
          const res = await call(host, path, { method, headers, body: method === 'POST' ? '{}' : undefined });
          console.log(`${host} ${method} ${path} ${name} -> ${res.status}`);
          expect(res.status, `${host} ${method} ${path} ${name}`).toBe(401);
          expect(await res.text()).toBe('');
          expect(res.headers.get('cache-control')).toBe('private, no-store');
          expect(res.headers.get('location')).toBeNull();
        }
      }
    }
    expect(objectCalls).toEqual([]);
  });

  it('returns an empty 401 on the #415 delete challenge, resume, and status routes and 405 on other methods', async () => {
    const creds = await credentials();
    creds.bearerJunkAttempt = { authorization: junkBearer, 'x-opd-attempt': 'verify-attempt-0001' };
    const routes: Array<[string, string]> = [
      ['POST', '/d/account/delete/challenge'], ['POST', '/d/account/delete/resume'],
      ['GET', '/d/account/delete/status'], ['HEAD', '/d/account/delete/status'],
    ];
    const wrong: Array<[string, string]> = [
      ['GET', '/d/account/delete/challenge'], ['PUT', '/d/account/delete/challenge'],
      ['GET', '/d/account/delete/resume'], ['HEAD', '/d/account/delete/resume'],
      ['POST', '/d/account/delete/status'], ['DELETE', '/d/account/delete/status'],
    ];
    for (const host of hosts) {
      for (const [method, path] of routes) {
        for (const [name, headers] of Object.entries(creds)) {
          const res = await call(host, path, { method, headers, body: method === 'POST' ? '{}' : undefined });
          console.log(`${host} ${method} ${path} ${name} -> ${res.status}`);
          expect(res.status, `${host} ${method} ${path} ${name}`).toBe(401);
          expect(await res.text()).toBe('');
          expect(res.headers.get('cache-control')).toBe('private, no-store');
          expect(res.headers.get('location')).toBeNull();
        }
      }
      for (const [method, path] of wrong) {
        const res = await call(host, path, { method, headers: { authorization: junkBearer }, body: method === 'GET' || method === 'HEAD' ? undefined : '{}' });
        console.log(`${host} ${method} ${path} bearerJunk -> ${res.status}`);
        expect(res.status, `${host} ${method} ${path}`).toBe(405);
      }
    }
    expect(objectCalls).toEqual([]);
  });

  it('keeps enrollment and Apple notifications closed', async () => {
    const creds = await credentials();
    const challenge = 'ab'.repeat(32);
    const closed: Array<[string, string, string]> = [
      ['GET', `/api/device/enroll?challenge=${challenge}`, 'enrollment_closed'],
      ['POST', '/d/enroll', 'enrollment_closed'],
      ['POST', '/d/enroll/apple', 'enrollment_closed'],
      ['POST', '/d/enroll/apple/session', 'enrollment_closed'],
      ['POST', '/d/provider/apple/notifications', 'provider_notifications_closed'],
    ];
    for (const host of hosts) {
      for (const [method, path, error] of closed) {
        for (const [name, headers] of Object.entries(creds)) {
          const res = await call(host, path, { method, headers, body: method === 'POST' ? '{}' : undefined });
          console.log(`${host} ${method} ${path} ${name} -> ${res.status}`);
          expect(res.status, `${host} ${method} ${path} ${name}`).toBe(503);
          expect(await res.json()).toEqual({ error });
        }
      }
    }
    expect(objectCalls).toEqual([]);
  });

  it('does not read a fixture route record on the production handler', async () => {
    const token = 'A'.repeat(43);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const extra = { [`_fx/route/${hash}`]: JSON.stringify({ accountId: 'fx', deviceId: 'f'.repeat(32) }) };
    const res = await call(hosts[0], '/d/session', { headers: { authorization: junkBearer } }, ownerSubject, extra);
    expect(res.status).toBe(401);
    expect(objectCalls).toEqual([]);
  });

  it('serves /d/public/iss-elements.json without a credential and nothing else', async () => {
    for (const host of hosts) {
      const res = await call(host, '/d/public/iss-elements.json', { headers: { origin: `https://${host}` } });
      console.log(`${host} GET /d/public/iss-elements.json none -> ${res.status} ${res.headers.get('cache-control')}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(elements);
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
      expect(res.headers.get('access-control-allow-origin')).toBe(`https://${host}`);
      const head = await call(host, '/d/public/iss-elements.json', { method: 'HEAD' });
      expect(head.status).toBe(200);
      const foreign = await call(host, '/d/public/iss-elements.json', { headers: { origin: 'https://evil.example' } });
      expect(foreign.status).toBe(200);
      expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
      const queried = await call(host, '/d/public/iss-elements.json?build=1');
      expect(queried.status).toBe(404);
      const post = await call(host, '/d/public/iss-elements.json', { method: 'POST', body: '{}' });
      expect(post.status).toBe(405);
      const sibling = await call(host, '/d/public/manifest.json');
      expect(sibling.status).toBe(401);
    }
  });

  it('puts owner routes behind Access, the allowlist, and ACCESS_OWNER_SUBJECTS', async () => {
    const owner = await web(allowedEmail, ownerSubject);
    const notOwner = await web();
    const offList = await web('off-list@example.test', ownerSubject);
    for (const host of hosts) {
      const cases: Array<[string, Response, number, unknown]> = [
        ['none', await call(host, '/api/owner/devices'), 401, { error: 'unauthorized' }],
        ['offlist', await call(host, '/api/owner/devices', { headers: { 'cf-access-jwt-assertion': offList } }), 403, { error: 'email_not_allowlisted' }],
        ['calib', await call(host, '/api/owner/devices', { headers: { 'x-calib-token': calibToken } }), 401, null],
        ['allowed-not-owner', await call(host, '/api/owner/devices', { headers: { 'cf-access-jwt-assertion': notOwner } }), 403, { error: 'not_owner' }],
        ['allowed-owner-unset', await call(host, '/api/owner/devices', { headers: { 'cf-access-jwt-assertion': owner } }, null), 403, { error: 'not_owner' }],
        ['owner', await call(host, '/api/owner/devices', { headers: { 'cf-access-jwt-assertion': owner } }), 200, { devices: [] }],
        ['owner-cross-origin-grant', await call(host, '/api/owner/grants', { method: 'POST', headers: { 'cf-access-jwt-assertion': owner, origin: 'https://evil.example' }, body: '{}' }), 403, { error: 'cross_origin_write' }],
      ];
      for (const [name, res, status, body] of cases) {
        console.log(`${host} owner ${name} -> ${res.status}`);
        expect(res.status, `${host} ${name}`).toBe(status);
        if (body !== null) expect(await res.json()).toEqual(body);
      }
      const grant = await call(host, '/api/owner/grants', { method: 'POST', headers: { 'cf-access-jwt-assertion': owner, origin: `https://${host}` }, body: '{}' });
      expect(grant.status).toBe(403);
      expect(await grant.text()).toBe('sharing not available yet');
    }
  });

  it('leaves the website gate unchanged next to the device routes', async () => {
    const jwt = await web();
    for (const host of hosts) {
      expect((await call(host, '/')).status).toBe(401);
      expect((await call(host, '/', { headers: { 'cf-access-jwt-assertion': jwt } })).status).toBe(200);
      expect((await call(host, '/D/manifest.json')).status).toBe(401);
      expect((await call(host, '/api/health')).status).toBe(401);
      const preflight = await call(host, '/d/session', { method: 'OPTIONS', headers: { origin: `https://${host}` } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('cache-control')).toBe('private, no-store');
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('declares the DEVICE_ACCOUNTS object and its migration in wrangler.toml', () => {
    const toml = readFileSync(new URL('../../../../worker/wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/\[\[durable_objects\.bindings\]\]\s*name = "DEVICE_ACCOUNTS"\s*class_name = "DeviceAccount"/);
    expect(toml).toMatch(/\[\[migrations\]\]\s*tag = "v1-device-accounts"\s*new_sqlite_classes = \["DeviceAccount"\]/);
  });
});
