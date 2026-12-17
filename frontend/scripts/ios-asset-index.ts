import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { OutputBundle } from 'rollup';
import { assetPath, type AssetIndex, type BundledFile } from '../src/host/bundled-assets';

const STATIC = /^(?:ne_110m_coastline\.geojson|glyphs\/(?:SOURCE\.txt|[A-Za-z0-9 -]+\/[0-9]+-[0-9]+\.pbf)|fonts\/(?:[A-Za-z0-9_-]+\.woff2|COPYING\.txt|OFL-1\.1\.txt|FONTLOG\.txt))$/;
const EMITTED = /^(?:index\.html|assets\/(?:[A-Za-z0-9_.-]+\.(?:js|mjs|css)|label-catalog(?:-towns)?-[A-Za-z0-9_-]+\.json))$/;

function files(root: string, dir = ''): string[] {
  if (!lstatSync(join(root, dir)).isDirectory()) throw new Error('expected bundle directory');
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = dir + entry.name;
    if (entry.isDirectory()) return files(root, file + '/');
    if (!entry.isFile()) throw new Error('unexpected link or special file');
    return [file];
  });
}

export function indexIosBuild(root: string, bundle: OutputBundle, src: string): AssetIndex {
  const expected = new Map<string, Buffer>();
  for (const item of Object.values(bundle)) {
    if (item.type === 'chunk') {
      const ids = Object.keys(item.modules);
      if (ids.some((id) => /(?:^|[/\\])(?:crew-roster(?:\.ts)?(?:[/\\]|$|\?)|[^/\\]*\.csv(?:$|\?))/i.test(id))) {
        throw new Error('excluded roster dependency');
      }
    }
    if (!EMITTED.test(item.fileName) || expected.has(item.fileName)) throw new Error('unexpected emitted file');
    expected.set(item.fileName, Buffer.from(item.type === 'chunk' ? item.code : item.source));
  }

  const result: BundledFile[] = [];
  const inventory = new Set<string>();
  const required = new Set(['index.html', 'index', 'public-worker', 'style', 'glyph', 'label-catalog', 'label-catalog-towns']);
  for (const file of files(root).sort()) {
    if (!assetPath(file) || inventory.has(file.toLowerCase())) throw new Error('ambiguous asset name');
    inventory.add(file.toLowerCase());
    const emitted = expected.get(file);
    if (!emitted && !STATIC.test(file)) throw new Error('unexpected shipped file');
    const bytes = readFileSync(join(root, file));
    const original = emitted ?? readFileSync(join(src, '..', 'public', file));
    if (!bytes.length || !bytes.equals(original)) throw new Error('shipped bytes differ from build');
    expected.delete(file);
    if (file === 'index.html') required.delete(file);
    const script = /^assets\/(index|public-worker)-[A-Za-z0-9_-]+\.m?js$/.exec(file)?.[1];
    if (script) required.delete(script);
    if (file.endsWith('.css')) required.delete('style');
    if (file.endsWith('.pbf')) required.delete('glyph');
    const catalogue = /^assets\/(label-catalog(?:-towns)?)-[A-Za-z0-9_-]+\.json$/.exec(file)?.[1];
    if (catalogue && (!required.delete(catalogue) ||
      !bytes.equals(readFileSync(join(src, 'iss-view', catalogue + '.json'))))) {
      throw new Error('unexpected ISS catalogue');
    }
    result.push({ path: file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  if (expected.size || required.size) throw new Error('incomplete iOS bundle');
  return { schema: 1, files: result };
}
