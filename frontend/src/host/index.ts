import { browserHost } from './browser';
import { hostRequest, hostTileUrl, installHost, installedHost, sameOriginFetch } from './facade';
import { classifyPath, classifyRequest, ROUTES } from './routes';
import { tileLayer, tileTemplate, TILE_LAYERS } from './tiles';

installHost(browserHost);

export { classifyPath, classifyRequest, ROUTES, tileLayer, tileTemplate, TILE_LAYERS };
export { hostRequest, hostTileUrl, installHost, installedHost, sameOriginFetch };
export type { HostPort } from './facade';
export type { Host, HostRequestInit, TileLayerId } from './types';
export type { RouteRow } from './routes';
export type { TileLayer } from './tiles';
