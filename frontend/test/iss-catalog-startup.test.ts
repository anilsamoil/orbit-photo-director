import { resolve } from 'node:path';

import { createServer } from 'vite';
import { expect, it } from 'vitest';

it('loads the ISS module without fetching the optional town catalogue as a script', async () => {
  const server = await createServer({
    configFile: false,
    root: resolve(__dirname, '..'),
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const entry = '/src/iss-view/catalog-urls.ts';
    const output = await server.transformRequest(entry);
    expect(output?.code).toContain('label-catalog-towns.json');
    const mod = await server.moduleGraph.getModuleByUrl(entry);
    expect(mod).toBeDefined();
    const requests = [...mod!.importedModules].map((child) => child.url);
    expect(requests.filter((path) => path.includes('label-catalog-towns'))).toEqual([]);
    expect(requests.filter((path) => path.includes('label-catalog.json'))).toEqual([]);
  } finally {
    await server.close();
  }
});
