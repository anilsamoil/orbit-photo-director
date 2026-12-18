import './worker-url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { Map as MapLibre, Marker, MercatorCoordinate, addProtocol, removeProtocol } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { HostPort } from '../../../host/facade';
import { baselineMap, mapProtocol, type BaselineLayer } from '../../../host/ios-map';

export { createOfflineIss } from './offline-iss';

/** The Map tab stays mounted when Plan closes. Keep the local protocol
 * registered for the signed-out shell's lifetime, across both views. */
export function installOfflineTiles(host: HostPort) {
  const lifetime = new AbortController();
  addProtocol(mapProtocol, async ({ url }, { signal }) => {
    const response = await host.request(url);
    if (signal.aborted || lifetime.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    return { data: await response.arrayBuffer() };
  });
  return () => {
    lifetime.abort();
    removeProtocol(mapProtocol);
  };
}

type Position = { lat: number; lon: number };
export interface OfflineMap {
  position(point: Position | null): void;
  target(point: Position & { name: string } | null): void;
  resize(): void;
  remove(): void;
}

interface Places extends FeatureCollection {
  label_images: Record<string, string>;
}

/** Bundled labels include their own font and outline, so they require no glyph requests. */
async function addPlaces(map: MapLibre, data: Places, signal: AbortSignal) {
  const images = Object.entries(data.label_images);
  const pending = images.values();
  async function load() {
    for (const [name, encoded] of pending) {
      if (signal.aborted) return;
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      try {
        if (!signal.aborted) map.addImage(name, bitmap, { pixelRatio: 2 });
      } finally {
        bitmap.close();
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, load));
  if (signal.aborted) return;
  map.addSource('earth', { type: 'geojson', data: { type: 'FeatureCollection', features: data.features } });
  map.addLayer({
    id: 'coasts', type: 'line', source: 'earth', filter: ['==', ['geometry-type'], 'LineString'],
    paint: { 'line-color': '#c5efff', 'line-opacity': 0.48, 'line-width': 0.8 },
  });
  map.addLayer({
    id: 'places', type: 'symbol', source: 'earth',
    filter: ['all', ['==', ['geometry-type'], 'Point'],
      ['<=', ['get', 'min_zoom'], ['max', 1.7, ['+', 1, ['zoom']]]]],
    layout: { 'icon-image': ['get', 'name'], 'symbol-sort-key': ['get', 'min_zoom'] },
  });
}

/** A flat offline map. MapLibre camera zoom 0 covers 512px, or zoom 1 on the 256px
 * XYZ grid. Clamp each axis separately so phones can zoom out to a complete Earth. */
export function createOfflineMap(pane: HTMLElement, host: HostPort): OfflineMap {
  const { templates, credit } = baselineMap();
  const route = (layer: BaselineLayer) => host.tileUrl(layer, templates[layer]);
  const raster = (id: BaselineLayer) => ({
    type: 'raster' as const, tileSize: 256, minzoom: 0, maxzoom: 5, tiles: [route(id)],
  });
  pane.innerHTML = '<div class="atlas-tools" role="group" aria-label="Map controls"></div>' +
    '<div class="atlas-surface"></div><p class="atlas-credit"></p>';
  pane.querySelector('.atlas-credit')!.textContent = credit;
  const surface = pane.querySelector<HTMLElement>('.atlas-surface')!;
  const tools = pane.querySelector<HTMLElement>('.atlas-tools')!;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const busy = () => pane.setAttribute('aria-busy', 'true');
  busy();
  const map = new MapLibre({
    container: surface, center: [0, 15],
    zoom: Math.max(0, Math.round(Math.log2(surface.clientWidth / 512))),
    transformConstrain(location, requestedZoom) {
      const zoom = Math.max(-1, Math.min(6, requestedZoom));
      const world = 512 * 2 ** zoom;
      const point = MercatorCoordinate.fromLngLat(location);
      function clamp(value: number, size: number) {
        const margin = Math.min(0.5, size / (2 * world));
        return Math.max(margin, Math.min(1 - margin, value));
      }
      const center = new MercatorCoordinate(clamp(point.x, surface.clientWidth),
        clamp(point.y, surface.clientHeight)).toLngLat();
      return { center, zoom };
    },
    minZoom: -1, maxZoom: 6, maxPitch: 0, dragRotate: false,
    attributionControl: false, renderWorldCopies: false, fadeDuration: 0,
    style: {
      version: 8,
      sources: { day: raster('gibs-blue-marble'), night: raster('gibs-black-marble') },
      layers: [
        { id: 'day', type: 'raster', source: 'day', paint: { 'raster-fade-duration': 0 } },
        { id: 'night', type: 'raster', source: 'night', layout: { visibility: 'none' },
          paint: { 'raster-fade-duration': 0 } },
      ],
    },
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  function control(name: string, label: string, action: () => void) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', action, { signal });
    tools.append(button);
    return button;
  }
  const choose = (mode: 'day' | 'night') => {
    if (pane.dataset.imagery === mode) return;
    busy();
    pane.dataset.imagery = mode;
    for (const [key, button] of [['day', day], ['night', night]] as const) {
      button.setAttribute('aria-pressed', String(mode === key));
      map.setLayoutProperty(key, 'visibility', mode === key ? 'visible' : 'none');
    }
  };
  const day = control('Day', 'Day', () => choose('day'));
  const night = control('Night', 'Night', () => choose('night'));
  pane.dataset.imagery = 'day';
  day.setAttribute('aria-pressed', 'true');
  night.setAttribute('aria-pressed', 'false');
  day.disabled = night.disabled = true;
  const labels = control('Labels', 'Labels', () => {
    busy();
    const show = labels.getAttribute('aria-pressed') !== 'true';
    map.setLayoutProperty('places', 'visibility', show ? 'visible' : 'none');
    labels.setAttribute('aria-pressed', String(show));
  });
  labels.disabled = true;
  labels.setAttribute('aria-pressed', 'false');
  const dot = document.createElement('span');
  dot.className = 'atlas-iss';
  dot.textContent = 'ISS';
  const marker = new Marker({ element: dot });
  const pin = document.createElement('span');
  pin.className = 'atlas-target';
  pin.setAttribute('role', 'img');
  const target = new Marker({ element: pin });
  const iss = control('ISS', 'Center on ISS', () => map.jumpTo({ center: marker.getLngLat(), zoom: Math.max(2, map.getZoom()) }));
  iss.disabled = true;
  const minus = control('−', 'Zoom out', () => map.zoomOut({ duration: 200 }));
  const plus = control('+', 'Zoom in', () => map.zoomIn({ duration: 200 }));
  const level = document.createElement('span');
  level.className = 'atlas-level';
  surface.append(level);
  const refresh = () => {
    const zoom = Math.round((map.getZoom() + 1) * 10) / 10;
    level.textContent = 'Zoom ' + zoom + (zoom > 5 ? ' · enlarged' : '');
    minus.disabled = map.getZoom() <= map.getMinZoom();
    plus.disabled = map.getZoom() >= map.getMaxZoom();
  };
  map.on('movestart', busy);
  map.on('idle', () => pane.setAttribute('aria-busy', 'false'));
  map.on('zoomend', refresh);
  refresh();
  pane.dataset.state = 'loading';
  const warning = document.createElement('span');
  warning.className = 'atlas-message';
  warning.setAttribute('role', 'status');
  warning.textContent = 'Loading offline map…';
  surface.append(warning);
  const failed = () => {
    if (signal.aborted) return;
    pane.setAttribute('aria-busy', 'false');
    pane.dataset.state = 'error';
    warning.textContent = 'Some map data is unavailable.';
    warning.hidden = false;
  };
  map.on('error', failed);
  map.on('load', async () => {
    if (signal.aborted) return;
    day.disabled = night.disabled = false;
    try {
      const response = await host.request(route('natural-earth-coastline'));
      await addPlaces(map, await response.json(), signal);
      if (signal.aborted) return;
      labels.disabled = false;
      labels.setAttribute('aria-pressed', 'true');
      map.once('idle', () => {
        if (signal.aborted || pane.dataset.state === 'error') return;
        pane.dataset.state = 'ready';
        warning.hidden = true;
      });
    } catch { failed(); }
  });
  return {
    position(point) {
      if (signal.aborted || !point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
        marker.remove();
        iss.disabled = true;
        return;
      }
      marker.setLngLat([point.lon, point.lat]);
      if (iss.disabled) marker.addTo(map);
      iss.disabled = false;
    },
    target(point) {
      target.remove();
      if (!point || signal.aborted) return;
      pin.setAttribute('aria-label', point.name);
      target.setLngLat([point.lon, point.lat]).addTo(map);
      map.jumpTo({ center: target.getLngLat(), zoom: Math.max(4, map.getZoom()) });
    },
    resize() { map.resize(); },
    remove() {
      lifetime.abort();
      target.remove();
      marker.remove();
      map.remove();
    },
  };
}
