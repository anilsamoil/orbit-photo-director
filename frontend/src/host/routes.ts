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

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function rawRequest(input: string): { pathname: string; search: string } | null {
  if (input.startsWith('//')) return null;
  let body = input;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(input);
  if (scheme) {
    const name = scheme[1]?.toLowerCase() ?? '';
    if (name !== 'http' && name !== 'https' && name !== 'file') return null;
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      return null;
    }
    if (parsed.origin.toLowerCase() !== pageOrigin().toLowerCase()) return null;
    const rest = input.slice(scheme[0].length + 2);
    const slash = rest.indexOf('/');
    const queryAt = rest.indexOf('?');
    const hashAt = rest.indexOf('#');
    const pathStarts = [slash, queryAt, hashAt].filter((index) => index >= 0).sort((left, right) => left - right)[0];
    if (pathStarts === undefined) body = '/';
    else if (rest[pathStarts] === '/') body = rest.slice(pathStarts);
    else body = `/${rest.slice(pathStarts)}`;
  }
  const hash = body.indexOf('#');
  if (hash !== -1) body = body.slice(0, hash);
  const query = body.indexOf('?');
  return {
    pathname: query === -1 ? body : body.slice(0, query),
    search: query === -1 ? '' : body.slice(query),
  };
}

function requestParts(input: string): { pathname: string; pairs: [string, string][] } | null {
  try {
    const raw = rawRequest(input);
    if (!raw || !raw.pathname.startsWith('/')) return null;
    const segments = raw.pathname.split('/');
    if (segments.some((segment) => segment === '.' || segment === '..')) return null;
    const decoded = segments.map((segment) => decodeSegment(segment));
    if (decoded.some((segment) => segment === null || segment === '.' || segment === '..')) return null;
    return { pathname: raw.pathname, pairs: queryPairs(raw.search) };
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
    if (key === '_probe') return /^\d{1,20}$/.test(value);
    if (key === 'map-probe' || key === 'map-retry') return NONCE.test(value);
    if (key === 'map-chunk') return value === '1';
    return true;
  });
}

export function assetRoutePath(pathname: string, base = import.meta.env.BASE_URL): string {
  if (!base || base === '/') return pathname;
  const prefix = base.endsWith('/') ? base.slice(0, -1) : base;
  if (!prefix || !pathname.startsWith(`${prefix}/assets/`)) return pathname;
  return pathname.slice(prefix.length);
}

export function classifyPath(input: string, base = import.meta.env.BASE_URL): RouteRow | null {
  const parts = requestParts(input);
  if (!parts) return null;
  const pathname = assetRoutePath(parts.pathname, base);
  return ROUTES.find((row) => pathMatches(row.path, pathname)) ?? null;
}

export function classifyRequest(input: string, method = 'GET', base = import.meta.env.BASE_URL): RouteRow | null {
  const parts = requestParts(input);
  if (!parts) return null;
  const pathname = assetRoutePath(parts.pathname, base);
  const verb = method.toUpperCase();
  const exact = ROUTES.filter((row) => row.path === pathname && row.methods.includes(verb));
  if (exact.length > 0) return exact.find((row) => queryAllowed(row, parts.pairs)) ?? null;
  return ROUTES.find((row) => (
    row.methods.includes(verb)
    && pathMatches(row.path, pathname)
    && queryAllowed(row, parts.pairs)
  )) ?? null;
}
