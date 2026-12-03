/** The host seam's four gates. Each rule is a pure function, and the last
 *  cases feed it a violating snippet so a gate that cannot fail is visible. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import ts from 'typescript';

import { host } from '../src/host';
import { classifyPath, classifyRequest } from '../src/host/routes';
import { TILE_LAYERS, templateAgrees, tileTemplate } from '../src/host/tiles';

const SRC = resolve(__dirname, '../src');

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
  'host/request.ts#browserRequest',
]);

const TILE_HOST = /arcgisonline\.com\/ArcGIS|gibs\.earthdata\.nasa\.gov\/wmts|realearth\.ssec\.wisc\.edu\/api\/image|\/clouds-fcst\/|\/ne_110m_coastline\.geojson/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith('.ts') ? [relative(SRC, path)] : [];
  });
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

function sameOriginText(node: ts.Node): boolean {
  const text = node.getText();
  if (text.startsWith("'http") || text.startsWith('"http') || text.startsWith('`http')) return false;
  return text.includes("'/") || text.includes('"/') || text.includes('`/') || text.includes('/api/') || text.includes('/manifest.json');
}

export function bareSameOriginFetches(path: string, sourceText: string): string[] {
  if (path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
      const key = `${path}#${scopeName(node)}`;
      const arg = node.arguments[0];
      const sameOrigin = arg ? sameOriginText(arg) : false;
      if (sameOrigin || !OTHER_ORIGIN_FETCH.has(key)) found.push(`${key} calls fetch`);
    } else if (
      ts.isIdentifier(node)
      && node.text === 'fetch'
      && !ts.isTypeQueryNode(node.parent)
      && !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    ) {
      const key = `${path}#${scopeName(node)}`;
      if (!OTHER_ORIGIN_FETCH.has(key)) found.push(`${key} names fetch`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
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

export function outsideCatalogue(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const found: string[] = [];
  const pattern = /['"`]([^'"`\n]*)['"`]/g;
  for (const match of sourceText.matchAll(pattern)) {
    const value = match[1] ?? '';
    if (!TILE_HOST.test(value)) continue;
    const listed = TILE_LAYERS.some((layer) => value === layer.upstream || templateAgrees(layer.upstream, value));
    if (!listed) found.push(`${path} has tile template ${value}`);
  }
  return found;
}

export function kindReads(path: string, sourceText: string): string[] {
  if (path.startsWith('host/') || path.endsWith('.test.ts')) return [];
  const parsed = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'kind' && ts.isIdentifier(node.expression) && node.expression.text === 'host') {
      found.push(`${path} reads host.kind`);
    }
    if (
      ts.isElementAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'host'
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === 'kind'
    ) {
      found.push(`${path} reads host.kind`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

describe('host boundary', () => {
  const sources = files(SRC).filter((path) => !path.endsWith('.test.ts'));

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
    expect(classifyRequest('/__opd_probe?_probe=1700000000000', 'GET')?.class).toBe('probe');
    expect(classifyRequest('/glyphs/Open%20Sans%20Regular/0-255.pbf', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('http://127.0.0.1/assets/map-chunk.js?map-probe=7', 'GET')?.class).toBe('bundled');
    expect(classifyRequest('/api/not-listed', 'GET')).toBeNull();
    expect(host.kind).toBe('browser');
    expect(host.tileUrl('esri-dark', tileTemplate('esri-dark'))).toBe(tileTemplate('esri-dark'));
  });

  it('keeps same-origin fetch, route, tile and kind checks clear', () => {
    const problems = sources.flatMap((path) => {
      const text = readFileSync(join(SRC, path), 'utf8');
      return [
        ...bareSameOriginFetches(path, text),
        ...unclassifiedPaths(path, text),
        ...outsideCatalogue(path, text),
        ...kindReads(path, text),
      ];
    });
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
  });
});
