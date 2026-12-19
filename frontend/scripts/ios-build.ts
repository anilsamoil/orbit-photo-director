import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { type Element, Window } from 'happy-dom';
import type { UserConfig } from 'vite';

import { baselineMembers } from '../src/host/catalogue';
import { products } from '../src/host/ios-map';
import { classifyRequest } from '../src/host/routes';
import { indexIosBuild } from './ios-asset-index';

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function addLicenses(root: string, list: Element) {
  const doc = list.ownerDocument;
  const map = JSON.parse(readFileSync(join(root, 'node_modules/maplibre-gl/package.json'), 'utf8'));
  const notices = [
    ['MapLibre GL JS', 'node_modules/maplibre-gl/LICENSE.txt'],
    ['MapLibre dependencies', `../app/licenses/maplibre-${map.version}.txt`],
    ['satellite.js', 'node_modules/satellite.js/LICENSE.md'],
    ['Vite', 'node_modules/vite/LICENSE.md'],
    ['Capacitor', '../app/CAPACITOR-LICENSE'],
    ['Capacitor Swift Package', '../app/licenses/capacitor-spm.txt'],
    ['Apache Cordova', '../app/licenses/cordova.txt'],
    ['D-DIN', 'public/fonts/COPYING.txt'],
    ['Open Sans', 'public/glyphs/SOURCE.txt'],
    ['JetBrains Mono', 'test/fixtures/fonts/OFL-1.1.txt'],
  ] as const;
  for (const [title, path] of notices) {
    const license = readFileSync(join(root, path), 'utf8');
    const item = doc.createElement('details');
    const summary = doc.createElement('summary');
    summary.textContent = title;
    const text = doc.createElement('pre');
    text.textContent = (title === 'Vite' ? license.split('# Licenses of bundled dependencies')[0]! : license).trim();
    item.append(summary, text);
    list.append(item);
  }
}

function publicShell(root: string, html: string): string {
  const window = new Window({ settings: {
    disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true,
    disableCSSFileLoading: true, disableIframePageLoading: true,
  } });
  const doc = window.document;
  doc.write(html);
  const get = (selector: string) => {
    const nodes = doc.querySelectorAll(selector);
    if (nodes.length !== 1) throw new Error('Unexpected SNAP shell');
    return nodes[0]!;
  };
  doc.head.replaceChildren(get('meta[charset]'), get('meta[name=viewport]'), get('title'),
    get('link[rel=icon]'), get('link[rel=stylesheet]'));
  const script = get('script[src="/src/main.ts"]');
  script.setAttribute('src', '/src/ios.ts');
  const settings = doc.createElement('details');
  settings.className = 'ios-settings';
  settings.innerHTML = `
    <summary>Settings</summary>
    <a href="https://privacy.expedition75.com/" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
    <p>Opens online. No sign-in required.</p>
    <button type="button" popovertarget="licenses">Software licenses</button>
    <section id="licenses" popover aria-labelledby="license-title">
      <header>
        <h2 id="license-title">Software licenses</h2>
        <button type="button" popovertarget="licenses" popovertargetaction="hide">Done</button>
      </header>
      <div class="license-list"></div>
    </section>
  `;
  addLicenses(root, settings.querySelector('.license-list')!);
  doc.body.replaceChildren(get('.topbar'), get('#view'), get('#status-banner'), settings, script);
  doc.body.className = '';
  get('.topbar-identity').replaceChildren(get('.brand'), get('#live-readout'), get('#live-readout-toggle'));
  get('#live-readout').replaceChildren(get('#iss-now'));
  get('.tabs').replaceChildren(get('#tab-queue'), get('#tab-upcoming'));
  for (const button of doc.querySelectorAll('.topbar button')) button.setAttribute('disabled', '');
  const view = get('#view');
  view.replaceChildren(get('#queue-pane'), get('#upcoming-pane'));
  view.className = '';
  view.setAttribute('hidden', '');
  for (const name of ['queue', 'upcoming']) {
    const pane = get('#' + name + '-pane');
    pane.querySelector('.pane-header')!.replaceChildren(pane.querySelector('.pane-title')!);
    pane.replaceChildren(...pane.querySelectorAll('.pane-header, .cards:not(#cupola-cards), .empty'));
  }
  get('#queue-pane .pane-title').textContent = 'Next 90 minutes';
  get('#upcoming-pane .pane-title').textContent = 'Later passes · next seven days';
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; font-src 'self'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  doc.head.prepend(policy);
  const output = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
  window.close();
  return output;
}

