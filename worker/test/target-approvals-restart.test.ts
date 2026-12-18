import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';

it('keeps registry closure and historical deletion holds across independent SQLite restarts', async () => {
  const bundle = await esbuild.build({
    entryPoints: ['test/target-approvals-entry.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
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
    expect(await run('issue')).toEqual({ registered: true });
    expect(await run('apply')).toEqual({ status: 200, objects: 2 });
    expect(await run('retire')).toEqual({ live: 0 });
    expect(await run('replay')).toEqual({ registered: false, status: 403, read: 200, pending: 0 });
    expect(await run('delete')).toEqual({ accepted: true, advanced: true });
    expect(await run('after')).toEqual({ registered: false, status: 403, read: 403, pending: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
