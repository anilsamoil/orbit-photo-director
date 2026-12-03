import { browserHost } from './browser';
import { classifyPath, classifyRequest, ROUTES } from './routes';
import { sameOriginFetch } from './request';
import { tileLayer, tileTemplate, TILE_LAYERS } from './tiles';
import type { Host, HostRequestInit, TileLayerId } from './types';

export const host: Host = browserHost;

export { sameOriginFetch };

export { classifyPath, classifyRequest, ROUTES, tileLayer, tileTemplate, TILE_LAYERS };
export type { Host, HostRequestInit, TileLayerId };
export type { RouteRow } from './routes';
export type { TileLayer } from './tiles';