function buildBaseline(root: string, output: string) {
  const { OPD_IOS_ELEMENTS, OPD_IOS_ELEMENTS_SHA256, OPD_IOS_GENERATED_AT } = process.env;
  if (!OPD_IOS_ELEMENTS || !OPD_IOS_ELEMENTS_SHA256 || !OPD_IOS_GENERATED_AT) {
    throw new Error('Missing explicit public baseline inputs');
  }
  const args = ['-B', '-m', 'app.baseline.build', '--elements', resolve(OPD_IOS_ELEMENTS),
    '--elements-sha256', OPD_IOS_ELEMENTS_SHA256, '--generated-at', OPD_IOS_GENERATED_AT, '--output', output];
  const build = (...extra: string[]) => execFileSync('python3', [...args, ...extra], {
    cwd: dirname(root), encoding: 'utf8', stdio: 'pipe',
  }).trim();
  try {
    const pin = build();
    const bytes = readFileSync(join(output, 'index.json'));
    if (pin !== sha(bytes) || pin !== build('--verify')) throw new Error();
    execFileSync('bun', ['--no-install', 'scripts/check-public-baseline.ts', output, pin], { cwd: root, stdio: 'pipe' });
    return { pin, index: JSON.parse(bytes.toString('utf8')) };
  } catch {
    throw new Error('Invalid public baseline');
  }
}

