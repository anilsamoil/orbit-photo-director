import { rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

describe('emitted ISS catalog URLs', () => {
  it('reads the production catalog URLs from the build output', async () => {
    const root = resolve(__dirname, '..');
    const entry = resolve(root, 'catalog-url-entry.html');
    await writeFile(entry, `<!doctype html><script type="module">
import { nearCatalogUrl, townCatalogUrl } from "./src/iss-view/catalog-urls.ts";
globalThis.__urls = [nearCatalogUrl, townCatalogUrl];
</script>`);
    try {
      const output = await build({
        configFile: false,
        root,
        logLevel: 'silent',
        build: {
          write: false,
          emptyOutDir: false,
          rollupOptions: { input: entry },
        },
      });
      const bundle = Array.isArray(output) ? output[0] : output;
      if (!bundle || !('output' in bundle)) throw new Error('missing catalog bundle');
      const assets = bundle.output.filter((item) => item.type === 'asset').map((item) => `/${item.fileName}`);
      const code = bundle.output.filter((item) => item.type === 'chunk').map((item) => item.code).join('\n');
      const emitted = [...code.matchAll(/["'](\/assets\/label-catalog[^"']+\.json)["']/g)].map((match) => match[1] ?? '');
      const near = emitted.find((url) => !url.includes('towns'));
      const towns = emitted.find((url) => url.includes('label-catalog-towns'));
      expect(assets).toContain(near);
      expect(assets).toContain(towns);
      expect(near?.startsWith('/assets/label-catalog-')).toBe(true);
      expect(towns?.startsWith('/assets/label-catalog-towns-')).toBe(true);
      expect(near?.includes('/src/')).toBe(false);
      expect(towns?.includes('/src/')).toBe(false);
    } finally {
      await rm(entry, { force: true });
    }
  }, 60_000);
});
