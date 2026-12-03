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

export function requestPath(input: string): { pathname: string; query: string[] } {
  const raw = input.startsWith('http://') || input.startsWith('https://') || input.startsWith('file:')
    ? new URL(input)
    : new URL(input, 'http://snap.local');
  return {
    pathname: raw.pathname,
    query: [...raw.searchParams.keys()],
  };
}

function segmentMatches(pattern: string, value: string): boolean {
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

export function classifyPath(input: string): RouteRow | null {
  const { pathname } = requestPath(input);
  return ROUTES.find((row) => pathMatches(row.path, pathname)) ?? null;
}

export function classifyRequest(input: string, method = 'GET'): RouteRow | null {
  const { pathname, query } = requestPath(input);
  return ROUTES.find((row) => (
    row.methods.includes(method.toUpperCase())
    && pathMatches(row.path, pathname)
    && query.every((key) => row.query.includes(key))
  )) ?? null;
}
