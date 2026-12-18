import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';

it('verifies both surviving objects before reopening owner reads across SQLite restarts', async () => {
  const bundle = await esbuild.build({
    entryPoints: ['test/target-survivor-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const dir = mkdtempSync(join(tmpdir(), 'target-survivor-'));
  async function run(stage: string) {
    const local = new Miniflare({
      modules: true, script: bundle.outputFiles[0]!.text, durableObjectsPersist: dir,
      durableObjects: { APPROVALS: { className: 'ApprovalFixture', useSQLite: true } },
    });
    try {
      const result = await local.dispatchFetch('https://example.invalid/' + stage, { method: 'POST' });
      expect(result.status).toBe(200);
      return await result.json();
    } finally {
      await local.dispose();
    }
  }
  const held = { pending: ['creator'], unchanged: true };
  const blocked = { ...held, fault: true, old: 403, read: 403 };
  const stamp = '2026-12-16T13:00:00Z';
  const clean = {
    pending: [], unchanged: true, fault: false, old: 403, read: 200, current: true, etag: '"2"', revision: 2,
    targets: [{ id: 'personal:demo:one', name: 'Island', lat: 1, lon: -2, priority: 3, createdAt: stamp }],
    hides: ['coast'], updatedAt: stamp,
  };
  try {
    expect(await run('issue')).toEqual({ seed: 200, registered: true });
    expect(await run('delete')).toEqual({ accepted: true, advanced: true, live: 0 });
    expect(await run('detached')).toEqual({ ...held, fault: false });
    expect(await run('uncertain')).toEqual(blocked);
    expect(await run('altered')).toEqual(blocked);
    expect(await run('recover')).toEqual(clean);
    expect(await run('restart')).toEqual(clean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
