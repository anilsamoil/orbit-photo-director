// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { OutputBundle } from 'rollup';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { indexIosBuild } from '../scripts/ios-asset-index';
import { bundledLookup } from '../src/host/bundled-assets';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'opd-bundle-')));
const src = resolve('src');
const dist = join(tmp, 'dist');
const glyph = 'glyphs/Open Sans Regular/0-255.pbf';
let bundle: OutputBundle;
function write(file: string, value: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

beforeAll(async () => {
  write(join(tmp, 'index.html'), '<script type="module" src="/main.js"></script>');
  write(join(tmp, 'main.js'), "import './style.css'; import near from './label-catalog.json?url'; import town from './label-catalog-towns.json?url'; console.log(near,town); new Worker(new URL('./public-worker.js', import.meta.url), { type: 'module' });");
  write(join(tmp, 'public-worker.js'), 'self.postMessage("ready");');
  write(join(tmp, 'style.css'), 'html{color:white}');
  for (const name of ['label-catalog.json', 'label-catalog-towns.json']) {
    write(join(tmp, name), readFileSync(join(src, 'iss-view', name)));
  }
  write(join(tmp, 'public', glyph), readFileSync(join('public', glyph)));
  await build({ configFile: false, root: tmp, logLevel: 'silent', plugins: [{
    name: 'capture', writeBundle(_, output) { bundle = output; },
  }] });
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('iOS emitted file index', () => {
  it('reads both real emitted catalogues, chunks, stylesheets and the encoded glyph by exact path', () => {
    const index = indexIosBuild(dist, bundle, src);
    const lookup = bundledLookup(index);
    const worker = index.files.filter(f => f.path.startsWith('assets/public-worker-'));
    expect(worker).toHaveLength(1);
    expect(index.files.filter(f => !worker.includes(f))).toHaveLength(6);
    expect(index.files).toHaveLength(7);
    expect(index.files.filter((f) => f.path.endsWith('.json'))).toHaveLength(2);
    for (const item of index.files) {
      const bytes = readFileSync(join(dist, item.path));
      expect(item.bytes).toBe(bytes.length);
      expect(item.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      if (item.path === 'index.html') continue;
      expect(lookup('/' + item.path.replaceAll(' ', '%20'))).toEqual(item);
    }
    const script = index.files.find((f) => f.path.endsWith('.js'))!;
    expect(lookup('/' + script.path + '?map-probe=123')).toEqual(script);
    expect(lookup('/' + script.path + '?map-retry=456')).toEqual(script);
    expect(lookup('/' + script.path + '?map-retry=no')).toBeNull();
    expect(lookup('/' + script.path, 'POST')).toBeNull();
  });
  it('rejects unindexed paths and ambiguous spellings', () => {
    const lookup = bundledLookup(indexIosBuild(dist, bundle, src));
    for (const path of ['/assets/new.js', '/label-catalog.json', '/index.html', '/' + glyph,
      '/glyphs/Open%2520Sans%2520Regular/0-255.pbf', '/glyphs/../' + glyph, '/assets/%2e%2e/index.html',
      '/glyphs/Open%20Sans%20Regular/0-255.pbf#x', '/glyphs/Open%20Sans%20Regular/0-255.pbf?extra=1']) {
      expect(lookup(path)).toBeNull();
    }
  });
  it.each(['/src/crew-roster.ts', '/data/crew-roster/roster.json?raw', '/data/crew-roster/roster.json', '/data/sites.csv?raw'])('rejects an emitted roster dependency in a hashed chunk for %s', (id) => {
    const changed: OutputBundle = { ...bundle };
    for (const [id, item] of Object.entries(bundle)) {
      if (item.type === 'chunk') changed[id] = { ...item, modules: { ...item.modules } };
    }
    const chunk = Object.values(changed).find((item) => item.type === 'chunk')!;
    chunk.modules[id] = Object.values(chunk.modules)[0]!;
    expect(() => indexIosBuild(dist, changed, src)).toThrow('excluded roster dependency');
  });
  it('rejects a stale or replaced production chunk', () => {
    const chunk = Object.values(bundle).find((item) => item.type === 'chunk')!;
    const file = join(dist, chunk.fileName);
    const clean = readFileSync(file);
    try {
      write(file, 'stale');
      expect(() => indexIosBuild(dist, bundle, src)).toThrow('shipped bytes differ');
    } finally { write(file, clean); }
  });
  it('rejects a stale glyph even if the filename matches', () => {
    const file = join(dist, glyph);
    const clean = readFileSync(file);
    try {
      write(file, 'stale');
      expect(() => indexIosBuild(dist, bundle, src)).toThrow('shipped bytes differ');
    } finally { write(file, clean); }
  });
  it.each(['index', 'public-worker'])('requires the emitted %s script under its own name', role => {
    const entry = Object.values(bundle).find(item => item.fileName.startsWith('assets/' + role + '-')
      && item.fileName.endsWith('.js'))!;
    const file = join(dist, entry.fileName);
    const clean = readFileSync(file);
    try {
      const changed = { ...bundle };
      delete changed[entry.fileName];
      rmSync(file);
      expect(() => indexIosBuild(dist, changed, src)).toThrow('incomplete iOS bundle');
    } finally { write(file, clean); }
  });
  it('requires the town catalogue under its own emitted name', () => {
    const changed = { ...bundle };
    const entry = Object.values(changed).find((item) => item.fileName.includes('label-catalog-towns-'))!;
    const file = join(dist, entry.fileName);
    const clean = readFileSync(file);
    try {
      delete changed[entry.fileName];
      rmSync(file);
      expect(() => indexIosBuild(dist, changed, src)).toThrow('incomplete iOS bundle');
    } finally { write(file, clean); }
  });
  it('rejects a replaced town catalogue even if its emitted file agrees with Rollup', () => {
    const changed = { ...bundle };
    const entry = Object.values(changed).find((item) => item.fileName.includes('label-catalog-towns-'))!;
    if (entry.type !== 'asset') throw new Error('missing catalogue fixture');
    const file = join(dist, entry.fileName);
    const clean = readFileSync(file);
    try {
      changed[entry.fileName] = { ...entry, source: '[]' };
      write(file, '[]');
      expect(() => indexIosBuild(dist, changed, src)).toThrow('unexpected ISS catalogue');
    } finally { write(file, clean); }
  });
  it('rejects a duplicate, malformed or traversal entry before lookup', () => {
    const index = indexIosBuild(dist, bundle, src);
    const original = index.files[0]!;
    expect(() => bundledLookup({ schema: 1, files: [] })).toThrow('invalid bundled asset index');
    expect(() => bundledLookup({ schema: 2 as 1, files: [] })).toThrow('invalid bundled asset index');
    for (const change of [{}, { path: original.path.toUpperCase() }, { sha256: 'wrong' }, { path: '../private.js' }, { bytes: -1 }]) {
      const files = 'path' in change || !Object.keys(change).length ? [...index.files, { ...original, ...change }] : [{ ...original, ...change }];
      expect(() => bundledLookup({ schema: 1, files })).toThrow('invalid bundled asset index');
    }
  });
  it('rejects a symlink in the shipped directory', () => {
    const link = join(dist, 'extra');
    try {
      symlinkSync(join(tmp, 'public'), link);
      expect(() => indexIosBuild(dist, bundle, src)).toThrow('unexpected link');
    } finally { rmSync(link); }
  });
  it.each(['registerSW.js', 'sw.js', 'manifest.webmanifest', 'assets/chunk.js.map', 'extra.csv'])('rejects %s', (name) => {
    const file = join(dist, name);
    try {
      write(file, 'x');
      expect(() => indexIosBuild(dist, bundle, src)).toThrow('unexpected shipped file');
    } finally { rmSync(file); }
  });
});
