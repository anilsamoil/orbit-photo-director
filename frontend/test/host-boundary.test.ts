/** The host seam's four gates. Each rule is a pure function, and the last
 *  cases feed it a violating snippet so a gate that cannot fail is visible. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import ts from 'typescript';

import { browserHost } from '../src/host/browser';
import { hostRequest, installHost, installedHost } from '../src/host/facade';
import { classifyPath, classifyRequest } from '../src/host/routes';
import { TILE_LAYERS, cacheAdmissionOn, layerEnabledOn, prefetchAllowedOn, templateAgrees, tileLayer, tileTemplate } from '../src/host/tiles';
import { buildStyle } from '../src/map';
import { readSnapshot } from '../src/snapshot';
import type { PassEntry } from '../src/types';
import { buildPrecacheUrls, buildWorldOverlayUrls, geoIRLayerEnabled, gibsGeoIRUrl } from '../src/tile-precache';

const SRC = resolve(__dirname, '../src');
const PUBLIC = resolve(__dirname, '../public');

const OTHER_ORIGIN_FETCH = new Set([
  'profile-geocode.ts#geocode',
  'satellites.ts#ask',
  'tile-precache.ts#fireAndForgetPrecache',
  'tile-precache.ts#gibsProbeOk',
  'map/features/basemap/index.ts#resolveGibsFrame',
  'map/adapters/maplibre/iss-g1-page.ts#decodePair',
  'map/adapters/maplibre/iss-g1.ts#fetchRgba',
  'map/adapters/maplibre/iss-view.ts#fetchNasa',
  'map/adapters/maplibre/viirs-alpha.ts#createViirsAlphaHandler',
  'host/browser.ts#request',
]);

const TILE_HOST = /arcgisonline\.com\/ArcGIS|gibs\.earthdata\.nasa\.gov\/wmts|realearth\.ssec\.wisc\.edu\/api\/image|\/clouds-fcst\/|\/ne_110m_coastline\.geojson/;

function files(dir: string, root: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path, root);
    if (path.endsWith('.d.ts') || path.endsWith('.test.ts')) return [];
    return path.endsWith('.ts') || path.endsWith('.js') ? [relative(root, path)] : [];
  });
}

function productionFiles(): { path: string; text: string }[] {
  return [
    ...files(SRC, SRC).map((path) => ({ path, text: readFileSync(join(SRC, path), 'utf8') })),
    ...files(PUBLIC, PUBLIC).map((path) => ({ path: `public/${path}`, text: readFileSync(join(PUBLIC, path), 'utf8') })),
  ];
}

function scopeName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isConstructorDeclaration(current)) return 'constructor';
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isFunctionExpression(current)) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    current = current.parent;
  }
  return '(top)';
}

function navigationTarget(node: ts.Node | undefined): boolean {
  if (!node) return false;
  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && classifyRequest(node.text, 'GET')?.class === 'navigation') {
    return true;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Request') {
    return navigationTarget(node.arguments?.[0]);
  }
  return ts.isIdentifier(node) && node.text === 'request' && scopeName(node) === 'createAppShellHandler';
}

function embeddedScripts(node: ts.Node): string[] {
  const texts: string[] = [];
  const visit = (current: ts.Node): void => {
    const raw = ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)
      ? current.text
      : ts.isTemplateExpression(current) ? current.getText() : '';
    if (/\bfetch\s*\(|\bnew\s+Request\s*\(/.test(raw)) texts.push(raw);
    ts.forEachChild(current, visit);
  };
  visit(node);
  return texts;
}

export function bareSameOriginFetches(path: string, sourceText: string): string[] {
  if (path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node, scope: string, shellFallback: boolean): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
      const key = `${path}#${scope || scopeName(node)}`;
      const arg = node.arguments[0];
      const shellRequest = shellFallback && arg !== undefined && ts.isIdentifier(arg) && arg.text === 'request';
      const allowed = navigationTarget(arg) || shellRequest || OTHER_ORIGIN_FETCH.has(key);
      if (!allowed) found.push(`${key} calls fetch`);
    } else if (
      ts.isIdentifier(node)
      && node.text === 'fetch'
      && !ts.isTypeQueryNode(node.parent)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      const key = `${path}#${scope || scopeName(node)}`;
      if (!OTHER_ORIGIN_FETCH.has(key)) found.push(`${key} names fetch`);
    }
    ts.forEachChild(node, (child) => visit(child, scope, shellFallback));
  };
  visit(parsed, '', false);
  for (const script of embeddedScripts(parsed)) {
    const inner = ts.createSourceFile(`${path}.embedded`, script, ts.ScriptTarget.ES2022, true);
    const shellFallback = script.includes("new Request('/',") || script.includes('new Request("/",');
    visit(inner, 'embedded', shellFallback);
  }
  return [...new Set(found)];
}

const PATH_PREFIX = /^(?:\/api(?:\/|$)|\/manifest\.json(?:\?|$)|\/launch\/|\/hazards\/|\/lightning\/|\/glyphs\/|\/__opd_probe(?:\?|$)|\/v\/|\/clouds-fcst\/|\/ne_110m_coastline|\/assets\/)|label-catalog(?:-towns)?\.json(?:\?|$)/;

function routeText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text.startsWith('/') || node.text.startsWith('http') ? node.text : null;
  }
  if (!ts.isTemplateExpression(node)) return null;
  let text = node.head.text;
  for (const span of node.templateSpans) text += `x${span.literal.text}`;
  if (text.startsWith('x')) {
    const slash = text.indexOf('/');
    text = slash >= 0 ? text.slice(slash) : text;
  }
  return text.startsWith('/') || text.startsWith('http') ? text : null;
}

export function unclassifiedPaths(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const candidate = routeText(node);
    if (candidate && (PATH_PREFIX.test(candidate) || candidate.includes('label-catalog'))) {
      const normalized = candidate.startsWith('/') ? candidate : `/${candidate.replace(/^\/+/, '')}`;
      if (!classifyPath(normalized)) found.push(`${path} requests ${candidate}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

const TILE_SLOTS = /\{z\}[\s\S]*\{x\}|\{x\}[\s\S]*\{y\}|\{z\}[\s\S]*\{y\}/;

export function outsideCatalogue(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const found: string[] = [];
  const pattern = /['"`]([^'"`\n]*)['"`]/g;
  for (const match of sourceText.matchAll(pattern)) {
    const value = match[1] ?? '';
    if (!TILE_HOST.test(value) && !(value.includes('http') && TILE_SLOTS.test(value))) continue;
    const listed = TILE_LAYERS.some((layer) => value === layer.upstream || templateAgrees(layer.upstream, value));
    if (!listed) found.push(`${path} has tile template ${value}`);
  }
  return found;
}

function isHostName(node: ts.Expression, aliases: Set<string>): boolean {
  return ts.isIdentifier(node) && aliases.has(node.text);
}

export function kindReads(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const aliases = new Set(['host']);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isHostName(node.initializer, aliases)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const property = element.propertyName && ts.isIdentifier(element.propertyName)
            ? element.propertyName.text
            : ts.isIdentifier(element.name) ? element.name.text : '';
          if (property === 'kind') found.push(`${path} reads host.kind`);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'kind' && isHostName(node.expression, aliases)) {
      found.push(`${path} reads host.kind`);
    }
    if (
      ts.isElementAccessExpression(node)
      && isHostName(node.expression, aliases)
      && node.argumentExpression
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === 'kind'
    ) {
      found.push(`${path} reads host.kind`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return [...new Set(found)];
}

function calledName(node: ts.Expression): string {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text;
  return '';
}

export function blockedTransports(path: string, sourceText: string): string[] {
  if (path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Request') {
      const arg = node.arguments?.[0];
      if (!navigationTarget(arg)) found.push(`${path} builds Request`);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'EventSource') {
      found.push(`${path} opens EventSource`);
    }
    if (ts.isCallExpression(node) && calledName(node.expression) === 'sendBeacon') {
      found.push(`${path} calls sendBeacon`);
    }
    if (ts.isCallExpression(node) && calledName(node.expression) === 'open') {
      const target = node.arguments.find((arg) => ts.isStringLiteral(arg) && (arg.text.startsWith('/') || arg.text.startsWith('http')));
      if (target) found.push(`${path} opens XHR`);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && (arg.text.startsWith('/') || arg.text.startsWith('http'))) {
        found.push(`${path} dynamically imports ${arg.text}`);
      }
    }
    if (ts.isCallExpression(node) && (calledName(node.expression) === 'hostRequest' || calledName(node.expression) === 'request')) {
      const arg = node.arguments[0];
      const text = arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : null;
      if (text && text.startsWith('/') && !classifyRequest(text.split('?')[0] === text ? text : text, 'GET') && !classifyPath(text)) {
        found.push(`${path} requests ${text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  for (const script of embeddedScripts(parsed)) {
    const inner = ts.createSourceFile(`${path}.embedded`, script, ts.ScriptTarget.ES2022, true);
    visit(inner);
  }
  return [...new Set(found)];
}

describe('host boundary', () => {
  const sources = productionFiles();

  it('classifies the website paths and rejects an unknown one', () => {
    expect(classifyRequest('/manifest.json', 'GET')?.class).toBe('plan');
    expect(classifyRequest('/v/test/top5.json', 'GET')?.class).toBe('plan');
    expect(classifyRequest('/launch/latest.json', 'GET')?.class).toBe('published');
    expect(classifyRequest('/launch/catalog/v/c1.json', 'GET')?.class).toBe('published');
    expect(classifyRequest('/hazards/v2/launches.json', 'GET')?.class).toBe('published');
    expect(classifyRequest('/lightning/latest.json', 'GET')?.class).toBe('live');
    expect(classifyRequest('/api/browser/session', 'GET')?.class).toBe('identity');
    expect(classifyRequest('/api/log', 'POST')?.class).toBe('outbox');
    expect(classifyRequest('/api/log?limit=100', 'GET')?.class).toBe('api');
    expect(classifyRequest('/api/browser/profiles/demo/targets/a%20b', 'DELETE')?.id).toBe('profile-target');
    expect(classifyRequest('/api/kp', 'GET')?.class).toBe('api');
    expect(classifyRequest('/api/aurora', 'GET')?.class).toBe('api');
    expect(classifyRequest('/api/wx?lat=1.2346&lon=5.6789', 'GET')?.class).toBe('api');
    expect(classifyRequest('/api/cloud?lat=1.2346&lon=5.6789', 'GET')?.class).toBe('api');
    expect(classifyRequest('/api/app', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/sw.js', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/registerSW.js', 'GET')?.class).toBe('absent');
    expect(classifyRequest('/anil', 'GET')?.id).toBe('profile-shell');
    expect(classifyRequest('/__opd_probe?_probe=1700000000000', 'GET')?.class).toBe('probe');
    expect(classifyRequest('/glyphs/Open%20Sans%20Regular/0-255.pbf', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('/assets/map-chunk.js?map-probe=7', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('/assets/map-chunk.js?map-retry=9&map-probe=7', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('https://evil.example/manifest.json', 'GET')).toBeNull();
    expect(classifyRequest('/assets/map-chunk.js?map-retry=abc', 'GET')).toBeNull();
    expect(classifyRequest('/assets/map-chunk.js?map-probe=1&map-probe=2', 'GET')).toBeNull();
    expect(classifyRequest('/?extra=1', 'GET')).toBeNull();
    expect(classifyRequest('/api/not-listed', 'GET')).toBeNull();
    expect(installedHost().tileUrl('esri-dark', tileTemplate('esri-dark'))).toBe(tileTemplate('esri-dark'));
  });

  it('keeps same-origin fetch, route, tile and kind checks clear', () => {
    const problems = sources.flatMap(({ path, text }) => [
      ...bareSameOriginFetches(path, text),
      ...unclassifiedPaths(path, text),
      ...outsideCatalogue(path, text),
      ...kindReads(path, text),
      ...blockedTransports(path, text),
    ]);
    expect(problems).toEqual([]);
  });

  it('fails a bare same-origin fetch', () => {
    expect(bareSameOriginFetches('log.ts', "export async function read(){ return fetch('/api/log'); }")).toEqual([
      'log.ts#read calls fetch',
    ]);
  });

  it('fails an unclassified path', () => {
    expect(unclassifiedPaths('log.ts', "const path = '/api/not-listed';")).toEqual([
      'log.ts requests /api/not-listed',
    ]);
  });

  it('fails a tile template outside the catalogue', () => {
    const planted = "const tiles = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{x}/{y}';";
    expect(outsideCatalogue('map/index.ts', planted)).toEqual([
      `map/index.ts has tile template ${planted.slice(planted.indexOf('https'), planted.lastIndexOf("'"))}`,
    ]);
  });

  it('fails a host.kind read outside the seam', () => {
    expect(kindReads('main.ts', 'if (host.kind === "ios") {}')).toEqual(['main.ts reads host.kind']);
    expect(kindReads('main.ts', "if (host['kind'] === 'ios') {}")).toEqual(['main.ts reads host.kind']);
    expect(kindReads('main.ts', 'const { kind } = host;')).toEqual(['main.ts reads host.kind']);
    expect(kindReads('main.ts', 'const alias = host; if (alias.kind === "ios") {}')).toEqual(['main.ts reads host.kind']);
  });

  it('fails each transport the scanner used to miss', () => {
    const shell = "fetch(new Request('/api/secret'))";
    expect(bareSameOriginFetches('public/sw-shell.js', shell)).toEqual(['public/sw-shell.js#(top) calls fetch']);
    const worker = "export function createAppShellHandler(){ return new Function('x', 'fetch(\"/api/secret\")'); }";
    expect(bareSameOriginFetches('sw-navigation.ts', worker).some((row) => row.includes('calls fetch'))).toBe(true);
    expect(blockedTransports('log.ts', "new Request('/api/x')")).toEqual(['log.ts builds Request']);
    expect(blockedTransports('log.ts', "navigator.sendBeacon('/api/x')")).toEqual(['log.ts calls sendBeacon']);
    expect(blockedTransports('log.ts', "const xhr = new XMLHttpRequest(); xhr.open('GET', '/api/x');")).toEqual(['log.ts opens XHR']);
    expect(blockedTransports('log.ts', "new EventSource('/api/x')")).toEqual(['log.ts opens EventSource']);
    expect(blockedTransports('log.ts', "import('/api/secret')")).toEqual(['log.ts dynamically imports /api/secret']);
    expect(blockedTransports('log.ts', "installedHost().request('/zzz/nope')")).toEqual(['log.ts requests /zzz/nope']);
    expect(outsideCatalogue('map/index.ts', "const tiles = 'https://tiles.example/{z}/{x}/{y}.png';")).toEqual([
      'map/index.ts has tile template https://tiles.example/{z}/{x}/{y}.png',
    ]);
  });

  it('sends shared calls through the installed adapter', async () => {
    const calls: string[] = [];
    const snapshot = { manifest: { version: 'facade' }, top5: [], top_24h: [], track: {}, status: null, savedAt: 1 };
    installHost({
      ...browserHost,
      request: async (path) => {
        calls.push(path);
        return new Response('{}', { status: 200 });
      },
      snapshot: { read: () => snapshot as never, write: () => true, clear() {} },
    });
    try {
      await hostRequest('/manifest.json');
      expect(calls).toEqual(['/manifest.json']);
      expect(readSnapshot()?.manifest).toMatchObject({ version: 'facade' });
    } finally {
      installHost(browserHost);
    }
  });

  it('applies per-product tile flags before prefetch and source creation', () => {
    expect(tileLayer('esri-imagery').attribution).toBe('Esri, Vantor, Earthstar Geographics, and the GIS User Community');
    expect(tileLayer('esri-dark')).toMatchObject({ policy: 'online', bundling_allowed: false, enabled_on_ios: true });
    expect(tileLayer('goes-east-ir')).toMatchObject({ policy: 'session', bundling_allowed: false, enabled_on_ios: true });
    expect(tileLayer('goes-west-ir').enabled_on_ios).toBe(true);
    expect(tileLayer('himawari-ir').enabled_on_ios).toBe(false);
    expect(tileLayer('meteosat-ir').enabled_on_ios).toBe(false);
    expect(tileLayer('gibs-hls').enabled_on_ios).toBe(false);
    expect(tileLayer('gibs-blue-marble').bundling_allowed).toBe(true);
    expect(tileLayer('gibs-black-marble').bundling_allowed).toBe(true);
    expect(tileLayer('natural-earth-coastline').bundling_allowed).toBe(true);
    expect(prefetchAllowedOn('ios', tileLayer('esri-imagery'))).toBe(false);
    expect(cacheAdmissionOn('ios', tileLayer('esri-imagery'))).toBe(false);
    expect(cacheAdmissionOn('ios', tileLayer('goes-east-ir'))).toBe(true);
    expect(layerEnabledOn('browser', tileLayer('esri-dark'))).toBe(true);
    expect(gibsGeoIRUrl('GOES-East_ABI_Band13_Clean_Infrared', '2026-01-01T00:00:00Z')).toContain('/GOES-East_ABI_Band13_Clean_Infrared/');
    expect(gibsGeoIRUrl('Himawari_AHI_Band13_Clean_Infrared', '2026-01-01T00:00:00Z')).toContain('/Himawari_AHI_Band13_Clean_Infrared/');
    installHost({
      ...browserHost,
      layerEnabled: (id) => id !== 'esri-dark' && layerEnabledOn('ios', tileLayer(id)),
      prefetchAllowed: (id) => prefetchAllowedOn('ios', tileLayer(id)),
      cacheAdmission: (id) => cacheAdmissionOn('ios', tileLayer(id)),
    });
    try {
      const urls = [
        ...buildPrecacheUrls([{ target_lat: 10, target_lon: 20 } as PassEntry], 'https://gibs.example/{z}/{x}/{y}.jpg'),
        ...buildWorldOverlayUrls(),
      ];
      expect(urls.some((url) => url.includes('arcgisonline.com'))).toBe(false);
      expect(geoIRLayerEnabled({ source: 'gibs', layer: 'Himawari_AHI_Band13_Clean_Infrared' })).toBe(false);
      expect(geoIRLayerEnabled({ source: 'realearth', layer: 'Met11-SEVIRI-FD-BAND09-enh' })).toBe(false);
      expect(buildStyle().sources['carto-dark']).toBeUndefined();
      expect(buildStyle().layers.some((layer) => layer.id === 'carto-dark-layer')).toBe(false);
      expect(installedHost().cacheAdmission('esri-imagery')).toBe(false);
      expect(installedHost().cacheAdmission('gibs-blue-marble')).toBe(true);
    } finally {
      installHost(browserHost);
    }
  });
});