export function iosBuild(root: string): UserConfig {
  const cache = join(root, '.vite-cache');
  mkdirSync(cache, { recursive: true });
  const stage = mkdtempSync(join(cache, 'ios-'));
  const src = join(root, 'src');
  const outDir = join(root, 'dist-ios');
  const native = join(root, 'dist-ios-native');
  const publicDir = join(stage, 'public');
  const resources = join(stage, 'resources');
  const cleanup = () => rmSync(stage, { recursive: true, force: true });
  try {
    mkdirSync(resources);
    const { pin, index } = buildBaseline(root, join(resources, 'baseline'));
    for (const file of ['fonts/D-DIN.woff2', 'fonts/D-DIN-Bold.woff2', 'fonts/FONTLOG.txt', 'fonts/OFL-1.1.txt',
      'fonts/COPYING.txt', 'glyphs/SOURCE.txt', 'glyphs/Open Sans Regular/0-255.pbf', 'ne_110m_coastline.geojson']) {
      const dest = join(publicDir, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, 'public', file), dest);
    }
    const labels = ['label-catalog', 'label-catalog-towns'].map((name) => {
      const data = readFileSync(join(src, 'iss-view', name + '.json'));
      return { bytes: data.length, sha256: sha(data) };
    });
    // Only ship the three baseline products. Keep external links out of the offline credit.
    const layers = baselineMembers();
    const templates = Object.fromEntries(Object.entries(products).map(([key, id]) => {
      const row = layers.find(layer => layer.id === id);
      if (!row?.url || (key !== 'natural-earth-coastline' && (row.minzoom !== 0 || row.maxzoom !== 5))) {
        throw new Error('Missing baseline map product');
      }
      return [key, row.url];
    }));
    const creditFor = (id: string) => layers.find(row => row.id === id)!.attribution.replace(/<[^>]+>/g, '');
    const credit = creditFor(products['gibs-black-marble']) + '. ' +
      creditFor(products['gibs-blue-marble']) + ' ' + creditFor(products['natural-earth-coastline']);
    const vendor = realpathSync(join(root, 'node_modules/maplibre-gl/dist'));
    const shared = join(vendor, 'maplibre-gl-shared.mjs');
    const mapWorker = join(vendor, 'maplibre-gl-worker.mjs');
    const mapModules = new Set([shared, join(vendor, 'maplibre-gl.mjs'), join(vendor, 'maplibre-gl.css'),
      mapWorker + '?worker&url']);
    const modules = new Set([
      'src/map/adapters/maplibre/offline-plan.ts',
      'src/map/adapters/maplibre/offline-iss.ts', 'src/iss-g1/model.ts', 'src/iss-g1/lighting.ts',
      'src/iss-view/model.ts', 'src/iss-view/compose.ts', 'src/iss-view/fov.ts', 'src/iss-view/label-layout.ts',
      'src/iss-view/place-labels.ts', 'src/iss-view/place-shapes.ts', 'src/terminator.ts',
      'src/host/ios-map.ts', 'src/map/adapters/maplibre/offline.ts', 'src/ios-map.css', 'src/map/adapters/maplibre/worker-url.ts',
      'index.html', 'src/style.css', 'src/plan-extend/public.css', 'src/host/tile-layers.json',
      ...['ios', 'banner', 'countdown', 'geo', 'iss', 'iss-sgp4', 'live-readout', 'manifest', 'network-probe',
        'shell', 'topbar-pan', 'host/ios', 'host/facade', 'host/catalogue', 'iss-view/catalog-urls',
        'iss-view/catalog-load', 'iss-view/catalog-read', 'plan-extend/public-plan', 'plan-extend/ranking',
        'launch-selectors', 'launch-schema', 'sort-pref', 'target-filter-pref', 'pass-filter'].map(name => 'src/' + name + '.ts'),
    ]);
    const propagation = realpathSync(join(root, 'node_modules/satellite.js')) + '/';
    const workerModules = new Set([
      'src/plan-extend/public-worker.ts', 'src/plan-extend/index.ts',
      'src/geo.ts', 'src/iss-sgp4.ts', 'src/terminator.ts', 'src/pin-drop.ts',
    ]);
    const paths = Object.keys(index.routes);
    if (!paths.every(path => classifyRequest(path, 'GET', '/')?.class === 'plan')) throw new Error('Unknown plan path');
    return {
      root, publicDir, cacheDir: cache, envDir: stage,
      // Bind the iOS renderer here. The web composition root mounts browser-only features.
      resolve: { alias: { 'virtual:opd-basemap': join(src, 'map/adapters/maplibre/offline.ts') } },
      define: {
        __IOS_PUBLIC__: JSON.stringify({ ...index, labels }),
        __IOS_BASEMAP__: JSON.stringify({ templates, credit, blueCredit: creditFor(products['gibs-blue-marble']) }),
      },
      worker: { format: 'es', plugins: () => [{
        name: 'opd-ios-worker',
        generateBundle() {
          const renderer = this.getModuleInfo(mapWorker)?.isEntry;
          for (const id of this.getModuleIds()) {
            if (id.startsWith('\0vite/')) continue;
            if (renderer ? id === mapWorker || id === shared
              : workerModules.has(relative(root, id)) || id.startsWith(propagation)) continue;
            throw new Error('Unexpected public worker dependency');
          }
        },
      }] },
      css: { postcss: { plugins: [{
        postcssPlugin: 'opd-public-style',
        Rule(rule) {
          const selectors = rule.selectors.filter(selector => !/satellite-|[.#]sat-|geocod|profile-|crew-roster/.test(selector));
          if (!selectors.length) rule.remove();
          else if (selectors.length !== rule.selectors.length) rule.selectors = selectors;
        },
      }] } },
      build: { outDir, target: 'es2022', cssCodeSplit: false, assetsInlineLimit: 0, modulePreload: false, sourcemap: false },
      plugins: [{
        name: 'opd-ios-lighting', enforce: 'pre',
        resolveId(id, importer) {
          // The shared lighting code needs two reviewed templates, never the online tile catalogue.
          if (importer === join(src, 'iss-g1/lighting.ts') && id === '../host/tiles') return join(src, 'host/ios-map.ts');
        },
      }, {
        name: 'opd-ios-shell',
        configResolved(config) {
          if (resolve(config.root, config.build.outDir) !== outDir || config.publicDir !== publicDir ||
              config.base !== '/' || config.build.sourcemap || config.build.watch || config.build.manifest) {
            throw new Error('Unexpected iOS build options');
          }
        },
        transformIndexHtml: { order: 'pre', handler: html => publicShell(root, html) },
        generateBundle() {
          for (const id of this.getModuleIds()) {
            if (mapModules.has(id)) continue;
            if (modules.has(relative(root, id)) || id.startsWith(propagation) || id.startsWith('\0vite/')) continue;
            throw new Error('Unexpected public shell dependency');
          }
        },
        writeBundle(_options, bundle) {
          const assets = indexIosBuild(outDir, bundle, src);
          const bytes = Buffer.from(JSON.stringify(assets) + '\n');
          writeFileSync(join(resources, 'assets.json'), bytes);
          const pins = { schema: 1, assets: sha(bytes), baseline: pin };
          writeFileSync(join(resources, 'inventory.json'), JSON.stringify(pins) + '\n');
          rmSync(native, { recursive: true, force: true });
          renameSync(resources, native);
        },
        closeBundle: cleanup,
      }],
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
