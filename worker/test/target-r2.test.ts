import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';
import { monthlyR2, targetR2, type MonthlyS3 } from '../src/monthly-r2';

it('keeps monthly and target destinations separate and binds both filenames to the same operation', async () => {
  let calls = 0;
  const client = new Proxy({} as MonthlyS3, { get() { calls++; throw new Error('unexpected dispatch'); } });
  const profile = '11111111-1111-4111-8111-111111111111';
  const operation = '22222222-2222-4222-8222-222222222222';
  const path = 'profiles/' + profile + '/' + operation + '/';
  const data = targetR2(client);
  for (const key of ['log/' + profile, 'profiles/sample/targets.json', path + 'other.json', path + '../targets.json',
    'profiles/sample/' + operation + '/targets.json', 'profiles/' + profile + '/sample/removed-curated.json']) {
    await expect(data.create(key, operation)).rejects.toThrow();
    await expect(data.read(key)).rejects.toThrow();
    await expect(data.remove(key)).rejects.toThrow();
    await expect(data.putPart(key, 'upload', '[]')).rejects.toThrow();
    await expect(data.complete(key, 'upload', 'part', '*')).rejects.toThrow();
    await expect(data.abort(key, 'upload')).rejects.toThrow();
    await expect(data.listParts(key, 'upload')).rejects.toThrow();
  }
  for (const name of ['targets.json', 'removed-curated.json']) {
    await expect(data.create(path + name, profile)).rejects.toThrow();
    await expect(monthlyR2(client).create(path + name, operation)).rejects.toThrow();
  }
  expect(calls).toBe(0);
});

it('settles an interrupted second upload and recovers a lost pointer reply across SQLite restarts', async () => {
  const bundle = await esbuild.build({
    entryPoints: ['test/target-sqlite-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const dir = mkdtempSync(join(tmpdir(), 'target-recovery-'));
  async function run(stage: string) {
    const local = new Miniflare({
      modules: true, script: bundle.outputFiles[0]!.text, durableObjectsPersist: dir,
      durableObjects: { PROFILES: { className: 'TargetFixture', useSQLite: true } },
    });
    try {
      const result = await local.dispatchFetch('https://example.invalid/' + stage, { method: 'POST' });
      expect(result.status).toBe(200);
      return await result.json();
    } finally {
      await local.dispose();
    }
  }
  const old = { settled: true, revision: 1, name: 'old', hides: ['old'], objects: 2, uploads: 0, rows: 1 };
  const held = { ...old, objects: 3, uploads: 1, rows: 2 };
  const next = { ...old, revision: 2, name: 'new', hides: ['new'] };
  try {
    expect(await run('seed')).toEqual({ ...old, outcome: 200 });
    expect(await run('malformed')).toEqual({ ...old, outcome: 503 });
    expect(await run('interrupted')).toEqual({ ...held, outcome: 503 });
    expect(await run('ambiguous')).toEqual({ ...held, settled: false });
    expect(await run('recovered')).toEqual(old);
    expect(await run('lost')).toEqual({ ...next, outcome: 'lost', objects: 4, rows: 2 });
    expect(await run('replay')).toEqual({ ...next, outcome: 412 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
