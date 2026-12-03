import table from './routes.json' with { type: 'json' };
import type { RouteBody, RouteClass } from './types';

export type RouteRow = {
  id: string;
  class: RouteClass;
  methods: readonly string[];
  path: string;
  query: readonly string[];
  headers: readonly string[];
  body: RouteBody;
};

const CLASSES = new Set<RouteClass>([
  'plan', 'published', 'live', 'identity', 'outbox', 'api', 'absent', 'probe', 'bundled', 'navigation',
]);
const BODIES = new Set<RouteBody>(['none', 'json']);

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`routes.json ${label}`);
  }
  return value;
}

function parseRoutes(raw: unknown): RouteRow[] {
  if (!raw || typeof raw !== 'object' || !('routes' in raw) || !Array.isArray(raw.routes)) {
    throw new Error('routes.json');
  }
  return raw.routes.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('routes.json row');
    const record = row as Record<string, unknown>;
    const id = record.id;
    const routeClass = record.class;
    const path = record.path;
    const body = record.body;
    if (typeof id !== 'string' || typeof path !== 'string') throw new Error('routes.json path');
    if (typeof routeClass !== 'string' || !CLASSES.has(routeClass as RouteClass)) throw new Error(`routes.json class ${String(routeClass)}`);
    if (typeof body !== 'string' || !BODIES.has(body as RouteBody)) throw new Error('routes.json body');
    return {
      id,
      class: routeClass as RouteClass,
      methods: stringList(record.methods, 'methods'),
      path,
      query: stringList(record.query, 'query'),
      headers: stringList(record.headers, 'headers'),
      body: body as RouteBody,
    };
  });
}

export const ROUTES: readonly RouteRow[] = parseRoutes(table);

const NONCE = /^\d{1,20}$/;

function pageOrigin(): string {
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') return location.origin;
  return 'http://snap.local';
}

function decodePart(value: string): string {
  return decodeURIComponent(value.replaceAll('+', ' '));
}

function queryPairs(search: string): [string, string][] {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return [];
  return raw.split('&').filter((part) => part.length > 0).map((part) => {
    const eq = part.indexOf('=');
    const key = decodePart(eq === -1 ? part : part.slice(0, eq));
    const value = decodePart(eq === -1 ? '' : part.slice(eq + 1));
    return [key, value];
  });
}

export function requestPath(input: string): { pathname: string; query: string[] } | null {
  const parts = requestParts(input);
  if (!parts) return null;
  return { pathname: parts.pathname, query: parts.pairs.map(([key]) => key) };
}

function hasDotSegment(path: string): boolean {
  return path.split(/[?#]/)[0]?.split('/').some((segment) => segment === '.' || segment === '..') ?? false;
}

function requestParts(input: string): { pathname: string; pairs: [string, string][] } | null {
  try {
    if (input.startsWith('//') || hasDotSegment(input) || /%(?![0-9A-Fa-f]{2})/.test(input)) return null;
    const absolute = input.startsWith('http://') || input.startsWith('https://') || input.startsWith('file:');
    const url = absolute ? new URL(input) : new URL(input, pageOrigin());
    if (absolute && url.origin !== pageOrigin()) return null;
    return { pathname: url.pathname, pairs: queryPairs(input.includes('?') ? input.slice(input.indexOf('?')) : url.search) };
  } catch {
    return null;
  }
}

function segmentMatches(pattern: string, value: string): boolean {
  if (pattern === ':profile') return /^[A-Za-z0-9_-]{1,64}$/.test(value);
  if (pattern.startsWith(':')) return value.length > 0;
  if (!pattern.includes('*')) return pattern === value;
  const expression = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('[^/]*')}$`);
  return expression.test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function pathMatches(pattern: string, pathname: string): boolean {
  if (pattern.startsWith('*/')) return pathname.endsWith(pattern.slice(1));
  const expected = pattern.split('/');
  const actual = pathname.split('/');
  if (expected.at(-1) === '*') {
    if (actual.length < expected.length) return false;
    for (let index = 0; index < expected.length - 1; index += 1) {
      if (!segmentMatches(expected[index] ?? '', actual[index] ?? '')) return false;
    }
    return actual.slice(expected.length - 1).every((segment) => segment.length > 0);
  }
  if (expected.length !== actual.length) return false;
  return expected.every((part, index) => segmentMatches(part, actual[index] ?? ''));
}

function queryAllowed(row: RouteRow, pairs: [string, string][]): boolean {
  const keys = pairs.map(([key]) => key);
  if (new Set(keys).size !== keys.length) return false;
  return pairs.every(([key, value]) => {
    if (!row.query.includes(key)) return false;
    if (key === 'map-probe' || key === 'map-retry') return NONCE.test(value);
    if (key === 'map-chunk') return value === '1';
    return true;
  });
}

export function classifyPath(input: string): RouteRow | null {
  const parts = requestParts(input);
  if (!parts) return null;
  return ROUTES.find((row) => pathMatches(row.path, parts.pathname)) ?? null;
}

export function classifyRequest(input: string, method = 'GET'): RouteRow | null {
  const parts = requestParts(input);
  if (!parts) return null;
  return ROUTES.find((row) => (
    row.methods.includes(method.toUpperCase())
    && pathMatches(row.path, parts.pathname)
    && queryAllowed(row, parts.pairs)
  )) ?? null;
}
