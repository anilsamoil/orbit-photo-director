import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import worker, { type Env } from '../src/index';

interface OldBuild {
  build: string;
  superseded: boolean;
  enrolled: boolean;
  reported_build_number: string | null;
  public_elements: {
    path: string;
    status: number;
    required: string[];
    published: Record<string, string>;
  };
  protected: { status: number; requests: { method: string; path: string }[] };
  recovery_samples: {
    session: { path: string; status: number; readable: { profile: unknown }; unreadable: unknown };
    log_acknowledgment: { path: string; status: number; readable: unknown; unreadable: unknown };
  };
}

const root = fileURLToPath(new URL('../../tests/fixtures/ios/', import.meta.url));
const seed = 'snap-synthetic-1';
const builds = readdirSync(root).filter(name => existsSync(join(root, name, 'worker.json'))).sort();

it('W-63 retains the synthetic Worker contract without a build report', () => {
  expect(builds).toContain(seed);
});

async function request(method: string, path: string, published?: Record<string, string>) {
  const input = new Request('https://snap.invalid' + path, { method });
  expect(input.headers.has('x-opd-build')).toBe(false);
  const get = vi.fn(async (key: string) => key === 'public/iss-elements.json' && published
    ? { body: JSON.stringify(published) } : null);
  const unexpected = vi.fn(() => { throw new Error('unexpected private storage or network call'); });
  const env = { SITE: { get }, CALIB: { get: unexpected, put: unexpected } } as unknown as Env;
  vi.stubGlobal('fetch', unexpected);
  try {
    const response = await worker.fetch(input, env, {} as ExecutionContext);
    expect(unexpected).not.toHaveBeenCalled();
    return { response, get };
  } finally {
    vi.unstubAllGlobals();
  }
}

function checkElements(contract: OldBuild, body: Record<string, unknown>) {
  const { path, required, published } = contract.public_elements;
  const source = contract.build + ' ' + path;
  for (const field of required) {
    expect(Object.hasOwn(body, field), source + ' missing ' + field).toBe(true);
    expect(body[field], source + ' invalid ' + field).toEqual(expect.any(String));
  }
  expect(Object.keys(body).sort(), source).toEqual([...required].sort());
  expect(body, source).toEqual(published);
}

for (const build of builds) {
  const contract: OldBuild = JSON.parse(readFileSync(join(root, build, 'worker.json'), 'utf8'));
  const { public_elements: elements, protected: denied } = contract;

  describe('W-63 ' + build, () => {
    it('checks superseded contracts even when no installation reported a build', () => {
      expect(contract.build).toBe(build);
      if (build === seed) {
        expect(contract).toMatchObject({ superseded: true, enrolled: false, reported_build_number: null });
      }
      expect(elements.path).toBe('/d/public/iss-elements.json');
      expect(elements.status).toBe(200);
      expect(elements.required).toEqual(['source', 'epoch', 'line1', 'line2']);
      expect(denied.status).toBe(401);
      expect(denied.requests.map(item => item.method + ' ' + item.path)).toEqual(expect.arrayContaining([
        'GET /d/manifest.json', 'GET /d/v/fixture/track.json', 'GET /d/v/fixture/private/fixture/ios_passes.json',
        'GET /d/profiles/fixture/targets', 'GET /d/session', 'POST /d/api/log',
      ]));
    });

    it('reads the complete public ISS response without a build header', async () => {
      const { response, get } = await request('GET', elements.path, elements.published);
      expect(response.status).toBe(elements.status);
      expect(get.mock.calls).toEqual([['public/iss-elements.json']]);
      expect(response.headers.get('content-type')).toBe('application/json');
      checkElements(contract, await response.json<Record<string, unknown>>());
    });

    it('names the build and missing epoch in an unreadable Worker response', async () => {
      const { response } = await request('GET', elements.path, elements.published);
      const body = await response.json<Record<string, unknown>>();
      delete body.epoch;
      expect(() => checkElements(contract, body)).toThrow(build + ' ' + elements.path + ' missing epoch');
    });

    it.each(denied.requests)('denies unenrolled $method $path without accessing plan bytes', async ({ method, path }) => {
      const { response, get } = await request(method, path);
      expect(response.status).toBe(denied.status);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.text()).toBe('');
      expect(get).not.toHaveBeenCalled();
    });

    it('retains separate W-72 recovery samples for a changed grant and an unreadable acknowledgment', () => {
      const { session, log_acknowledgment: log } = contract.recovery_samples;
      const primary = session.readable.profile;
      expect(primary).toEqual({ name: 'fixture', displayName: 'Fixture' });
      expect(session).toEqual({
        path: '/d/session', status: 200,
        readable: { ok: true, profile: primary, profiles: [primary] },
        unreadable: { ok: true, profiles: [primary, { name: 'extra', displayName: 'Extra' }] },
      });
      expect(log).toEqual({ path: '/d/api/log', status: 200, readable: { ok: true }, unreadable: {} });
    });
  });
}
