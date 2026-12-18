import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';

async function restartSuite(entry: string, verify: (run: (stage: string) => Promise<unknown>) => Promise<void>) {
  const bundle = await esbuild.build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const dir = mkdtempSync(join(tmpdir(), 'target-approvals-'));
  async function run(stage: string) {
    const local = new Miniflare({
      modules: true, script: bundle.outputFiles[0]!.text, durableObjectsPersist: dir,
      durableObjects: { APPROVALS: { className: 'ApprovalFixture', useSQLite: true } },
    });
    try {
      const response = await local.dispatchFetch('https://example.invalid/' + stage, { method: 'POST' });
      expect(response.status).toBe(200);
      return await response.json();
    } finally {
      await local.dispose();
    }
  }
  try {
    await verify(run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('keeps registry closure and historical deletion holds across independent SQLite restarts', async () => {
  await restartSuite('test/target-approvals-entry.ts', async run => {
    expect(await run('issue')).toEqual({ registered: true });
    expect(await run('apply')).toEqual({ status: 200, objects: 2 });
    expect(await run('retire')).toEqual({ live: 0 });
    expect(await run('replay')).toEqual({ registered: false, status: 403, read: 200, pending: 0 });
    expect(await run('delete')).toEqual({ accepted: true, advanced: true });
    expect(await run('after')).toEqual({ registered: false, status: 403, read: 403, pending: 1 });
  });
});

it('keeps owner and contributor jobs through detached and failed target cleanup after SQLite restart', async () => {
  await restartSuite('test/target-owner-entry.ts', async run => {
    expect(await run('issue')).toEqual({ registered: true });
    expect(await run('apply')).toEqual({ status: 200, objects: 2 });
    expect(await run('delete')).toEqual({ accepted: true, advanced: true });
    expect(await run('owner')).toEqual({ accepted: true, current: 0, retired: 1, objects: 2 });
    const pending = ['creator', 'owner'];
    expect(await run('detached')).toEqual({ pending, objects: 2, pairs: 1 });
    expect(await run('uncertain')).toEqual({ pending, objects: 0, pairs: 1 });
    expect(await run('detached')).toEqual({ pending, objects: 0, pairs: 1 });
    expect(await run('purge')).toEqual({ pending: [], objects: 0, pairs: 0 });
  });
});

it('finds an earlier owner retirement when the contributor deletes after a SQLite restart', async () => {
  await restartSuite('test/target-owner-entry.ts', async run => {
    expect(await run('issue')).toEqual({ registered: true });
    expect(await run('apply')).toEqual({ status: 200, objects: 2 });
    expect(await run('owner')).toEqual({ accepted: true, current: 0, retired: 1, objects: 2 });
    expect(await run('creator')).toEqual({ accepted: true, settled: false });
    const pending = ['creator', 'owner'];
    expect(await run('uncertain')).toEqual({ pending, objects: 0, pairs: 1 });
    expect(await run('detached')).toEqual({ pending, objects: 0, pairs: 1 });
    expect(await run('purge')).toEqual({ pending: [], objects: 0, pairs: 0 });
  });
});
