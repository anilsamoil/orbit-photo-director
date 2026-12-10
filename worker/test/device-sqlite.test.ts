import { readFileSync } from 'node:fs';
import * as esbuild from 'esbuild';
import { Miniflare } from 'miniflare';
import { describe, expect, it } from 'vitest';

describe('device account sqlite adapter', () => {
  it('runs the account gate on the SQLite durable object adapter', async () => {
    const source = readFileSync('wrangler.toml', 'utf8');
    expect(source).toContain('new_sqlite_classes = ["DeviceAccount"]');
    expect(source).not.toContain('new_classes = ["DeviceAccount"]');
    const bundled = await esbuild.build({
      absWorkingDir: process.cwd(),
      entryPoints: ['test/sqlite-entry.ts'],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      write: false,
    });
    const mf = new Miniflare({
      modules: true,
      script: bundled.outputFiles[0]!.text,
      durableObjects: { DEVICE_ACCOUNTS: { className: 'DeviceAccount', useSQLite: true } },
    });
    try {
      const response = await mf.dispatchFetch('https://example.com/', { method: 'POST' });
      expect(response.status).toBe(200);
      const body = await response.json() as { ok?: boolean; account?: { profile?: { name?: string } } };
      expect(body.ok).toBe(true);
      expect(body.account?.profile?.name).toBe('u-fixture');
    } finally {
      await mf.dispose();
    }
  });
});
