import type * as maplibregl from 'maplibre-gl';

import { geoIRFrameFromUrl, geoIRRememberedRequest } from '../../../tile-precache';
import type { LngLat, Point } from '../../map-core/geometry';
import type { Hit, LayerEvents, LayerTap, RasterTileRef, Tap, VendorEvents } from '../../map-core/vendor-map';

type Handler<T> = (payload: T) => void;

export function toLngLat(at: { lng: number; lat: number }): LngLat {
  return [at.lng, at.lat];
}

export function toHit(feature: maplibregl.MapGeoJSONFeature): Hit {
  return { properties: feature.properties, geometry: feature.geometry };
}

function toTap(event: maplibregl.MapMouseEvent): Tap {
  return { point: { x: event.point.x, y: event.point.y }, lngLat: toLngLat(event.lngLat) };
}

function toTouches(event: maplibregl.MapTouchEvent): Point[] {
  return Array.from(event.originalEvent?.touches ?? [], (touch) => ({ x: touch.clientX, y: touch.clientY }));
}

/** MapLibre types its error and data events without the source fields the
 *  app reads, so they are read the way the app always has: off the object. */
function sourceIdOf(event: unknown): string | undefined {
  return (event as { sourceId?: string } | undefined)?.sourceId;
}

function tileLoaded(event: unknown): boolean {
  return (event as { tile?: { state?: string } } | undefined)?.tile?.state === 'loaded';
}

function tileRefOf(event: unknown): RasterTileRef | undefined {
  const record = event as {
    coord?: { canonical?: { z?: number; x?: number; y?: number }; wrap?: number };
    tile?: { tileID?: { canonical?: { z?: number; x?: number; y?: number }; wrap?: number } };
  } | undefined;
  const id = record?.coord ?? record?.tile?.tileID;
  const canonical = id?.canonical;
  const z = canonical?.z;
  const x = canonical?.x;
  const y = canonical?.y;
  if (z === undefined || x === undefined || y === undefined) return undefined;
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return undefined;
  return { z, x, y, wrap: id?.wrap ?? 0 };
}

function frameOf(event: unknown): string | undefined {
  const record = event as { sourceId?: string; requestUrl?: string; error?: { url?: string } } | undefined;
  const tile = tileRefOf(event);
  const remembered = record?.sourceId && tile
    ? geoIRRememberedRequest(record.sourceId, tile.z, tile.x, tile.y)
    : null;
  const url = record?.error?.url ?? record?.requestUrl ?? remembered ?? undefined;
  if (!url) return undefined;
  return geoIRFrameFromUrl(url) ?? undefined;
}

function tileFields(event: unknown): { tile?: RasterTileRef; frame?: string } {
  const tile = tileRefOf(event);
  const frame = frameOf(event);
  return { ...(tile ? { tile } : {}), ...(frame ? { frame } : {}) };
}

/** Wrap a domain handler as the MapLibre listener for `event`. The return
 *  value is what to pass to `map.on` and, later, `map.off`. */
export function mapListener<K extends keyof VendorEvents>(
  event: K,
  handler: Handler<VendorEvents[K]>,
): maplibregl.Listener {
  const deliver = handler as Handler<unknown>;
  switch (event) {
    case 'click':
      return ((e: maplibregl.MapMouseEvent) => deliver(toTap(e))) as maplibregl.Listener;
    case 'contextmenu':
      return ((e: maplibregl.MapMouseEvent) => {
        e.preventDefault();
        deliver(toTap(e));
      }) as maplibregl.Listener;
    case 'touchstart':
      return ((e: maplibregl.MapTouchEvent) => deliver({ lngLat: toLngLat(e.lngLat), touches: toTouches(e) })) as maplibregl.Listener;
    case 'touchmove':
      return ((e: maplibregl.MapTouchEvent) => deliver({ touches: toTouches(e) })) as maplibregl.Listener;
    case 'zoomstart':
    case 'rotatestart':
      return ((e: { originalEvent?: unknown } | undefined) => deliver({ byUser: Boolean(e?.originalEvent) })) as maplibregl.Listener;
    case 'error':
      return ((e: unknown) => deliver({
        sourceId: sourceIdOf(e),
        ...tileFields(e),
      })) as maplibregl.Listener;
    case 'data':
      return ((e: unknown) => deliver({
        sourceId: sourceIdOf(e),
        tileLoaded: tileLoaded(e),
        ...tileFields(e),
      })) as maplibregl.Listener;
    default:
      return () => deliver(undefined);
  }
}

export function layerListener<K extends keyof LayerEvents>(
  event: K,
  handler: Handler<LayerEvents[K]>,
): maplibregl.Listener {
  const deliver = handler as Handler<unknown>;
  if (event === 'click') {
    return ((e: maplibregl.MapLayerMouseEvent) => {
      const tap: LayerTap = { ...toTap(e), features: (e.features ?? []).map(toHit) };
      deliver(tap);
    }) as maplibregl.Listener;
  }
  return () => deliver(undefined);
}
